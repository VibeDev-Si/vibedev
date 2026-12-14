import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { assert, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as ToolExecHost from '@deepseek-ai/dsh-tool-exec-host'
import type { ToolExecutionToken, ToolHostId, ToolHostMode, ToolHostTarget } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as WorkingDirectoryContext from '@deepseek-ai/dsh-working-directory-context'

const line = (directory: string): string => `Current working directory: ${JSON.stringify(directory)}.`
const unavailable = 'Routing to the selected remote host is unavailable. Do not run tools locally. '
  + 'Ask the user to restore the remote execution extension or start a new local session.'
const selected = { id: 'build', cwd: '/srv/app' }

function probe(ctx: Context, name: string, host?: ToolHostMode) {
  const seen: (ToolHostTarget | undefined)[] = []
  ctx.tools.register({
    name, description: 'Record the target.', parameters: { type: 'object', properties: {} },
    ...host === undefined ? {} : { host },
    output: { schema: { type: 'null' }, render: () => [] },
    execute: (_args, exec) => { seen.push(exec.host); return Promise.resolve(null) },
  })
  return seen
}

async function call(ctx: Context, agent: Agent | undefined, name: string, args: object = {}) {
  const batch = await ctx.tools.execute({
    ...agent === undefined ? {} : { agent }, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId(`call-${name}`), name, arguments: JSON.stringify(args) }],
  })
  return batch.results[0]!.result
}

/** Only host names are needed to bind a probe. No operation may contact a machine. */
function offerHosts(ctx: Context) {
  ctx.provide('execHosts', {
    list: () => [{ handle: 'build', displayName: 'Build' }, { handle: 'other', displayName: 'Other' }],
    handle: (name: string) => name,
    peekCapabilities: () => undefined,
    define: () => () => { throw new Error('unexpected remote operation') },
  })
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-working-directory-context-')))
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeRuntimeContext: false } })
    await ctx.plugin(LocalFileSystem, { cwd: root })
    await ctx.plugin(WorkingDirectory, {})
    const contextFiber = ctx.plugin(WorkingDirectoryContext)
    await contextFiber
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(brandString<SessionId>('directory-context'), {}, { cwd: root })
    return {
      ctx, root, agent, contextFiber,
      assemble: () => ctx.systemPrompt.assemble({ agent, scope: agent }),
      async [Symbol.asyncDispose]() {
        await ctx.fiber.dispose()
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

describe('working-directory runtime context', () => {
  it('provides required user context instead of a system-prompt directory, including recovery during assembly', async () => {
    await using f = await fixture()
    const child = join(f.root, 'temporary')
    await mkdir(child)
    await f.ctx.workingDirectory.set(f.agent, child)
    await rm(child, { recursive: true })
    const assembly = await f.assemble()
    expect(renderContextSnapshot(assembly)).toContain(line(f.root))
    expect(renderPrompt(assembly)).not.toContain(f.root)
    expect(renderContextSnapshot(await f.ctx.systemPrompt.assemble())).toBe('')
  })

  it.each(['remove', 'replace'] as const)('retains required current-directory context after an assembly transform can %s it', async (change) => {
    await using f = await fixture()
    f.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const assembled = await next()
      return {
        ...assembled,
        contexts: change === 'remove' ? [] : [{ name: 'working-directory:current', text: 'outdated directory' }],
      }
    })
    const assembled = await f.assemble()
    expect(assembled.contexts).toEqual([{ name: 'working-directory:current', text: line(f.root), interpolate: false }])
    expect(renderPrompt(assembled)).not.toContain(f.root)
  })

  it.each([false, true])('renders variable-looking directory names literally after context removal is %s', async (removeContext) => {
    await using f = await fixture()
    const directory = join(f.root, '{{project}}-{{unknown}}-{{malformed-name}}')
    await mkdir(directory)
    f.ctx.systemPrompt.variable('project', () => 'wrong-directory')
    if (removeContext) {
      f.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => ({ ...await next(), contexts: [] }))
    }
    await f.ctx.workingDirectory.set(f.agent, directory)
    const assembly = await f.assemble()
    expect(renderContextSnapshot(assembly)).toContain(line(directory))
    expect(renderContextSnapshot(assembly)).not.toContain('wrong-directory')
  })

  it('names the committed directory to a Session restored from a log whose change notice could not be queued', async () => {
    await using f = await fixture()
    const child = join(f.root, 'child')
    await mkdir(child)
    const inject = vi.spyOn(f.agent, 'inject').mockImplementation(() => { throw new Error('inbox unavailable') })
    const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
    try {
      await f.ctx.workingDirectory.set(f.agent, child)
    } finally {
      inject.mockRestore()
      warn.mockRestore()
    }
    const restored = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('notice-failure-restored'),
      seed: f.agent.session.snapshotEvents(),
      meta: { cwd: f.root },
    })
    try {
      expect(renderContextSnapshot(await f.ctx.systemPrompt.assemble({ agent: restored.agent, scope: restored.agent })))
        .toContain(line(child))
    } finally {
      await restored.dispose()
    }
  })

  it('names the original project to a Session whose log holds a directory change an earlier release stored', async () => {
    await using f = await fixture()
    const stored = join(f.root, 'stored')
    await mkdir(stored)
    f.agent.session.append('working-directory/change', { cwd: stored })
    // The model's history still names the stored directory; the next request names the project.
    expect(renderContextSnapshot(await f.assemble())).toContain(line(f.root))
  })

  it.each([
    ['the selected host\'s directory while the model cannot switch hosts', false, true, '/srv/app'],
    ['the Session\'s directory while the model can switch hosts', true, true, undefined],
    ['the Session\'s directory while this machine is selected', false, false, undefined],
    ['the Session\'s directory without an execution host or routing service', undefined, false, undefined],
  ] as const)('names %s', async (_name, allowHostSwitch, select, hostDirectory) => {
    await using f = await fixture()
    if (allowHostSwitch !== undefined) f.ctx.provide('toolExecHosts', { allowHostSwitch } satisfies Pick<ToolExecHost.ToolExecHostService, 'allowHostSwitch'>)
    if (select) f.agent.session.append('workspace-root/change', { cwd: f.root, host: { id: 'build', cwd: '/srv/app' } })
    // The entry restored after a transform that removes it names the same directory.
    f.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => ({ ...await next(), contexts: [] }))
    expect((await f.assemble()).contexts).toEqual([
      { name: 'working-directory:current', text: line(hostDirectory ?? f.root), interpolate: false },
    ])
  })

  it('keeps the remote directory through local recovery and follows routing unload, reload and an explicit return', async () => {
    await using f = await fixture()
    const { ctx, agent, root } = f
    const seen = probe(ctx, 'probe', 'bound')
    offerHosts(ctx)
    const router = ctx.plugin(ToolExecHost, ToolExecHost.Config({ allowHostSwitch: false }))
    await router
    agent.session.append('workspace-root/change', { cwd: join(root, 'missing'), host: selected })
    const remoteContext = renderContextSnapshot(await f.assemble())
    expect(remoteContext).toContain(line(selected.cwd))
    expect(remoteContext).not.toContain(line(root))
    expect(ctx.workingDirectory.get(agent.session)).toBe(root)
    expect((await call(ctx, agent, 'probe')).isError).toBe(false)
    await router.dispose()
    expect((await f.assemble()).contexts.map(entry => entry.text)).toEqual([unavailable])
    expect((await call(ctx, agent, 'probe')).isError).toBe(true)
    expect(seen).toEqual([selected])
    await ctx.plugin(ToolExecHost, ToolExecHost.Config({ allowHostSwitch: true }))
    const context = renderContextSnapshot(await f.assemble())
    expect(context).toContain(line(root))
    expect(context).toContain('Tool calls run on host "build" (Build) in directory "/srv/app"')
    expect((await call(ctx, agent, 'probe')).isError).toBe(false)
    expect((await call(ctx, agent, 'change_host', { host: 'local' })).isError).toBe(false)
    expect(ctx.workingDirectory.host(agent.session)).toBeUndefined()
    expect((await call(ctx, agent, 'probe')).isError).toBe(false)
    expect(seen).toEqual([selected, selected, undefined])
  })

  it('denies only an unrouted local fallback for the selected Session until the context plugin unloads', async () => {
    await using f = await fixture()
    const { ctx, agent } = f
    const local = probe(ctx, 'local_only')
    const bound = probe(ctx, 'bound', 'bound')
    probe(ctx, 'independent', 'independent')
    probe(ctx, 'explicit', 'explicit')
    agent.session.append('workspace-root/change', { cwd: f.root, host: selected })
    ctx.on('system-prompt/assemble', async (_assembly, _context, next) => ({ ...await next(), contexts: [] }))
    expect((await f.assemble()).contexts).toEqual([{ name: 'working-directory:current', text: unavailable, interpolate: false }])
    for (const name of ['local_only', 'bound']) {
      expect(await call(ctx, agent, name)).toMatchObject({
        isError: true, error: { message: unavailable, info: { name: 'HostUnavailableError', code: 'HOST_UNAVAILABLE' } },
      })
    }
    expect(local).toEqual([])
    expect(bound).toEqual([])
    for (const name of ['independent', 'explicit']) expect((await call(ctx, agent, name)).isError).toBe(false)
    const sibling = await ctx.agentLoop.create(brandString<SessionId>('local-sibling'), {}, { cwd: f.root })
    expect((await call(ctx, sibling, 'bound')).isError).toBe(false)
    expect((await call(ctx, undefined, 'local_only')).isError).toBe(false)
    await f.contextFiber.dispose()
    expect((await call(ctx, agent, 'bound')).isError).toBe(false)
    await ctx.plugin(WorkingDirectoryContext)
    expect((await call(ctx, agent, 'bound')).isError).toBe(true)
    agent.session.append('workspace-root/change', { cwd: f.root })
    expect((await call(ctx, agent, 'bound')).isError).toBe(false)
    expect(bound).toEqual([undefined, undefined, undefined])
  })

  it.each([
    ['prefix', 'other_probe', {}],
    ['parameter', 'probe', { host: 'other' }],
  ] as const)('leaves an explicit %s target bound even with a stored selection', async (style, name, args) => {
    await using f = await fixture()
    const seen = probe(f.ctx, 'probe', 'bound')
    offerHosts(f.ctx)
    await f.ctx.plugin(ToolExecHost, ToolExecHost.Config({ style }))
    f.agent.session.append('workspace-root/change', { cwd: f.root, host: selected })
    expect((await call(f.ctx, f.agent, name, args)).isError).toBe(false)
    expect(seen).toEqual([{ id: 'other' }])
  })

  it('keeps a program call on the host inherited from its parent even without the routing service', async () => {
    await using f = await fixture()
    const seen = probe(f.ctx, 'probe', 'bound')
    f.agent.session.append('workspace-root/change', { cwd: f.root, host: selected })
    const host = { id: brandString<ToolHostId>('other'), cwd: '/opt/other' }
    const programs = new ToolExecutionPipeline(f.ctx, { get: name => f.ctx.tools.get(name, f.agent) })
    const prepared = await programs.prepare({
      name: 'probe', arguments: {}, callId: ToolCallId('nested'), signal: new AbortController().signal, agent: f.agent,
      parent: { token: Symbol('run_code') as ToolExecutionToken, host },
    })
    assert(prepared.kind === 'dispatch')
    const outcome = await programs.dispatch(prepared.exec)
    expect((await programs.complete(prepared.exec, outcome)).isError).toBe(false)
    expect(seen).toEqual([host])
  })

  it('removes the entry and stops validating the directory when the plugin is disposed', async () => {
    await using f = await fixture()
    expect((await f.assemble()).contexts.map(entry => entry.name)).toEqual(['working-directory:current'])
    await f.contextFiber.dispose()
    const ensure = vi.spyOn(f.ctx.workingDirectory, 'ensure')
    try {
      expect((await f.assemble()).contexts).toEqual([])
      expect(ensure).not.toHaveBeenCalled()
    } finally {
      ensure.mockRestore()
    }
  })

  it('fails an assembly during which the plugin is disposed', async () => {
    await using f = await fixture()
    f.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      await f.contextFiber.dispose()
      return next()
    })
    await expect(f.assemble()).rejects.toMatchObject({
      name: 'WorkingDirectoryError',
      code: 'WORKING_DIRECTORY_UNAVAILABLE',
      message: 'working-directory context disposed',
    })
  })
})
