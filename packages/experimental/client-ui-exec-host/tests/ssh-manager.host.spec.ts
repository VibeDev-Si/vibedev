/** Desktop-only SSH management through invocation-bound Cordis services and disposable in-process execution hosts. */
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { HarnessError } from '@deepseek-ai/dsh-error'
import ExecHostRegistry, { type ExecHostConfirmation } from '@deepseek-ai/dsh-exec-host'
import { SshHostKeyUntrustedError } from '@deepseek-ai/dsh-exec-host-ssh'
import * as SshDiscovery from '@deepseek-ai/dsh-exec-host-ssh-config'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolExecHost from '@deepseek-ai/dsh-tool-exec-host'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { PeerScope, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import ExecHostOptionService, { type SshHostDraft, type SshHostIssue } from '../src/index.ts'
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
    execHostOption: invoke('execHostOption', 'state').execHostOption,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

/** Keep provider registration, discovery, the Desktop credential check and Session selection real. No process may start. */
async function boot(options: { home?: 'relative' | 'absent'; corrupt?: boolean; sessions?: boolean } = {}) {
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
  vi.spyOn(ExecHostRegistry.prototype, 'define').mockImplementation(offline.define)
  const capabilities = vi.spyOn(ExecHostRegistry.prototype, 'capabilities').mockImplementation(offline.capabilities.bind(offline))
  await ctx.plugin(Connection)
  await ctx.plugin(MemorySessionDataService)
  if (options.sessions !== false) await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(LocalFileSystem, { cwd: home })
  await ctx.plugin(WorkingDirectory, { defaultDirectory: home })
  await ctx.plugin(ExecHostRegistry)
  ctx.provide('subprocess', { resolveExecutable: forbidden, spawn: forbidden })
  const discovery = ctx.plugin(SshDiscovery, { file, hosts: [], debounceMs: 100, ssh: { knownHostsFile: join(home, 'external-trust') } })
  await discovery
  await ctx.plugin(ToolExecHost, ToolExecHost.Config({}))
  const option = ctx.plugin(ExecHostOptionService)
  await option
  const create = options.sessions === false ? createUnpublishedSession : createLiveSession
  const session = await create(ctx, { id: SessionId('ssh-manager-session'), meta: { cwd: home } })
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
    ctx, desktop, discovery, option, session, local, remote, peer, signal,
    draft, folder, home, file, manifest, profiles, capabilities, offline,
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

  it('exposes the managed folder only to Desktop and keeps remote changes out of the live Session', async () => {
    const { ctx, local, remote, session, draft, folder, signal, capabilities } = await boot()
    const { handle, displayName, revision } = await local.sshManager.save(draft, null, '', signal)
    const managed = { handle, displayName, directory: folder }
    const picker = local.execHostOption
    const outsider = remote.execHostOption
    expect(await picker.state(session, signal)).toEqual({ hosts: [alias, managed], selection: null })
    for (const other of [ctx.execHostOption, outsider]) {
      expect(await other.state(session, signal)).toEqual({ hosts: [alias], selection: null })
      await hidden(other.listDirectories(handle, folder, signal), handle)
      await hidden(other.setSelection(session, handle, folder, signal), handle)
    }
    expect(capabilities).not.toHaveBeenCalled()
    expect(ctx.toolExecHosts.selectionOf(session)).toBeUndefined()
    expect(await picker.listDirectories(handle, folder, signal)).toMatchObject({ path: folder, directories: [] })
    const selection = { host: handle, cwd: folder }
    expect(await picker.setSelection(session, handle, folder, signal)).toEqual(selection)
    expect(await picker.state(session, signal)).toEqual({ hosts: [alias, managed], selection })
    const events = session.snapshotEvents()
    expect(await outsider.state(session, signal)).toEqual({ hosts: [alias], selection: null, restricted: true })
    await hidden(outsider.clearSelection(session, signal), '')
    await hidden(outsider.setSelection(session, alias.handle, folder, signal), '')
    expect(session.snapshotEvents()).toEqual(events)
    expect(ctx.toolExecHosts.selectionOf(session)).toEqual(selection)
    await rejected(local.sshManager.removeHost(handle, revision, signal), 'conflict')
    await rejected(local.sshManager.save({ ...draft, port: 22 }, handle, revision, signal), 'conflict')
    await picker.clearSelection(session, signal)
    await local.sshManager.removeHost(handle, revision, signal)
    await outsider.setSelection(session, alias.handle, folder, signal)
    expect(await outsider.state(session, signal)).toEqual({ hosts: [alias], selection: { host: alias.handle, cwd: folder } })
    await outsider.clearSelection(session, signal)
    expect(ctx.toolExecHosts.selectionOf(session)).toBeUndefined()
  })

  it('does not let an earlier alias check overwrite the next Desktop selection', async () => {
    const { ctx, local, remote, signal, session, draft, folder } = await boot()
    const saved = await local.sshManager.save(draft, null, '', signal)
    const late = remote.execHostOption.setSelection(session, alias.handle, folder, signal)
    const refused = expect(late).rejects.toMatchObject({ code: 'execHostOption/refused' })
    const changed = local.execHostOption.setSelection(session, saved.handle, folder, signal)
    await Promise.all([refused, changed])
    expect(ctx.toolExecHosts.selectionOf(session)).toEqual({ host: saved.handle, cwd: folder })
    expect(session.snapshotEvents().filter(event => event.type === 'workspace-root/change')).toHaveLength(1)
  })

  it('refuses changed directories, cancelled selections and disconnected peers before recording a host', async () => {
    const { ctx, local, peer, signal, session, draft, folder } = await boot()
    const saved = await local.sshManager.save(draft, null, '', signal)
    const picker = local.execHostOption
    const stop = new AbortController()
    const selection = picker.setSelection(session, saved.handle, folder, stop.signal)
    stop.abort(new Error('cancelled by picker'))
    await expect(selection).rejects.toBe(stop.signal.reason)
    await expect(picker.setSelection(session, saved.handle, `${folder}/.`, signal)).rejects.toMatchObject({ code: 'execHostOption/refused' })
    const pending = picker.setSelection(session, saved.handle, folder, signal)
    const refused = expect(pending).rejects.toBeDefined()
    await peer.dispose()
    await refused
    expect(ctx.toolExecHosts.selectionOf(session)).toBeUndefined()
    expect(session.snapshotEvents().filter(event => event.type === 'workspace-root/change')).toEqual([])
  })

  it.each(['absent', 'relative'] as const)('does not use an ambient fallback when the Desktop home is %s', async (home) => {
    const { local, session, draft, signal } = await boot({ home })
    await rejected(local.sshManager.list(signal), 'storage')
    await rejected(local.sshManager.save(draft, null, '', signal), 'storage')
    expect(await local.execHostOption.state(session, signal)).toEqual({ hosts: [alias], selection: null })
  })

  it.each(['list', 'state'])('does not disclose a managed profile if its Peer closes during %s', async (operation) => {
    const { local, session, draft, signal, peer } = await boot()
    const saved = await local.sshManager.save(draft, null, '', signal)
    await local.execHostOption.setSelection(session, saved.handle, draft.directory, signal)
    const snapshot = await local.sshManager.list(signal)
    vi.spyOn(ManagedSshStore.prototype, 'list').mockImplementationOnce(async () => {
      await peer.dispose()
      return snapshot
    })
    if (operation === 'state') {
      expect(await local.execHostOption.state(session, signal)).toEqual({ hosts: [alias], selection: null, restricted: true })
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
    const { local, session, signal, manifest } = await boot({ corrupt: true })
    await rejected(local.sshManager.list(signal), 'storage')
    expect(await local.execHostOption.state(session, signal)).toEqual({ hosts: [alias], selection: null })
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
  it('allows removing an unused profile on a Host without a Session store', async () => {
    const { ctx, local, draft, signal } = await boot({ sessions: false })
    expect(ctx.get('sessions')).toBeUndefined()
    const saved = await local.sshManager.save(draft, null, '', signal)
    await local.sshManager.removeHost(saved.handle, saved.revision, signal)
    expect(await local.sshManager.list(signal)).toEqual([external])
  })

  it('publishes only committed revisions, checks saved targets and never modifies the external file', async () => {
    const { ctx, local, draft, folder, home, file, signal, capabilities, session } = await boot()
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
    expect(await local.execHostOption.state(session, signal)).toEqual({
      hosts: [alias, { handle: updated.handle, displayName: updated.displayName }], selection: null,
    })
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

describe('picker error hints', () => {
  it('prefers the specific SSH or wire reason behind wrappers without returning provider diagnostics', async () => {
    const { local, signal, capabilities } = await boot()
    for (const [code, reason] of [
      ['EXEC_HOST_WIRE_INCOMPATIBLE', 'wireIncompatible'], ['EXEC_HOST_SSH_NETWORK_TIMEOUT', 'sshTimeout'],
      ['EXEC_HOST_SSH_CONNECTION_FAILED', 'sshNetwork'], ['EXEC_HOST_SSH_CONNECTION_REFUSED', 'sshNetwork'],
      ['EXEC_HOST_SSH_HOST_KEY_CHANGED', 'sshHostKeyChanged'], ['EXEC_HOST_SSH_AUTH_FAILED', 'sshAuthFailed'],
      ['EXEC_HOST_SSH_DAEMON_START_FAILED', 'bootstrapFailed'], ['EXEC_HOST_SSH_NODE_NOT_FOUND', 'nodeNotFound'],
      ['EXEC_HOST_SSH_DEPENDENCY_MISSING', 'sshDependencyMissing'], ['EXEC_HOST_SSH_HOST_KEY_UNTRUSTED', 'sshHostKeyUntrusted'],
    ] as const) {
      const cause = new HarnessError('private key location', code)
      const failure = new HarnessError('private transcript', 'EXEC_HOST_UNREACHABLE', { cause })
      capabilities.mockRejectedValueOnce(new Error('private filesystem wrapper', { cause: failure }))
      const listing = local.execHostOption.listDirectories(alias.handle, undefined, signal)
      await expect(listing).rejects.toMatchObject({ code: 'execHostOption/unavailable', details: { host: alias.handle, reason } })
      await expect(listing).rejects.not.toThrow('private')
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
