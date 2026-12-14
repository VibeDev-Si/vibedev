/** Windows and POSIX clients sharing a native or program registry. Only the remote peer is scripted. */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { agentEvents, assembleContextFor } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalBashExecutor from '@deepseek-ai/dsh-bash-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import ExecHostRegistry, { type ExecHostCapabilities } from '@deepseek-ai/dsh-exec-host'
import { EXEC_HOST_PROTOCOL_VERSION, HANDSHAKE_LIMITS, RpcPeer } from '@deepseek-ai/dsh-exec-host/src/protocol.ts'
import LocalJobs from '@deepseek-ai/dsh-jobs-local'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import { PwshLocalExecutor } from '@deepseek-ai/dsh-pwsh-local'
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as PersistentBash from '@deepseek-ai/dsh-tool-bash-persistent'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import * as ToolPwsh from '@deepseek-ai/dsh-tool-pwsh'
import * as PersistentPwsh from '@deepseek-ai/dsh-tool-pwsh-persistent'
import { executeDefinitionFixture } from '@deepseek-ai/dsh-tool-testkit'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import Approval from '@deepseek-ai/dsh-user-approval'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as Routing from '../src/index.ts'

const remote = { host: 'ssh-fixture', cwd: '/srv/work space' }
const args = { description: 'Report the remote directory', command: 'pwd' }
const linux: ExecHostCapabilities = {
  platform: 'linux', cwd: '/daemon', home: '/home/test', sandbox: { runners: ['bwrap'], enforcement: 'full' }, bash: true, search: true,
}
const noSandbox = { runners: [], enforcement: 'none' } as const
const legacy: ExecHostCapabilities = { platform: 'linux', cwd: '/', home: '/', sandbox: linux.sandbox }

/** Exercises binding dispatch inside the real program registry, without running model code. */
class Program extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fixture'
  override resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: 5000 }
  }
  override async run(request: PtcRunRequest): Promise<PtcRunResult> {
    const tools = request.bindings[0]!.functions
    expect(tools.pwsh).toBeUndefined()
    await tools.bash!(args)
    return { output: [] }
  }
}

/** Resolve time and byte caps like Windows; any attempt to start a local process is a test failure. */
class WindowsShell extends PwshLocalExecutor {
  static override inject = ['subprocess', 'sandboxPolicy']
  override get sandboxMode() { return 'workspace-write' as const }
  override execute(): never { throw new Error('Unexpected local PowerShell execution') }
}

interface Run {
  readonly args: { readonly command?: string; readonly cwd?: string; readonly path?: string }
  readonly sandbox?: { readonly mode: string; readonly workspaceRoot: string }
}

function endpoint(ctx: Context, facts: ExecHostCapabilities = linux) {
  const requests: Run[] = []
  const opened = vi.fn(async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const peer = new RpcPeer(output, input, HANDSHAKE_LIMITS, async (method, params) => {
      if (method === 'auth') return {
        ...facts, mechanism: 'transport', protocol: EXEC_HOST_PROTOCOL_VERSION, capabilities: [],
        daemon: { version: '1.0.0', node: process.versions.node, platform: facts.platform, path: '/fixture/daemon.js' },
      }
      const run = params as Run
      if (run.args.path !== undefined) return { kind: 'directory', path: run.args.path }
      requests.push(run)
      return {
        kind: 'exited', exitCode: 0, signal: null, cwd: run.args.cwd,
        stdout: { text: 'remote directory\n', truncated: false }, stderr: { text: '', truncated: false },
        sandbox: { mode: run.sandbox?.mode, enforcement: 'full', denied: false },
      }
    })
    return { input, output, security: { kind: 'authenticated-transport' as const }, ended: peer.closed,
      close: () => { input.end(); output.end() } }
  })
  const handle = ctx.execHosts.handle(remote.host)
  const dispose = ctx.execHosts.register({ handle, displayName: 'Test target' }, { open: opened })
  return { dispose, requests, opened, handle }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function boot(options: { platform?: 'posix' | 'windows'; ptc?: boolean; minimal?: boolean; switchable?: boolean } = {}) {
  const ctx = new Context()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'shell-selection-')))
  cleanups.push(async () => { try { await ctx.fiber.dispose() } finally { await rm(root, { recursive: true, force: true }) } })
  if (options.ptc) await ctx.plugin(Program)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: options.ptc ? 'ptc' : 'native' } })
  const harness = await mountAgentLoopTestHarness(ctx)
  const windows = options.platform !== 'posix'
  const file = join(root, 'cordis.yml')
  await writeFile(file, [
    '- name: cordis:subprocess', '- name: cordis:policy', '  config:', '    mode: workspace-write',
    '- name: cordis:approval', '- name: cordis:env', '- name: cordis:shell',
    '- name: cordis:jobs', '- name: cordis:job-tools', '- name: cordis:registry',
    '- name: cordis:route', `  config: { allowHostSwitch: ${options.switchable === true} }`,
    '- name: cordis:bash',
    ...options.minimal ? ['  config: { remoteOnly: true, enableRunInBackground: false }'] : [],
    ...windows && !options.minimal ? ['- name: cordis:pwsh'] : [],
  ].join('\n') + '\n')
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, {
    include: Include, subprocess: LocalSubprocess, policy: SandboxPolicy, approval: Approval, env: ShellEnv,
    shell: windows ? WindowsShell : LocalBashExecutor, jobs: LocalJobs, 'job-tools': ToolJobs,
    registry: ExecHostRegistry, route: Routing, bash: ToolBash, pwsh: ToolPwsh,
  })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(file).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  if (options.minimal) {
    ctx.provide('terminals', {})
    if (windows) await ctx.plugin(PersistentPwsh, PersistentPwsh.Config({}))
    else await ctx.plugin(PersistentBash, PersistentBash.Config({}))
  }
  const make = (id: string) => harness.create(brandString<SessionId>(id), { provider: 'scripted', model: 'shell' }, { cwd: root })
  const owner = await make('a')
  const localExecution = vi.spyOn(ctx.shell, 'execute').mockImplementation(() => { throw new Error('Unexpected local execution') })
  const list = (agent = owner) => ctx.tools.getAll(agent).map(tool => tool.name).filter(tool => tool === 'bash' || tool === 'pwsh')
  const capture = () => ToolStep.capture(ctx.tools, owner)
  const assemble = () => ctx.systemPrompt.assemble({ ...assembleContextFor(owner), toolStep: capture() })
  const environment = async () => (await assemble()).contexts.find(entry => entry.name === 'tool-exec-host:environment')!.text
  const select = (value?: { host: string; cwd: string }) => ctx.toolExecHosts.set(owner.session, value)
  let id = 0
  const call = async (name: string, input: object = args, toolStep = capture()) => (await ctx.tools.execute({
    agent: owner, signal: new AbortController().signal, toolStep,
    calls: [{ type: 'tool-call', id: ToolCallId(`test-${++id}`), name, arguments: JSON.stringify(input) }],
  })).results[0]!.result
  return { ctx, root, owner, make, localExecution, list, capture, assemble, environment, select, call }
}

describe('per-session commands', () => {
  it('restores Windows PowerShell, keeps a sibling local, and rejects the previous step after switching', async () => {
    const f = await boot()
    const peer = endpoint(f.ctx)
    const sibling = await f.make('b')
    const release = f.owner.ctx.tools.restrict({ allow: ['bash', 'pwsh'] })
    const local = f.capture()
    expect(f.list()).toEqual(['pwsh'])
    expect(await f.environment()).toBe('')
    expect(peer.opened).not.toHaveBeenCalled()
    await f.select(remote)
    expect(f.list()).toEqual(['bash'])
    expect(f.list(sibling)).toEqual(['pwsh'])
    expect(f.ctx.tools.get('pwsh', f.owner)).toBeUndefined()
    const command = f.ctx.tools.get('bash', f.owner)!
    expect(command).toBe(f.ctx.tools.get('bash', f.owner))
    expect(command.description).toContain('remote POSIX')
    expect(command.description).not.toContain('DSH_')
    expect(JSON.stringify(command.parameters)).not.toContain('moves to the background')
    expect((await f.assemble()).sections.find(section => section.name === 'tool:pwsh')?.text).toBe('')
    expect(await f.environment()).toContain('Target OS: Linux. Remote shell: Bash')
    expect((await f.call('pwsh', args, local)).isError).toBe(true)
    const first = f.capture()
    expect((await f.call('bash', args, first)).value).toMatchObject({ cwd: remote.cwd, stdout: { text: 'remote directory\n' } })
    expect(peer.requests[0]).toMatchObject({ args: { command: 'pwd', cwd: remote.cwd } })
    expect(peer.requests[0]?.sandbox).toEqual({ mode: 'workspace-write', workspaceRoot: remote.cwd })
    const allow = f.owner.ctx.tools.restrict({ deny: ['bash'] })
    expect(f.list()).toEqual([])
    expect((await f.call('bash', args, first)).isError).toBe(true)
    allow()
    await f.select({ ...remote, cwd: '/other' })
    expect((await f.call('bash', args, first)).isError).toBe(true)
    await f.select()
    expect(f.list()).toEqual(['pwsh'])
    expect((await f.call('bash', args, first)).isError).toBe(true)
    expect(peer.opened).toHaveBeenCalledOnce()
    expect(peer.requests).toHaveLength(1)
    expect(f.localExecution).not.toHaveBeenCalled()
    release()
  })

  it('rejects an already declared machine operation when the user changes targets before dispatch', async () => {
    const f = await boot()
    endpoint(f.ctx)
    const touched = vi.fn(async () => null)
    f.ctx.tools.register(defineTool({
      name: 'machine_operation', description: 'Remember where this ran.', host: 'bound', parameters: {},
      output: { schema: { type: 'null' }, render: () => [] }, execute: touched,
    }))
    const initial = f.capture()
    await f.ctx.systemPrompt.assemble({ ...assembleContextFor(f.owner), toolStep: initial })
    await f.select(remote)
    expect((await f.call('machine_operation', {}, initial)).error?.info?.code).toBe('HOST_UNAVAILABLE')
    const selected = f.capture()
    await f.ctx.systemPrompt.assemble({ ...assembleContextFor(f.owner), toolStep: selected })
    expect((await f.call('machine_operation', {}, selected)).isError).toBe(false)
    await f.select()
    expect((await f.call('machine_operation', {}, selected)).error?.info?.code).toBe('HOST_UNAVAILABLE')
    expect(touched).toHaveBeenCalledOnce()
  })

  it.each(['windows', 'posix'] as const)('rechecks the %s local shell after the directory wait', async (platform) => {
    const f = await boot({ platform })
    const peer = endpoint(f.ctx)
    vi.spyOn(f.ctx.workingDirectory, 'ensure').mockImplementationOnce(async () => { await f.select(remote); return f.root })
    const result = await f.call(platform === 'windows' ? 'pwsh' : 'bash')
    expect(result.error?.info?.code).toBe('TOOL_CONTEXT_UNAVAILABLE')
    expect(peer.requests).toHaveLength(0)
    expect(f.localExecution).not.toHaveBeenCalled()
  })

  it('never lets a remote Bash definition execute locally, even under the same name on POSIX', async () => {
    const f = await boot({ platform: 'posix' })
    const peer = endpoint(f.ctx)
    const local = f.capture()
    await f.select(remote)
    const step = f.capture()
    const tool = f.ctx.tools.get('bash', f.owner)!
    expect((await f.call('bash', args, local)).isError).toBe(true)
    const unbound = await executeDefinitionFixture(f.ctx, { ...tool, resolveHost: () => undefined }, {
      signal: new AbortController().signal, name: 'bash', callId: ToolCallId('unbound'), arguments: args, agent: f.owner,
    })
    expect(unbound.isError).toBe(true)
    peer.dispose()
    expect(f.list()).toEqual([])
    expect(await f.environment()).toContain('No verified connection')
    const replacement = endpoint(f.ctx)
    await f.select(remote)
    expect((await f.call('bash', args, step)).isError).toBe(true)
    const newStep = f.capture()
    await f.select()
    expect(f.list()).toEqual(['bash'])
    expect((await f.call('bash', args, newStep)).isError).toBe(true)
    expect(replacement.requests).toHaveLength(0)
    expect(f.localExecution).not.toHaveBeenCalled()
  })

  it('uses the host, shell and policy from a cold selection on the first real model request, not on inspection', async () => {
    const f = await boot()
    const peer = endpoint(f.ctx)
    const model = new MockAdapter([toolCallResponse('pwd', 'bash', args), textResponse('ok'), textResponse('local')])
    f.ctx.llm.registerAdapter(['scripted'], model)
    f.owner.session.append('workspace-root/change', { cwd: f.root, host: { id: remote.host, cwd: remote.cwd } })
    expect(f.list()).toEqual([])
    expect(await f.environment()).toContain('No verified connection')
    expect(peer.opened).not.toHaveBeenCalled()
    const send = async () => {
      f.owner.followup(createUserMessage({ content: [{ type: 'text', text: 'Where am I?' }], source: { kind: 'user' } }))
      await f.owner.whenIdle()
    }
    await send()
    expect(peer.requests).toHaveLength(1)
    await f.select()
    await send()
    expect(model.requests.map(request => request.tools?.map(tool => tool.name).filter(name => ['pwsh', 'bash'].includes(name))))
      .toEqual([['bash'], ['bash'], ['pwsh']])
    const context = model.requests[0]!.messages.flatMap(m => m.content.flatMap(b => b.type === 'text' ? [b.text] : [])).join('\n')
    expect(context).toContain('Target OS: Linux.')
    expect(context).toContain(remote.cwd)
    expect(context).not.toContain('On Windows a killed process')
    expect(context).not.toContain(f.root)
    expect(model.requests[1]!.messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('remote directory'))).toBe(true)
    const events = f.owner.session.snapshotEvents()
    expect(events.filter(e => e.type === 'request/header').map(e => [e.data.reason, e.data.header.tools?.map(t => t.name)
      .filter(t => t === 'bash' || t === 'pwsh')])).toEqual([['initial', ['bash']], ['change', ['pwsh']]])
    expect(events.filter(e => e.type === 'tool/call').map(e => e.data.name)).toEqual(['bash'])
    expect(events.filter(e => e.type === 'developer/message').flatMap(e => e.data.message.content)).toEqual([
      { type: 'tool-addition', toolName: 'pwsh' }, { type: 'tool-removal', toolName: 'bash' },
    ])
    expect(peer.opened).toHaveBeenCalledOnce()
    expect(f.localExecution).not.toHaveBeenCalled()
  })

  it.each([
    ['Windows', { ...linux, platform: 'win32' }, 'No remote shell'],
    ['missing Bash', { ...linux, bash: false, search: false }, 'Bash unavailable'],
    ['old daemon', legacy, 'not verified'],
    ['no runner', { ...linux, sandbox: noSandbox }, 'No command sandbox'],
    ['missing runner name', { ...linux, sandbox: { runners: [], enforcement: 'full' } }, 'No command sandbox'],
    ['unsupported runner', { ...linux, sandbox: { runners: ['landlock'], enforcement: 'full' } }, 'No command sandbox'],
    ['macOS without a supported runner', { ...linux, platform: 'darwin' }, 'No command sandbox'],
    ['unknown platform', { ...legacy, platform: 'arbitrary instruction' }, 'Target OS: other'],
  ] as const)('keeps file access but provides no misleading shell for %s', async (_label, facts, expected) => {
    const f = await boot()
    const peer = endpoint(f.ctx, facts)
    await f.select(remote)
    expect(f.list()).toEqual([])
    expect(await f.environment()).toContain(expected)
    expect(await f.environment()).not.toContain('arbitrary instruction')
    expect(f.ctx.toolExecHosts.selectionOf(f.owner.session)).toEqual(remote)
    expect((await f.call('pwsh')).isError).toBe(true)
    expect((await f.call('bash')).isError).toBe(true)
    expect(peer.requests).toHaveLength(0)
    expect(f.localExecution).not.toHaveBeenCalled()
  })

  it('follows a deliberate policy change on macOS but never widens it or runs a stale call', async () => {
    const f = await boot({ switchable: true })
    const peer = endpoint(f.ctx, { ...linux, sandbox: noSandbox, platform: 'darwin' })
    await f.select(remote)
    expect(f.list()).toEqual([])
    expect(await f.environment()).toContain('macOS')
    setSandboxMode(f.owner.session, 'danger-full-access')
    const previous = f.capture()
    expect(f.list()).toEqual(['bash'])
    expect((await f.call('bash')).isError).toBe(false)
    expect(peer.requests[0]?.sandbox?.mode).toBe('danger-full-access')
    setSandboxMode(f.owner.session, 'read-only')
    expect((await f.call('bash', args, previous)).isError).toBe(true)
    expect(f.list()).toEqual([])
    expect(peer.requests).toHaveLength(1)
  })

  it('pins the job to its original target and discards an approval after the user switches back', async () => {
    const f = await boot()
    const peer = endpoint(f.ctx)
    await f.select(remote)
    const task = await f.call('bash', { ...args, run_in_background: true })
    expect(task.value).toMatchObject({ kind: 'background', cwd: remote.cwd })
    const job = f.ctx.jobs.list(f.owner.id)[0]!
    await f.select()
    expect(() => f.ctx.jobs.get(job.id)).toThrow('belongs to another session')
    await vi.waitFor(() => { expect(f.ctx.jobs.get(job.id, f.owner.id).status).toBe('completed') })
    await f.select(remote)
    f.owner.session.append('turn/start', { turn: 1 })
    const asked: string[] = []
    f.ctx.on('approval/request', async ({ reason }) => {
      asked.push(reason ?? '')
      await f.select()
      return 'allowed-once'
    })
    const result = await f.call('bash', { ...args, sandbox_permissions: 'danger-full-access', justification: 'Fixture only' })
    expect(asked[0]).toContain(remote.cwd)
    expect(result.isError).toBe(true)
    expect(peer.requests).toHaveLength(1)
    expect(f.localExecution).not.toHaveBeenCalled()
  })

  it('keeps an offline host selected without opening it during lookup and honors cancellation', async () => {
    const f = await boot()
    const open = vi.fn(async () => { throw new Error('private detail') })
    const id = 'offline'
    f.ctx.execHosts.register({ handle: f.ctx.execHosts.handle(id), displayName: id }, { open })
    const prepare = (signal = new AbortController().signal) => agentEvents(f.ctx, f.owner).serial('agent/prepare-tools', { signal })
    await prepare()
    for (const key of ['missing', id]) {
      f.owner.session.append('workspace-root/change', { cwd: f.root, host: { id: key, cwd: remote.cwd } })
      await prepare()
      expect(f.list()).toEqual([])
      expect(await f.environment()).not.toContain('private detail')
    }
    expect(open).toHaveBeenCalledOnce()
    await expect(prepare(AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped')
    expect(f.localExecution).not.toHaveBeenCalled()
  })

  it('exposes the same remote command in the PTC SDK and the program dispatcher', async () => {
    const f = await boot({ ptc: true })
    const sdk = async () => (await f.assemble()).sections.find(section => section.name === 'tools:sdk')?.text
    expect(await sdk()).toContain('pwsh')
    const peer = endpoint(f.ctx)
    await f.select(remote)
    expect(await sdk()).toContain('remote POSIX')
    expect(await sdk()).not.toContain('pwsh')
    const step = f.capture()
    await f.ctx.systemPrompt.assemble({ ...assembleContextFor(f.owner), toolStep: step })
    const result = await f.call('run_code', { description: 'Ask the remote shell', code: 'await tools.bash({command:"pwd"})' }, step)
    expect(result.isError, JSON.stringify(result.content)).toBe(false)
    expect(peer.requests[0]?.args.cwd).toBe(remote.cwd)
    expect(f.localExecution).not.toHaveBeenCalled()
    await f.select()
    expect(await sdk()).toContain('pwsh')
  })

  it.each(['windows', 'posix'] as const)('replaces only the local persistent shell in a minimal %s preset', async (platform) => {
    const f = await boot({ platform, minimal: true })
    const here = platform === 'windows' ? 'pwsh' : 'bash'
    const definition = f.ctx.tools.get(here, f.owner)!
    expect(definition.description).toContain('persistent')
    endpoint(f.ctx)
    await f.select(remote)
    expect(f.list()).toEqual(['bash'])
    const command = f.ctx.tools.get('bash', f.owner)!
    expect(command.description).toContain('fresh shell')
    expect(JSON.stringify(command.parameters)).not.toContain('run_in_background')
    expect((await f.call('bash')).isError).toBe(false)
    await f.select()
    expect(f.ctx.tools.get(here, f.owner)).toBe(definition)
    expect(f.localExecution).not.toHaveBeenCalled()
  })
})
