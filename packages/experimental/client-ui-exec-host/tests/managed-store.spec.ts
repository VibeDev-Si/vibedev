/** Managed SSH records use temporary homes, the real execution registry and a transport that cannot spawn. */
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import ExecHostRegistry from '@deepseek-ai/dsh-exec-host'
import * as SshExecHost from '@deepseek-ai/dsh-exec-host-ssh'
import * as SshDiscovery from '@deepseek-ai/dsh-exec-host-ssh-config'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ManagedSshFiles } from '../src/managed-files.ts'
import { MANAGED_SSH_PREFIX } from '../src/managed-handle.ts'
import { ManagedSshError, ManagedSshStore } from '../src/managed-store.ts'
import type { SshHostDraft } from '../src/types.ts'

const fixture = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), homedir: () => fixture.home,
}))

const agent: SshHostDraft = {
  name: '构建 Build server', hostname: 'build.example.test', port: 2222, user: 'build-user',
  auth: 'agent', identityFile: '', directory: '/srv/project data',
}
const contexts: Context[] = []
let root: string
let manifest: string
let key: SshHostDraft
const execution = vi.fn(() => { throw new Error('No SSH process may run in a store test') })

beforeEach(async () => {
  fixture.home = await realpath(await mkdtemp(join(tmpdir(), 'vd-managed-ssh-')))
  vi.stubEnv('DSH_HOME', fixture.home)
  root = join(fixture.home, 'state', 'managed hosts')
  manifest = join(root, 'hosts.json')
  key = { ...agent, auth: 'key', identityFile: join(fixture.home, 'identity 示例') }
  await writeFile(key.identityFile, 'metadata-only-fixture', { mode: 0o600 })
})

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  expect(execution).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(fixture.home, { recursive: true, force: true })
})

async function host(path = root) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(ExecHostRegistry)
  ctx.provide('subprocess', { resolveExecutable: execution, spawn: execution })
  const aliases: string[] = []
  const mount = vi.fn(async (config: SshExecHost.Config) => {
    const child = ctx.plugin(SshExecHost, config)
    await child
    return { dispose: async () => { await child.dispose() } }
  })
  ctx.provide('sshHostProviders', {
    aliases: () => aliases,
    create: (config: Partial<SshExecHost.Config>) => SshExecHost.Config(config),
    mount,
  })
  const busy = vi.fn((_handle: string): boolean | Promise<boolean> => false)
  const store = new ManagedSshStore(ctx, path, busy)
  const registry = ctx.execHosts
  return { ctx, registry, busy, store, mount, aliases }
}

function expectFailure(operation: Promise<unknown>, issue: string) {
  return expect(operation).rejects.toMatchObject({ name: 'ManagedSshError', issue })
}

const generated = async (): Promise<string[]> => (await readdir(root)).filter(file => file.endsWith('.conf'))

describe('managed providers and isolated draft probes', () => {
  it('uses the discovery service for a real registration and keeps its preview registry isolated', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(ExecHostRegistry)
    ctx.provide('subprocess', { resolveExecutable: execution, spawn: execution })
    const file = join(fixture.home, 'external-config')
    const aliasConfig = 'Host discovered\n  HostName build.example.test\n'
    await writeFile(file, aliasConfig)
    await ctx.plugin(SshDiscovery, { file, hosts: [], debounceMs: 100, ssh: { knownHostsFile: join(fixture.home, 'external-trust') } })
    const store = new ManagedSshStore(ctx, root, () => false)
    await store.start()
    const saved = await store.save(agent, null, '')
    const alias = { handle: 'ssh-discovered', displayName: 'discovered' }
    expect(await store.list()).toEqual([saved, { ...alias, source: 'openssh', draft: null, revision: '' }])
    const probe = await store.prepare(key)
    const preview = await ctx.sshHostProviders.preview(probe.config, probe.verify)
    try {
      expect(preview.registry.list()).toEqual([{ handle: probe.config.handle, displayName: key.name }])
      expect(ctx.execHosts.list()).toEqual([alias, { handle: saved.handle, displayName: saved.displayName }])
      await probe.verify()
      await unlink(key.identityFile)
      await expectFailure(probe.verify(), 'key')
    } finally {
      await preview.dispose()
      await probe.dispose()
    }
    await store.dispose()
    expect(ctx.execHosts.list()).toEqual([alias])
    expect(await readFile(file, 'utf8')).toBe(aliasConfig)
  })

  it('restores stable handles across restart and never reads or rewrites the user configuration', async () => {
    const { ctx, registry, store, busy, mount } = await host()
    const userDirectory = join(fixture.home, '.ssh')
    await mkdir(userDirectory)
    const userConfig = join(userDirectory, 'config')
    await writeFile(userConfig, 'Host external\n  HostName local.invalid\n')
    await expect(lstat(root)).rejects.toMatchObject({ code: 'ENOENT' })
    await store.start()
    expect(await store.list()).toEqual([])
    const saved = await store.save(agent, null, '')
    expect(saved).toMatchObject({ displayName: agent.name, source: 'managed', draft: agent })
    expect(saved.handle).toMatch(/^vd-ssh-[a-f0-9]{32}$/)
    expect(saved.revision).toHaveLength(36)
    expect(registry.list()).toEqual([{ handle: saved.handle, displayName: agent.name }])
    const config = await store.config(saved.handle, saved.revision)
    expect(config).toMatchObject({ host: saved.handle, handle: saved.handle, hostKeys: [], ssh: ['ssh'], scp: [] })
    expect(normalize(config.knownHostsFile!)).toBe(join(root, 'known_hosts'))
    const text = await readFile(config.configFile!, 'utf8')
    expect(text.split('\n')).toEqual(expect.arrayContaining([
      `Host ${saved.handle}`, '  HostName build.example.test', '  Port 2222', '  User build-user',
      '  BatchMode yes', '  StrictHostKeyChecking yes', '  PasswordAuthentication no', '  KbdInteractiveAuthentication no',
      '  PreferredAuthentications publickey', '  IdentityFile none', '  IdentitiesOnly no', '  ClearAllForwardings yes',
      '  ForwardAgent no', '  AddKeysToAgent no', '  ForwardX11 no', '  PermitLocalCommand no', '  ProxyCommand none',
      '  UpdateHostKeys no', '  ControlPath none', '  ControlMaster no',
    ]))
    expect(text).not.toMatch(/UserKnownHostsFile|GlobalKnownHostsFile|Include|Match |IdentityAgent|构建|project data/)
    if (process.platform !== 'win32') {
      expect((await lstat(root)).mode & 0o777).toBe(0o700)
      for (const path of [manifest, config.configFile!]) expect((await lstat(path)).mode & 0o777).toBe(0o600)
    }
    await store.start()
    expect(mount).toHaveBeenCalledTimes(1)
    await store.dispose()
    await store.dispose()
    await expectFailure(store.list(), 'cancelled')
    expect(registry.list()).toEqual([])
    expect(await generated()).toEqual([])
    const restored = new ManagedSshStore(ctx, root, busy)
    await restored.start()
    expect(await restored.list()).toEqual([saved])
    expect((await restored.config(saved.handle)).configFile).not.toBe(config.configFile)
    expect(await readFile(userConfig, 'utf8')).toBe('Host external\n  HostName local.invalid\n')
    await ctx.fiber.dispose()
    expect(registry.list()).toEqual([])
    expect(await generated()).toEqual([])
  })

  it('keeps isolated draft files unregistered and preserves explicitly recorded trust and identity metadata on removal', async () => {
    const { store, registry } = await host()
    const initial = await lstat(key.identityFile)
    const probe = await store.prepare({ ...key, identityFile: '~/identity 示例' })
    expect(registry.list()).toEqual([])
    expect(await store.list()).toEqual([])
    const text = await readFile(probe.config.configFile!, 'utf8')
    expect(text).toContain(`IdentityFile "${key.identityFile.replaceAll('\\', '/')}"`)
    expect(text).toContain('IdentitiesOnly yes\n  IdentityAgent none')
    expect(text).not.toContain('metadata-only-fixture')
    await writeFile(probe.config.knownHostsFile!, 'fixture trust\n', { mode: 0o600 })
    await Promise.all([probe.dispose(), probe.dispose()])
    expect(await generated()).toEqual([])
    const saved = await store.save(key, null, '')
    const config = await store.config(saved.handle)
    expect(config.knownHostsFile).toBe(probe.config.knownHostsFile)
    expect(await readFile(manifest, 'utf8')).not.toContain('metadata-only-fixture')
    await store.remove(saved.handle, saved.revision)
    expect(registry.list()).toEqual([])
    expect(await generated()).toEqual([])
    expect(await readFile(config.knownHostsFile!, 'utf8')).toBe('fixture trust\n')
    expect(await lstat(key.identityFile)).toMatchObject({ ino: initial.ino, size: initial.size, mtimeMs: initial.mtimeMs })
    await store.prepare(agent)
    await store.dispose()
    expect(await generated()).toEqual([])
  })

  it('admits only actual discovery aliases as read-only, not arbitrary provider handles or guessed prefixes', async () => {
    const { aliases, store, registry, ctx } = await host()
    const spoof = MANAGED_SSH_PREFIX + 'unrelated'
    aliases.push(spoof)
    for (const name of [spoof, 'ssh-not-from-discovery']) {
      const info = { handle: registry.handle(name), displayName: 'Other provider' }
      ctx.effect(() => registry.register(info, { open: execution }))
    }
    const readonly = { handle: spoof, displayName: 'Other provider', source: 'openssh', draft: null, revision: '' }
    expect(await store.list()).toEqual([readonly])
    await expectFailure(store.save(agent, spoof, ''), 'denied')
    await expectFailure(store.remove(spoof, ''), 'denied')
    await expectFailure(store.config(spoof), 'denied')
    await expectFailure(store.remove('missing', 'stale'), 'missing')
    await store.dispose()
    expect(registry.list().map(entry => entry.handle)).toEqual([spoof, 'ssh-not-from-discovery'])
  })

  it('never takes over a persisted handle registered by a different provider', async () => {
    const { ctx, registry, store } = await host()
    const saved = await store.save(agent, null, '')
    await store.dispose()
    const external = { handle: registry.handle(saved.handle), displayName: saved.displayName }
    const unregister = ctx.effect(() => registry.register(external, { open: execution }))
    const restored = new ManagedSshStore(ctx, root, () => false)
    await expectFailure(restored.start(), 'conflict')
    expect(registry.list()).toEqual([external])
    await unregister()
    expect(await restored.list()).toEqual([saved])
  })

  it('does not publish an inactive provider as a usable host', async () => {
    const { store, mount } = await host()
    const dispose = vi.fn(() => Promise.resolve())
    mount.mockResolvedValueOnce({ dispose })
    await expectFailure(store.save(agent, null, ''), 'storage')
    expect(dispose).toHaveBeenCalledOnce()
    expect(await store.list()).toEqual([])
    expect(await generated()).toEqual([])
  })

  it('rotates the handle for each connection change, including a return to an old destination or re-creation', async () => {
    const { store, registry, mount } = await host()
    let saved = await store.save(agent, null, '')
    const original = saved
    saved = await store.save({ ...agent, directory: 'C:\\data' }, saved.handle, saved.revision)
    expect(saved.handle).toBe(original.handle)
    expect(saved.revision).not.toBe(original.revision)
    expect(mount).toHaveBeenCalledTimes(1)
    saved = await store.save({ ...agent, name: 'Renamed' }, saved.handle, saved.revision)
    expect(registry.list()).toEqual([{ handle: original.handle, displayName: 'Renamed' }])
    const seen = new Set([saved.handle])
    for (const draft of [
      { ...agent, hostname: '2001:db8::12' }, agent, { ...agent, port: 22 }, { ...agent, port: 22, user: 'other' }, key,
    ]) {
      saved = await store.save(draft, saved.handle, saved.revision)
      expect(seen.has(saved.handle)).toBe(false)
      seen.add(saved.handle)
      expect(registry.list()).toEqual([{ handle: saved.handle, displayName: draft.name }])
    }
    await store.remove(saved.handle, saved.revision)
    expect(seen.has((await store.save(key, null, '')).handle)).toBe(false)
    expect(await generated()).toHaveLength(1)
  })

  it('refuses changes that would disconnect running work, including work that starts during publication', async () => {
    const { store, registry, busy } = await host()
    const saved = await store.save(agent, null, '')
    busy.mockReturnValue(true)
    await expectFailure(store.remove(saved.handle, saved.revision), 'conflict')
    await expectFailure(store.save(key, saved.handle, saved.revision), 'conflict')
    await expectFailure(store.save({ ...agent, name: 'new' }, saved.handle, saved.revision), 'conflict')
    busy.mockReturnValueOnce(false)
    await expectFailure(store.remove(saved.handle, saved.revision), 'conflict')
    expect(await store.list()).toEqual([saved])
    expect(registry.list()).toEqual([{ handle: saved.handle, displayName: agent.name }])
    await store.save({ ...agent, directory: '' }, saved.handle, saved.revision)
  })
})

describe('managed validation and storage safety', () => {
  it('rejects untrusted connection fields, shell syntax, control characters, traversal and additional options before writing', async () => {
    const { store } = await host()
    const invalid: SshHostDraft[] = [
      ...['', ' ', ' padded', 'x\u2028y', 'x\u202ey', 'n'.repeat(81)].map(name => ({ ...agent, name })),
      ...['bad\nProxyCommand id', 'node\r', ' %h', 'one two', 'a@h', 'a:22', '-opt', 'a.-b', 'a_.c', '#x', 'a.',
        '192.168.1.999', '127.1', '0x7f000001', 'fe80::1%eth0', '[::1]', 'h*', 'h?', 'h%', 'a;b', '$(x)', '`x`',
        'a'.repeat(64) + '.org'].map(hostname => ({ ...agent, hostname })),
      ...['', '-root', 'a b', 'x\nHost *', 'a@h', 'root%x', 'u'.repeat(65)].map(user => ({ ...agent, user })),
      ...[0, -1, 65536, 2.5, Number.NaN].map(port => ({ ...agent, port })),
      ...['./relative', '~/project', '../a', '/a/../b', '//server/share', '\\\\server\\share', '/a\0b'].map(directory => ({ ...agent, directory })),
      ...['', 'relative', '~/../file', '//server/share', '\\\\server\\share', '\\\\?\\C:\\device', 'C:relative',
        ...['..', 'a?b', 'a*b', 'a[b]', 'a%b', '${USER}', 'a"b', "a'b", 'a#b', 'a;b', 'a|b', 'a&b', 'a:b', '`cmd`',
          'a\r\nProxyCommand x', 'a\0b'].map(bad => `${fixture.home}/${bad}/file`)].map(identityFile => ({ ...key, identityFile })),
      { ...agent, identityFile: key.identityFile }, Object.assign({}, agent, { ProxyCommand: 'cmd' }),
    ]
    if (process.platform === 'win32') invalid.push({ ...key, identityFile: 'C:\\data\\NUL.txt' })
    for (const draft of invalid) await expectFailure(store.save(draft, null, ''), 'invalid')
    await expectFailure(store.prepare({ ...agent, hostname: 'a\nInclude other' }), 'invalid')
    await expect(lstat(root)).rejects.toMatchObject({ code: 'ENOENT' })
    await store.prepare({ ...agent, hostname: '127.0.0.1', directory: 'D:/project', port: 65535 })
  })

  it('never opens a missing, linked, non-regular or internal key and keeps broken saved rows editable', async () => {
    const { store, registry } = await host()
    const saved = await store.save(key, null, '')
    const moved = join(fixture.home, 'moved')
    await rename(key.identityFile, moved)
    expect(await store.list()).toEqual([saved])
    expect(registry.list()).toEqual([])
    await expectFailure(store.config(saved.handle), 'key')
    await expectFailure(store.prepare(key), 'key')
    await expectFailure(store.save({ ...key, identityFile: fixture.home }, null, ''), 'key')
    await expectFailure(store.save({ ...key, identityFile: manifest }, null, ''), 'key')
    await link(moved, key.identityFile)
    await expectFailure(store.save(key, null, ''), 'key')
    await unlink(key.identityFile)
    if (process.platform !== 'win32') {
      await symlink(moved, key.identityFile)
      await expectFailure(store.prepare(key), 'key')
      await unlink(key.identityFile)
      await chmod(moved, 0o644)
      await expectFailure(store.prepare({ ...key, identityFile: moved }), 'key')
      await chmod(moved, 0o600)
    }
    await rename(moved, key.identityFile)
    await store.start()
    expect(registry.list()).toHaveLength(1)
    await store.remove(saved.handle, saved.revision)
  })

  it('refuses a linked parent and does not create directories or files through a junction', async () => {
    const actual = join(fixture.home, 'real')
    const alias = join(fixture.home, 'alias')
    await mkdir(actual, { mode: 0o700 })
    await symlink(actual, alias, 'junction')
    const { store } = await host(join(alias, 'state'))
    await expectFailure(store.start(), 'storage')
    expect(await readdir(actual)).toEqual([])
    await unlink(alias)
  })

  it.each(['hosts.json', 'hosts.json.lock', 'known_hosts'])('refuses non-private %s without touching its referent', async (name) => {
    const { store } = await host()
    await store.start()
    const target = join(root, name)
    if (process.platform === 'win32') await link(key.identityFile, target)
    else await symlink(key.identityFile, target)
    await expectFailure(store.start(), 'storage')
    expect((await lstat(key.identityFile)).size).toBe('metadata-only-fixture'.length)
    expect((await lstat(target)).isSymbolicLink()).toBe(process.platform !== 'win32')
  })

  it('rejects malformed and oversized manifests without overwriting them or retaining untrusted registrations', async () => {
    const { store, registry } = await host()
    await store.save(agent, null, '')
    const document = JSON.parse(await readFile(manifest, 'utf8')) as { records: object[] }
    for (const text of [
      '{', '{"version":2,"records":[]}', JSON.stringify({ ...document, extra: 'unsupported' }),
      JSON.stringify({ ...document, records: [...document.records, ...document.records] }),
      JSON.stringify({ ...document, records: [{ ...document.records[0], draft: { ...agent, user: 'root\nInclude /' } }] }),
      'x'.repeat(1024 * 1024 + 1),
    ]) {
      await writeFile(manifest, text)
      await expectFailure(store.save(agent, null, ''), 'storage')
      expect(registry.list()).toEqual([])
      expect(await readFile(manifest, 'utf8')).toBe(text)
    }
    await writeFile(manifest, JSON.stringify(document))
    expect(await store.list()).toHaveLength(1)
    if (process.platform !== 'win32') {
      await chmod(manifest, 0o644)
      await expectFailure(store.start(), 'storage')
      await chmod(manifest, 0o600)
      await chmod(root, 0o755)
      await expectFailure(store.start(), 'storage')
    }
  })

  it('never reuses an edited generated config or removes the replacement on cleanup', async () => {
    const { store, registry } = await host()
    const saved = await store.save(agent, null, '')
    const path = (await store.config(saved.handle)).configFile!
    await unlink(path)
    await writeFile(path, 'unrelated file\n', { mode: 0o600 })
    await expectFailure(store.config(saved.handle), 'storage')
    expect(registry.list()).toEqual([])
    expect((await store.config(saved.handle)).configFile).not.toBe(path)
    expect(await readFile(path, 'utf8')).toBe('unrelated file\n')
  })
})

describe('managed serialization, cancellation and recovery', () => {
  it('keeps the active provider on lock contention and translates an interrupted lock wait to cancellation', async () => {
    const { store, registry } = await host()
    const saved = await store.save(agent, null, '')
    const wait = vi.spyOn(ManagedSshFiles.prototype, 'locked')
    wait.mockRejectedValueOnce(new HarnessError('writer still active', 'FILE_LOCK_TIMEOUT'))
    await expectFailure(store.remove(saved.handle, saved.revision), 'conflict')
    const stop = new AbortController()
    wait.mockImplementationOnce(() => {
      stop.abort()
      return Promise.reject(Object.assign(new Error('lock wait cancelled'), { name: 'AbortError' }))
    })
    await expectFailure(store.remove(saved.handle, saved.revision, stop.signal), 'cancelled')
    expect(registry.list()).toEqual([{ handle: saved.handle, displayName: saved.displayName }])
  })

  it('recovers a detached registration without accepting stale ownership', async () => {
    const { store, mount } = await host()
    const saved = await store.save(agent, null, '')
    const activation = mount.mock.results[0]
    if (activation?.type !== 'return') throw new Error('The provider did not activate')
    const provider = await activation.value
    await provider.dispose()
    await expectFailure(store.config(saved.handle), 'storage')
    expect(await store.list()).toEqual([saved])
  })

  it('refuses the edit when its selected identity vanishes between validation and registration', async () => {
    const { store, busy } = await host()
    const saved = await store.save(agent, null, '')
    busy.mockReturnValueOnce(false).mockImplementationOnce(async () => {
      await rename(key.identityFile, join(fixture.home, 'moved'))
      return false
    })
    await expectFailure(store.save(key, saved.handle, saved.revision), 'key')
    expect(await store.list()).toEqual([saved])
  })

  it('surfaces a disappearing private root during teardown without leaving a live registration', async () => {
    const { store, registry } = await host()
    await store.save(agent, null, '')
    await rename(root, join(fixture.home, 'relocated-root'))
    await expectFailure(store.dispose(), 'storage')
    expect(registry.list()).toEqual([])
  })

  it('serializes edits, checks revisions under the shared lock and never resurrects another writer’s deletion', async () => {
    const { store } = await host()
    const other = (await host()).store
    const [a, b] = await Promise.all([store.save(agent, null, ''), other.save(key, null, '')])
    expect(await other.list()).toEqual(expect.arrayContaining([a, b]))
    const edits = await Promise.allSettled([
      store.save({ ...agent, name: 'First' }, a.handle, a.revision),
      other.save({ ...agent, name: 'Second' }, a.handle, a.revision),
    ])
    expect(edits.filter(edit => edit.status === 'fulfilled')).toHaveLength(1)
    expect(edits.find(edit => edit.status === 'rejected')).toMatchObject({ reason: { issue: 'conflict' } })
    await expectFailure(store.config(a.handle, a.revision), 'conflict')
    await expectFailure(store.remove(a.handle, a.revision), 'conflict')
    await expectFailure(store.save(agent, null, b.revision), 'conflict')
    await Promise.all([other.remove(b.handle, b.revision), store.save(agent, null, '')])
    const rows = await store.list()
    expect(rows).toHaveLength(2)
    expect(rows.some(entry => entry.handle === b.handle)).toBe(false)
    expect(await other.list()).toEqual(rows)
  })

  it('rolls the manifest and the registry back on activation failure and keeps the old provider on write failure', async () => {
    const { store, registry, mount } = await host()
    const saved = await store.save(agent, null, '')
    const before = await readFile(manifest, 'utf8')
    vi.spyOn(ManagedSshFiles.prototype, 'write').mockRejectedValueOnce(new Error('simulated disk failure'))
    await expectFailure(store.remove(saved.handle, saved.revision), 'storage')
    expect(mount).toHaveBeenCalledTimes(1)
    mount.mockRejectedValueOnce(new Error('simulated plugin failure'))
    await expectFailure(store.save(key, saved.handle, saved.revision), 'storage')
    expect(await readFile(manifest, 'utf8')).toBe(before)
    expect(await store.list()).toEqual([saved])
    expect(registry.list()).toEqual([{ handle: saved.handle, displayName: saved.displayName }])
    expect(await generated()).toHaveLength(1)
    await store.remove(saved.handle, saved.revision)
  })

  it('drops ambiguous providers on failed recovery and reopens from the last complete document only', async () => {
    const { store, mount, registry } = await host()
    const saved = await store.save(agent, null, '')
    mount.mockImplementationOnce(async () => {
      vi.spyOn(ManagedSshFiles.prototype, 'write').mockRejectedValueOnce(new Error('rollback blocked'))
      throw new Error('mount blocked')
    })
    await expectFailure(store.save(key, saved.handle, saved.revision), 'storage')
    expect(registry.list()).toEqual([])
    expect(await generated()).toEqual([])
    expect(await store.list()).toMatchObject([{ draft: key }])
    expect(registry.list()[0]?.handle).not.toBe(saved.handle)
  })

  it('cancels a queued mutation and waits for an admitted change to settle on disposal', async () => {
    const { store, busy } = await host()
    const saved = await store.save(agent, null, '')
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<boolean>()
    busy.mockImplementationOnce(() => {
      entered.resolve(undefined)
      return proceed.promise
    })
    const removing = store.remove(saved.handle, saved.revision)
    await entered.promise
    const cancel = new AbortController()
    const queued = store.save(key, null, '', cancel.signal)
    cancel.abort()
    const disposing = store.dispose()
    proceed.resolve(false)
    await Promise.all([expectFailure(removing, 'cancelled'), expectFailure(queued, 'cancelled'), disposing])
    expect(await generated()).toEqual([])
    await expect(store.start()).rejects.toBeInstanceOf(ManagedSshError)
    expect(await (await host()).store.list()).toEqual([saved])
  })
})
