/** Desktop-only SSH management through invocation-bound Cordis services and disposable in-process execution hosts. */
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService, registerScopedAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { HarnessError } from '@deepseek-ai/dsh-error'
import ExecHostRegistry, { type ExecHostConfirmation } from '@deepseek-ai/dsh-exec-host'
import { SshHostKeyUntrustedError } from '@deepseek-ai/dsh-exec-host-ssh'
import * as ExecHostPolicy from '@deepseek-ai/dsh-exec-host-policy'
import * as SshDiscovery from '@deepseek-ai/dsh-exec-host-ssh-config'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { PeerScope, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import ExecHostOptionService, { type ExecHostOptionHost, type SshHostDraft, type SshHostIssue } from '../src/index.ts'
import { ManagedSshStore } from '../src/managed-store.ts'
import { inProcessRegistry } from './fixtures/in-process-registry.ts'

const alias = { handle: 'ssh-build', displayName: 'build' }
const external = { ...alias, source: 'openssh', revision: '', draft: null }
const externalText = 'Host build\n  HostName build.example.test\n'
const fingerprint = `SHA256:${'x'.repeat(43)}`
const question: ExecHostConfirmation = {
  hostname: 'build.example.test', port: 2222, keys: [{ type: 'ED25519', fingerprint }], detail: 'private HostKeyAlias',
}
const challenge = { kind: 'trust', hostname: question.hostname, port: question.port, keys: question.keys }
const changed = { kind: 'failed', issue: 'changed' }

function caller(ctx: Context, peer: PeerScope) {
  function invoke(service: string, method: string) {
    const invocation: RemoteInvocation = {
      service, request: { namespace: service, method, args: {} }, peer, signal: peer.signal,
      uplink() { throw new Error('SSH settings do not use a request stream') },
    }
    return ctx.extend({ invocation })
  }
  return {
    sshManager: invoke('sshManager', 'list').sshManager,
    execHostOption: invoke('execHostOption', 'watchHosts').execHostOption,
  }
}

/** The list a caller receives first when it follows the hosts. */
async function hostsOf({ execHostOption }: Pick<Context, 'execHostOption'>): Promise<readonly ExecHostOptionHost[]> {
  const stop = new AbortController()
  try {
    for await (const hosts of execHostOption.watchHosts(stop.signal)) return hosts
  } finally {
    stop.abort()
  }
  throw new Error('the host list ended')
}

/** Read one caller's lists until it receives `expected`; a list that never comes runs into the test's timeout. */
async function reads(lists: AsyncIterator<readonly ExecHostOptionHost[]>, expected: readonly ExecHostOptionHost[]): Promise<void> {
  for (;;) {
    const next = await lists.next()
    if (next.done === true) throw new Error('the host list ended')
    if (isDeepStrictEqual(next.value, expected)) return
  }
}

let sessions = 0

/** Start a Session in one directory, as a new Session of a workspace does, and leave its Agent idle. */
async function open(ctx: Context, cwd: string): Promise<Agent> {
  return await registerScopedAgent(ctx, await createUnpublishedSession(ctx, { id: SessionId(`ssh-manager-${++sessions}`), meta: { cwd } }))
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

/** Keep provider registration, discovery, the Desktop credential check and the Session's hosts real. No process may start. */
async function boot(options: { home?: 'relative' | 'absent'; corrupt?: boolean; agents?: boolean } = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'vd-manager-')))
  const ctx = new Context()
  const forbidden = vi.fn(() => { throw new Error('SSH must never be started by this fixture') })
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
      expect(forbidden).not.toHaveBeenCalled()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
  vi.stubEnv('DSH_HOME', home)
  const root = join(home, 'state', 'ssh-profiles')
  const manifest = join(root, 'hosts.json')
  if (options.corrupt) {
    await mkdir(root, { recursive: true, mode: 0o700 })
    await writeFile(manifest, 'not a valid manifest', { mode: 0o600 })
  }
  const folder = join(home, 'project data')
  const file = join(home, 'external', 'config')
  await mkdir(folder)
  await mkdir(join(home, 'external'))
  await writeFile(file, externalText)
  const draft: SshHostDraft = {
    name: 'Build workspace', hostname: question.hostname, user: 'builder', port: question.port,
    directory: folder, auth: 'agent', identityFile: '',
  }
  const offline = inProcessRegistry([], { cwd: folder, home })
  /** Runs before each remote function while set, as an event between a request and the host's answer. */
  const checks: { before: (() => Promise<void>) | undefined } = { before: undefined }
  vi.spyOn(ExecHostRegistry.prototype, 'define').mockImplementation((fn, settings) => {
    const run = offline.define(fn, settings)
    return async (...call) => {
      await checks.before?.()
      return await run(...call)
    }
  })
  const capabilities = vi.spyOn(ExecHostRegistry.prototype, 'capabilities').mockImplementation(offline.capabilities.bind(offline))
  await ctx.plugin(Connection)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  if (options.agents !== false) await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: home })
  await ctx.plugin(WorkingDirectory, { defaultDirectory: home })
  await ctx.plugin(ExecHostRegistry)
  ctx.provide('subprocess', { resolveExecutable: forbidden, spawn: forbidden })
  const discovery = ctx.plugin(SshDiscovery, { file, hosts: [], debounceMs: 100, ssh: { knownHostsFile: join(home, 'external-trust') } })
  await discovery
  await ctx.plugin(ExecHostPolicy, ExecHostPolicy.Config({}))
  const store = join(home, 'workspaces')
  const option = ctx.plugin(ExecHostOptionService, { workspaces: store })
  await option
  const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const remote = caller(ctx, owner)
  if (options.home === 'relative') vi.stubEnv('DSH_HOME', 'relative')
  if (options.home === 'absent') vi.stubEnv('DSH_HOME', undefined)
  const credential = 'X'.repeat(43)
  const desktop = ctx.plugin(DesktopAuthentication, { readSecret: () => credential })
  await desktop
  const verified = ctx.connection.authentication.authenticate({ headers: { cookie: `dsh-desktop-session=${credential}` } })
  if ('rejection' in verified) throw new Error('The fixture Desktop did not authenticate')
  const peer = verified.peer
  const local = caller(ctx, peer)
  const signal = new AbortController().signal
  const profiles = async () => (await readdir(root)).filter(name => name.endsWith('.conf')).sort()
  return {
    ctx, desktop, discovery, option, local, remote, peer, signal,
    draft, folder, home, file, manifest, store, profiles, capabilities, offline, checks,
  }
}

function rejected(operation: Promise<unknown>, issue: SshHostIssue) {
  return expect(operation).rejects.toMatchObject({ code: 'sshManager/failed', details: { issue } })
}

function hidden(operation: Promise<unknown>, handle: string) {
  return expect(operation).rejects.toMatchObject({ code: 'execHostOption/unknown-host', details: { handle } })
}

describe('Desktop authority and picker isolation', () => {
  it('denies every management operation without an invocation or with a browser, another owner or a cloned Peer', async () => {
    const { ctx, local, remote, peer, draft, signal, capabilities, profiles } = await boot()
    const saved = await local.sshManager.save(draft, null, '', signal)
    const original = await profiles()
    const clone = caller(ctx, { ...peer, dispose: () => Promise.resolve() })
    const preview = vi.spyOn(ctx.sshHostProviders, 'preview')
    for (const { sshManager } of [ctx, caller(ctx, ctx.connection.browserPeer), remote, clone]) {
      await rejected(sshManager.list(signal), 'denied')
      await rejected(sshManager.save(draft, null, '', signal), 'denied')
      await rejected(sshManager.removeHost(saved.handle, saved.revision, signal), 'denied')
      await rejected(sshManager.test({ kind: 'saved', handle: saved.handle }, null, signal), 'denied')
      await rejected(sshManager.test({ kind: 'draft', draft }, fingerprint, signal), 'denied')
    }
    expect(await local.sshManager.list(signal)).toEqual([saved, external])
    expect(await profiles()).toEqual(original)
    expect(preview).not.toHaveBeenCalled()
    expect(capabilities).not.toHaveBeenCalled()
  })

  it('lists a managed host with its starting folder to Desktop alone and refuses its handle from every other caller', async () => {
    const { ctx, local, remote, draft, folder, store, signal, capabilities } = await boot()
    const { handle, displayName } = await local.sshManager.save(draft, null, '', signal)
    expect(await hostsOf(local)).toEqual([alias, { handle, displayName, directory: folder }])
    for (const other of [ctx, caller(ctx, ctx.connection.browserPeer), remote]) {
      expect(await hostsOf(other)).toEqual([alias])
      const { execHostOption } = other
      await hidden(execHostOption.listDirectories(handle, folder, signal), handle)
      await hidden(execHostOption.createWorkspace(handle, folder, signal), handle)
      await hidden(execHostOption.connect(handle, signal)[Symbol.asyncIterator]().next(), handle)
    }
    expect(capabilities).not.toHaveBeenCalled()
    await expect(readdir(store)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await local.execHostOption.listDirectories(handle, folder, signal)).toMatchObject({ path: folder, directories: [] })
  })

  it('runs a Session of a workspace Desktop added on its managed host, whichever device starts it', async () => {
    const { ctx, local, draft, folder, signal } = await boot()
    const { handle } = await local.sshManager.save(draft, null, '', signal)
    const { path } = await local.execHostOption.createWorkspace(handle, folder, signal)
    const { session } = await open(ctx, path)
    const host = { kind: 'exec-host', id: handle, cwd: folder }
    expect(ctx.execHostPolicy.allowedHosts(session)).toEqual([host])
    expect(ctx.execHostPolicy.currentHost(session)).toEqual(host)
  })

  it('sends Desktop a new list after each edit, also of the starting folder alone, and withdraws the hosts with its settings', async () => {
    const { local, remote, draft, folder, signal, discovery } = await boot()
    const stop = new AbortController()
    const mine = local.execHostOption.watchHosts(stop.signal)[Symbol.asyncIterator]()
    const other = remote.execHostOption.watchHosts(stop.signal)[Symbol.asyncIterator]()
    await reads(mine, [alias])
    await reads(other, [alias])
    const saved = await local.sshManager.save(draft, null, '', signal)
    const listed = { handle: saved.handle, displayName: saved.displayName }
    await reads(mine, [alias, { ...listed, directory: folder }])
    const edited = await local.sshManager.save({ ...draft, directory: '' }, saved.handle, saved.revision, signal)
    expect(edited.handle).toBe(saved.handle)
    await reads(mine, [alias, listed])
    await local.sshManager.removeHost(edited.handle, edited.revision, signal)
    await reads(mine, [alias])
    // Discovery owns the aliases and mounts the managed hosts.
    await local.sshManager.save(draft, null, '', signal)
    await discovery.dispose()
    await reads(mine, [])
    stop.abort()
    // No list another device received ever held the managed host.
    for (let next = await other.next(); !next.done; next = await other.next()) {
      expect(next.value.every(({ handle }) => handle === alias.handle)).toBe(true)
    }
  })

  it.each(['the Desktop closes', 'the host is deleted'])('adds no workspace when %s while the host checks the folder', async (event) => {
    const { local, peer, draft, folder, store, signal, checks } = await boot()
    const saved = await local.sshManager.save(draft, null, '', signal)
    checks.before = async () => {
      checks.before = undefined
      if (event === 'the Desktop closes') await peer.dispose()
      else await local.sshManager.removeHost(saved.handle, saved.revision, signal)
    }
    await hidden(local.execHostOption.createWorkspace(saved.handle, folder, signal), saved.handle)
    await expect(readdir(store)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['absent', 'relative'] as const)('does not use an ambient fallback when the Desktop home is %s', async (home) => {
    const { local, draft, signal } = await boot({ home })
    await rejected(local.sshManager.list(signal), 'storage')
    await rejected(local.sshManager.save(draft, null, '', signal), 'storage')
    expect(await hostsOf(local)).toEqual([alias])
  })

  it.each(['list', 'watchHosts'])('does not disclose a managed profile if its Peer closes during %s', async (operation) => {
    const { local, draft, signal, peer } = await boot()
    await local.sshManager.save(draft, null, '', signal)
    const snapshot = await local.sshManager.list(signal)
    vi.spyOn(ManagedSshStore.prototype, 'list').mockImplementationOnce(async () => {
      await peer.dispose()
      return snapshot
    })
    if (operation === 'watchHosts') {
      expect(await hostsOf(local)).toEqual([alias])
    } else {
      await rejected(local.sshManager.list(signal), 'denied')
    }
    expect(peer.signal.aborted).toBe(true)
  })

  it('withholds the directory listing if the Peer closes while connecting to a managed host', async () => {
    const { local, draft, signal, peer, capabilities, offline } = await boot()
    const { handle } = await local.sshManager.save(draft, null, '', signal)
    capabilities.mockImplementationOnce(async (host, options) => {
      const facts = await offline.capabilities(host, options)
      await peer.dispose()
      return facts
    })
    await hidden(local.execHostOption.listDirectories(handle, draft.directory, signal), handle)
    expect(peer.signal.aborted).toBe(true)
  })

  it('discards the old read when another discovery source takes ownership under the same Desktop Peer', async () => {
    const { ctx, local, signal, peer, discovery, file, home } = await boot()
    await ctx.plugin(SshDiscovery, {
      file, handlePrefix: 'secondary-', hosts: [], debounceMs: 100, ssh: { knownHostsFile: join(home, 'second-trust') },
    })
    const second = { ...external, handle: 'secondary-build' }
    const snapshot = await local.sshManager.list(signal)
    expect(snapshot).toEqual([external, second])
    vi.spyOn(ManagedSshStore.prototype, 'list').mockImplementationOnce(async () => {
      await discovery.dispose()
      return snapshot
    })
    await rejected(local.sshManager.list(signal), 'denied')
    expect(peer.signal.aborted).toBe(false)
    expect(await local.sshManager.list(signal)).toEqual([second])
  })

  it('does not send a committed identity path back from a retired provider', async () => {
    const { ctx, local, draft, signal, discovery, file } = await boot()
    await ctx.plugin(SshDiscovery, { file, hosts: [], handlePrefix: 'other-', debounceMs: 100, ssh: {} })
    const previous = await local.sshManager.save(draft, null, '', signal)
    vi.spyOn(ManagedSshStore.prototype, 'save').mockImplementationOnce(async () => {
      await discovery.dispose()
      return previous
    })
    await rejected(local.sshManager.save(draft, previous.handle, previous.revision, signal), 'denied')
  })

  it('reports unreadable settings without removing system aliases or replacing the damaged manifest', async () => {
    const { local, signal, manifest } = await boot({ corrupt: true })
    await rejected(local.sshManager.list(signal), 'storage')
    expect(await hostsOf(local)).toEqual([alias])
    expect(await readFile(manifest, 'utf8')).toBe('not a valid manifest')
    await unlink(manifest)
    expect(await local.sshManager.list(signal)).toEqual([external])
  })

  it('revokes registrations and management authority when Desktop unloads, not when a browser remains', async () => {
    const { ctx, local, signal, draft, desktop, peer, profiles, option } = await boot()
    const saved = await local.sshManager.save(draft, null, '', signal)
    expect(ctx.execHosts.list().map(item => item.handle)).toEqual([alias.handle, saved.handle])
    await desktop.dispose()
    expect(peer.signal.aborted).toBe(true)
    await rejected(local.sshManager.list(signal), 'denied')
    expect(ctx.execHosts.list()).toEqual([alias])
    expect(await profiles()).toEqual([])
    await option.dispose()
    expect(ctx.get('sshManager')).toBeUndefined()
    expect(ctx.get('execHostOption')).toBeUndefined()
  })
})

describe('managed profiles and system aliases', () => {
  it('refuses a rename, another connection and a deletion only while a Session on the host has a turn or a job running', async () => {
    const { ctx, local, draft, folder, home, signal } = await boot()
    const manager = local.sshManager
    const saved = await manager.save(draft, null, '', signal)
    const { path } = await local.execHostOption.createWorkspace(saved.handle, folder, signal)
    const owner = await open(ctx, path)
    const elsewhere = await open(ctx, home)
    Object.assign(elsewhere, { status: 'running' })
    let job = false
    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const rest = await next()
      // A follow-up scheduled for later is no running work.
      const scheduled = { kind: 'schedule', items: [{ id: 'later' }] } as never
      return sessionId === owner.id && job ? [scheduled, { kind: 'job', items: [{ id: 'job-1' }] }, ...rest] : [scheduled, ...rest]
    })
    const renamed = { ...draft, name: 'Renamed' }
    const moved = { ...renamed, port: 22 }
    for (const work of ['turn', 'job']) {
      Object.assign(owner, { status: work === 'turn' ? 'running' : 'idle' })
      job = work === 'job'
      await rejected(manager.save(renamed, saved.handle, saved.revision, signal), 'conflict')
      await rejected(manager.save(moved, saved.handle, saved.revision, signal), 'conflict')
      await rejected(manager.removeHost(saved.handle, saved.revision, signal), 'conflict')
    }
    // An edit that keeps the connection is accepted while the work runs.
    const kept = await manager.save({ ...draft, directory: '' }, saved.handle, saved.revision, signal)
    job = false

    // The Session is still loaded, and idle.
    expect(ctx.agents.get(owner.id)).toBe(owner)
    const named = await manager.save(renamed, kept.handle, kept.revision, signal)
    expect(named.handle).toBe(saved.handle)
    const replaced = await manager.save(moved, named.handle, named.revision, signal)
    expect(replaced.handle).not.toBe(saved.handle)
    expect(ctx.execHosts.list().map(({ handle }) => handle)).toEqual([alias.handle, replaced.handle])
    // The Session is not moved to the new connection: its host is gone.
    expect(ctx.execHostPolicy.currentHost(owner.session)).toEqual({ kind: 'exec-host', id: saved.handle, cwd: folder })
    await manager.removeHost(replaced.handle, replaced.revision, signal)
    expect(await manager.list(signal)).toEqual([external])
  })

  it('allows removing a profile on a Host without an Agent registry', async () => {
    const { ctx, local, draft, signal } = await boot({ agents: false })
    expect(ctx.get('agents')).toBeUndefined()
    const saved = await local.sshManager.save(draft, null, '', signal)
    await local.sshManager.removeHost(saved.handle, saved.revision, signal)
    expect(await local.sshManager.list(signal)).toEqual([external])
  })

  it('publishes only committed revisions, checks saved targets and never modifies the external file', async () => {
    const { ctx, local, draft, folder, home, file, signal, capabilities } = await boot()
    const manager = local.sshManager
    expect(await manager.list(signal)).toEqual([external])
    await rejected(manager.save(draft, alias.handle, '', signal), 'denied')
    await rejected(manager.removeHost(alias.handle, '', signal), 'denied')
    const saved = await manager.save(draft, null, '', signal)
    expect(saved).toMatchObject({ source: 'managed', draft, displayName: draft.name })
    expect(await manager.list(signal)).toEqual([saved, external])
    expect(capabilities).not.toHaveBeenCalled()
    const target = { kind: 'saved', handle: saved.handle } as const
    await expect(manager.test(target, null, signal)).resolves.toMatchObject({ kind: 'verified', directory: folder })
    const updated = await manager.save({ ...draft, directory: '' }, saved.handle, saved.revision, signal)
    expect(updated.handle).toBe(saved.handle)
    expect(updated.revision).not.toBe(saved.revision)
    expect(await manager.test({ ...target, revision: saved.revision }, null, signal)).toEqual({ kind: 'failed', issue: 'conflict' })
    expect(await manager.test({ ...target, revision: updated.revision }, null, signal)).toMatchObject({ kind: 'verified', directory: home })
    await rejected(manager.removeHost(saved.handle, saved.revision, signal), 'conflict')
    expect(await hostsOf(local)).toEqual([alias, { handle: updated.handle, displayName: updated.displayName }])
    await manager.removeHost(updated.handle, updated.revision, signal)
    expect(await manager.list(signal)).toEqual([external])
    expect(ctx.execHosts.list()).toEqual([alias])
    expect(await manager.test(target, null, signal)).toEqual({ kind: 'failed', issue: 'missing' })
    expect(await manager.test({ kind: 'saved', handle: alias.handle }, null, signal)).toMatchObject({ kind: 'verified', directory: home })
    expect(await readFile(file, 'utf8')).toBe(externalText)
  })

  it('retains a repairable row when its identity disappears but closes the provider and blocks probes', async () => {
    const { ctx, local, draft, home, signal, capabilities, manifest } = await boot()
    const manager = local.sshManager
    const identityFile = join(home, 'identity fixture')
    const key: SshHostDraft = { ...draft, identityFile, auth: 'key' }
    await writeFile(identityFile, 'fixture metadata only', { mode: 0o600 })
    const saved = await manager.save(key, null, '', signal)
    expect(JSON.stringify(await manager.list(signal))).not.toContain('fixture metadata only')
    expect(await readFile(manifest, 'utf8')).not.toContain('fixture metadata only')
    await unlink(identityFile)
    expect(await manager.test({ kind: 'saved', handle: saved.handle }, null, signal)).toEqual({ kind: 'failed', issue: 'key' })
    expect(await manager.test({ kind: 'draft', draft: key }, null, signal)).toEqual({ kind: 'failed', issue: 'key' })
    const invalid = manager.save(key, saved.handle, saved.revision, signal)
    await rejected(invalid, 'key')
    await expect(invalid).rejects.not.toThrow(identityFile)
    expect(await manager.list(signal)).toEqual([saved, external])
    expect(ctx.execHosts.list()).toEqual([alias])
    expect(capabilities).not.toHaveBeenCalled()
  })

  it('honors cancellation of a settings read and a pending save without publishing a record', async () => {
    const { local, draft, signal } = await boot()
    const stop = new AbortController()
    const read = local.sshManager.list(stop.signal)
    stop.abort()
    await expect(read).rejects.toBe(stop.signal.reason)
    await expect(local.sshManager.list(stop.signal)).rejects.toBe(stop.signal.reason)
    await rejected(local.sshManager.save(draft, null, '', stop.signal), 'cancelled')
    expect(await local.sshManager.list(signal)).toEqual([external])
  })
})

describe('isolated draft checks and explicit trust', () => {
  it('requires a displayed question for the same draft, permits one retry and disposes every private registry', async () => {
    const { ctx, local, remote, draft, signal, capabilities, offline, profiles, manifest } = await boot()
    const manager = local.sshManager
    const saved = await manager.save({ ...draft, name: 'Existing' }, null, '', signal)
    const original = await profiles()
    const before = await readFile(manifest, 'utf8')
    const registered = ctx.execHosts.list()
    const providers = ctx.sshHostProviders
    const createPreview = providers.preview.bind(providers)
    const releases: string[] = []
    const isolated: string[][] = []
    const preview = vi.spyOn(providers, 'preview').mockImplementation(async (config) => {
      const probe = await createPreview(config)
      isolated.push(probe.registry.list().map(item => item.handle))
      return {
        registry: probe.registry,
        async dispose() {
          await probe.dispose()
          releases.push(config.host)
        },
      }
    })
    const answers: boolean[] = []
    const visible: string[][] = []
    capabilities.mockImplementation(async (handle, options) => {
      visible.push(ctx.execHosts.list().map(item => item.handle))
      const accepted = await options.confirm!(question)
      answers.push(accepted)
      if (!accepted) throw new SshHostKeyUntrustedError('secret provider transcript')
      return await offline.capabilities(handle, options)
    })
    const target = { kind: 'draft', draft } as const
    expect(await manager.test(target, fingerprint, signal)).toEqual(changed)
    expect(capabilities).not.toHaveBeenCalled()
    expect(await manager.test(target, null, signal)).toEqual(challenge)
    expect(await manager.test({ kind: 'draft', draft: { ...draft, user: 'other' } }, fingerprint, signal)).toEqual(changed)
    expect(await manager.test(target, fingerprint, signal)).toEqual(changed)
    expect(await manager.test(target, null, signal)).toEqual(challenge)
    await rejected(remote.sshManager.test(target, fingerprint, signal), 'denied')
    expect(await manager.test(target, fingerprint, signal)).toMatchObject({ kind: 'verified', directory: draft.directory })
    expect(await manager.test(target, fingerprint, signal)).toEqual(changed)
    expect(answers).toEqual([false, false, true])
    expect(visible).toEqual(answers.map(() => [alias.handle, saved.handle]))
    expect(releases).toEqual(preview.mock.calls.map(([config]) => config.host))
    expect(isolated).toEqual(releases.map(handle => [handle]))
    expect(releases.length).toBeGreaterThanOrEqual(answers.length)
    expect(ctx.execHosts.list()).toEqual(registered)
    expect(await profiles()).toEqual(original)
    expect(await readFile(manifest, 'utf8')).toBe(before)
  })

  it('does not reuse a question after cancellation, a different saved target or a settings change', async () => {
    const { local, draft, signal, capabilities } = await boot()
    const manager = local.sshManager
    const saved = await manager.save(draft, null, '', signal)
    const target = { kind: 'saved', handle: saved.handle } as const
    const answers: boolean[] = []
    capabilities.mockImplementation(async (_handle, { confirm }) => {
      answers.push(await confirm!(question))
      throw new SshHostKeyUntrustedError('private diagnostic')
    })
    expect(await manager.test(target, null, signal)).toEqual(challenge)
    expect(await manager.test(target, fingerprint, AbortSignal.abort())).toEqual({ kind: 'failed', issue: 'cancelled' })
    expect(await manager.test(target, fingerprint, signal)).toEqual(changed)
    expect(await manager.test(target, null, signal)).toEqual(challenge)
    expect(await manager.test({ kind: 'saved', handle: alias.handle }, fingerprint, signal)).toEqual(changed)
    expect(await manager.test(target, null, signal)).toEqual(challenge)
    await manager.save({ ...draft, directory: '' }, saved.handle, saved.revision, signal)
    expect(await manager.test(target, fingerprint, signal)).toEqual(changed)
    expect(answers).toEqual([false, false, false])
  })

  it('cleans up an unpublished config on setup failure and returns only safe diagnostics', async () => {
    const { ctx, local, draft, signal, profiles, capabilities } = await boot()
    const manager = local.sshManager
    const preview = vi.spyOn(ctx.sshHostProviders, 'preview')
    const invalid = { ...draft, hostname: 'invalid hostname' }
    expect(await manager.test({ kind: 'draft', draft: invalid }, null, signal)).toEqual({ kind: 'failed', issue: 'invalid' })
    expect(preview).not.toHaveBeenCalled()
    preview.mockRejectedValueOnce(new HarnessError('secret key path', 'EXEC_HOST_SSH_DEPENDENCY_MISSING'))
    const target = { kind: 'draft', draft } as const
    expect(await manager.test(target, null, signal)).toEqual({ kind: 'failed', issue: 'dependency' })
    expect(await profiles()).toEqual([])
    capabilities.mockRejectedValueOnce(new HarnessError('private SSH transcript', 'EXEC_HOST_SSH_AUTH_FAILED'))
    expect(await manager.test(target, null, signal)).toEqual({ kind: 'failed', issue: 'auth' })
    expect(await profiles()).toEqual([])
    expect(await manager.list(signal)).toEqual([external])
  })

  it('cancels a pending preview if the original Desktop Peer closes independently of the request', async () => {
    const { local, draft, signal, capabilities, profiles, peer } = await boot()
    capabilities.mockImplementationOnce(async (_handle, options) => {
      await peer.dispose()
      options.signal.throwIfAborted()
      throw new Error('the probe outlived the Desktop Peer')
    })
    const checking = local.sshManager.test({ kind: 'draft', draft }, null, signal)
    await expect(checking).resolves.toEqual({ kind: 'failed', issue: 'cancelled' })
    expect(signal.aborted).toBe(false)
    await rejected(local.sshManager.list(signal), 'denied')
    expect(await profiles()).toEqual([])
  })

  it.each(['cancelled', 'timeout'] as const)('serializes tests and edits until a %s check releases its config', async (issue) => {
    const { local, draft, signal, capabilities, profiles } = await boot()
    const manager = local.sshManager
    const saved = await manager.save(draft, null, '', signal)
    const initial = await profiles()
    const stop = new AbortController()
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    const entered = Promise.withResolvers<AbortSignal>()
    capabilities.mockImplementationOnce(async (_handle, options) => {
      entered.resolve(options.signal)
      await new Promise<void>((resolve) => {
        options.signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
      throw new Error('private transport failure after cancellation')
    })
    const target = { kind: 'draft', draft } as const
    const pending = manager.test(target, null, stop.signal)
    const checking = await Promise.race([entered.promise, pending])
    if (!(checking instanceof AbortSignal)) throw new Error(`Probe settled before connecting: ${checking.kind}`)
    try {
      expect(timeout).toHaveBeenCalledWith(120_000)
      expect(await profiles()).toHaveLength(initial.length + 1)
      expect(await manager.test(target, null, signal)).toEqual({ kind: 'failed', issue: 'conflict' })
      await rejected(manager.save(draft, null, '', signal), 'conflict')
      await rejected(manager.removeHost(saved.handle, saved.revision, signal), 'conflict')
    } finally {
      if (issue === 'timeout') deadline.abort()
      else stop.abort()
      await pending
    }
    expect(checking.aborted).toBe(true)
    await expect(pending).resolves.toEqual({ kind: 'failed', issue })
    expect(await profiles()).toEqual(initial)
    await manager.removeHost(saved.handle, saved.revision, signal)
    expect(await manager.list(signal)).toEqual([external])
  })
})

describe('failures of the add-folder flow', () => {
  it('prefers the specific SSH or wire reason behind wrappers, and returns no provider diagnostics of a managed host', async () => {
    const { local, draft, signal, capabilities } = await boot()
    const { handle } = await local.sshManager.save(draft, null, '', signal)
    for (const [code, reason] of [
      ['EXEC_HOST_WIRE_INCOMPATIBLE', 'wireIncompatible'], ['EXEC_HOST_SSH_NETWORK_TIMEOUT', 'sshTimeout'],
      ['EXEC_HOST_SSH_CONNECTION_FAILED', 'sshNetwork'], ['EXEC_HOST_SSH_CONNECTION_REFUSED', 'sshNetwork'],
      ['EXEC_HOST_SSH_HOST_KEY_CHANGED', 'sshHostKeyChanged'], ['EXEC_HOST_SSH_AUTH_FAILED', 'sshAuthFailed'],
      ['EXEC_HOST_SSH_DAEMON_START_FAILED', 'bootstrapFailed'], ['EXEC_HOST_SSH_NODE_NOT_FOUND', 'nodeNotFound'],
      ['EXEC_HOST_SSH_DEPENDENCY_MISSING', 'sshDependencyMissing'], ['EXEC_HOST_SSH_HOST_KEY_UNTRUSTED', 'sshHostKeyUntrusted'],
    ] as const) {
      const cause = new HarnessError('private key location', code)
      const failure = new HarnessError('private transcript', 'EXEC_HOST_UNREACHABLE', { cause })
      for (const host of [alias.handle, handle]) {
        capabilities.mockRejectedValueOnce(new Error('private filesystem wrapper', { cause: failure }))
        const listing = local.execHostOption.listDirectories(host, undefined, signal)
        await expect(listing).rejects.toMatchObject({ code: 'execHostOption/unavailable', details: { host, reason } })
        if (host === handle) await expect(listing).rejects.not.toThrow('private')
      }
    }
  })

  it('redacts even unclassified failures on a managed host', async () => {
    const { local, draft, signal, capabilities } = await boot()
    const { handle } = await local.sshManager.save(draft, null, '', signal)
    capabilities.mockRejectedValueOnce(new Error('private identity path'))
    const listing = local.execHostOption.listDirectories(handle, draft.directory, signal)
    await expect(listing).rejects.toMatchObject({ code: 'execHostOption/unavailable', details: { host: handle } })
    await expect(listing).rejects.not.toThrow('private')
  })
})
