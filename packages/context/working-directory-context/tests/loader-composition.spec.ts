/**
 * Real Loader composition: model-visible directory changes and a stored remote selection without routing.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LlmRuntime, { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeRoot from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as WorkingDirectoryContext from '../src/index.ts'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

let context: Context | undefined
let root: string | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function boot(): Promise<{ ctx: Context; local: string; moved: string }> {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-working-directory-context-loader-')))
  const local = join(root, 'local')
  const moved = join(root, 'moved')
  await mkdir(local)
  await mkdir(moved)
  const modules = {
    'session-projection': SessionProjectionRegistry, sessions: SessionStore, 'session-data': PersistedSessionData,
    'system-prompt': SystemPrompt, tools: ToolRuntime, 'tool-registry-native': NativeRoot, agent: AgentRegistry,
    'agent-loop': AgentLoop, llm: LlmRuntime, fs: LocalFileSystem, 'working-directory': WorkingDirectory,
    'working-directory-context': WorkingDirectoryContext,
  }
  const file = join(root, 'cordis.yml')
  await writeFile(file, [
    '- name: cordis:session-projection',
    '- name: cordis:system-prompt', '  config:', "    personaPrefix: ''",
    '- name: cordis:tools',
    '- name: cordis:tool-registry-native',
    '- name: cordis:agent',
    '- name: cordis:sessions',
    '- name: cordis:session-data',
    '- name: cordis:agent-loop',
    '- name: cordis:llm',
    '- name: cordis:fs', '  config:', `    cwd: ${JSON.stringify(local)}`,
    '- name: cordis:working-directory', '  config:', `    defaultDirectory: ${JSON.stringify(local)}`,
    '- name: cordis:working-directory-context',
  ].join('\n') + '\n')
  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  Object.assign(ctx.loader.builtins, modules)
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(file).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  return { ctx, local, moved }
}

/** Send one user turn and wait for the Agent to return to idle. */
async function turn(ctx: Context, agent: Agent, text: string): Promise<void> {
  const idle = new Promise<void>((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject !== agent || status !== 'idle') return
      dispose()
      resolve()
    })
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await idle
}

/** Text of the latest runtime-context snapshot one request carries. */
function runtimeContext(request: GenerateOptions | undefined): string | undefined {
  return request?.messages.findLast(message => message.source?.kind === 'runtime-context')
    ?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

describe('working-directory context through real Loader composition', () => {
  it('names the Session directory in every request, including after a Host move', async () => {
    const { ctx, local, moved } = await boot()
    const adapter = new MockAdapter([textResponse('Here.'), textResponse('Moved.')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('working-directory-context'), { provider: 'mock', model: 'mock' }, { cwd: local })

    await turn(ctx, agent, 'Where are you working?')
    await ctx.workingDirectory.set(agent, moved)
    await turn(ctx, agent, 'Where are you working now?')

    expect(adapter.requests).toHaveLength(2)
    const [first, after] = adapter.requests
    expect(runtimeContext(first)).toContain(`Current working directory: ${JSON.stringify(local)}.`)
    expect(runtimeContext(after)).toContain(`Current working directory: ${JSON.stringify(moved)}.`)
  }, 60_000)

  it('recovers the local directory without sending it in this or the next remote-only request', async () => {
    const { ctx, local } = await boot()
    ctx.provide('toolExecHosts', { allowHostSwitch: false })
    const adapter = new MockAdapter([textResponse('Here.'), textResponse('Still here.')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('remote-only'), { provider: 'mock', model: 'mock' }, { cwd: local })
    const host = { id: 'build', cwd: '/srv/app' }
    agent.session.append('workspace-root/change', { cwd: join(local, 'removed'), host })
    await turn(ctx, agent, 'Where are you working?')
    await turn(ctx, agent, 'And now?')
    expect(ctx.workingDirectory.get(agent.session)).toBe(local)
    expect(ctx.workingDirectory.host(agent.session)).toEqual(host)
    expect(adapter.requests).toHaveLength(2)
    for (const request of adapter.requests) {
      expect(runtimeContext(request)).toContain('Current working directory: "/srv/app".')
      expect(request.messages.some(message => message.source?.kind === 'working-directory')).toBe(false)
      expect(JSON.stringify(request.messages)).not.toContain('dsh-working-directory-context-loader-')
    }
  }, 60_000)

  it('reports a missing route and refuses local execution even when the original directory is gone', async () => {
    const { ctx, local } = await boot()
    const adapter = new MockAdapter([toolCallResponse('probe-1', 'probe', {}), textResponse('Stopped.')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const execute = vi.fn(() => Promise.resolve(null))
    ctx.tools.register({
      name: 'probe', description: 'Probe.', parameters: { type: 'object', properties: {} }, host: 'bound',
      output: { schema: { type: 'null' }, render: () => [] }, execute,
    })
    const cwd = join(local, 'removed')
    const host = { id: 'build', cwd: '/srv/app' }
    const agent = await ctx.agentLoop.create(brandString<SessionId>('missing-route'), { provider: 'mock', model: 'mock' }, { cwd })
    agent.session.append('workspace-root/change', { cwd, host })
    agent.session.append('working-directory/change', { cwd: local })
    await turn(ctx, agent, 'Check the project.')

    expect(adapter.requests).toHaveLength(2)
    expect(runtimeContext(adapter.requests[0])).toContain('Routing to the selected remote host is unavailable.')
    for (const { messages } of adapter.requests) {
      const text = messages.flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : [])).join('\n')
      expect(text).not.toContain('Current working directory:')
      expect(text).not.toContain('dsh-working-directory-context-loader-')
      expect(text).not.toContain('The working directory')
    }
    expect(execute).not.toHaveBeenCalled()
    expect(ctx.workingDirectory.host(agent.session)).toEqual(host)
    expect(agent.session.snapshotEvents().find(event => event.type === 'tool/result')?.data).toMatchObject({
      error: { name: 'HostUnavailableError', code: 'HOST_UNAVAILABLE' }, message: { isError: true },
    })
  }, 60_000)
})
