// @vitest-environment jsdom
/** The browser half: the New Session option's slot entry, its Session state, and the Remote that carries it. */
import { Context } from '@deepseek-ai/cordis'
import { render, screen, cleanup } from '@testing-library/react'
import type { ComponentType } from 'react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { ExecHostFace, ExecHostSnapshot } from '../src/client/controller.ts'
import { ExecHostController } from '../src/client/controller.ts'
import { inject, mountExecHost } from '../src/client/mount.ts'
import { ExecHostOption } from '../src/client/ExecHostOption.tsx'
import { ExecHostRow } from '../src/client/ExecHostRow.tsx'
import type { ExecHostOptionState, SshHostDraft, SshHostRow } from '../src/types.ts'
import type { ManagerActions, SshManagerProps } from '../src/client/manager/Manager.tsx'

const contribution: TypertRemoteContribution = { package: '@deepseek-ai/dsh-client-ui-exec-host', descriptors: [] }
const STATE: ExecHostOptionState = {
  hosts: [{ handle: 'build', displayName: 'Build host' }], selection: null,
}
const SESSION = 'session-one' as SessionId
const OTHER = 'session-two' as SessionId

/** Narrow one entry's untyped inject result to the option's face. */
function isOptionFace(value: Record<string, unknown>): value is Record<string, unknown> & ExecHostFace {
  return typeof value.ensure === 'function' && typeof value.listDirectories === 'function'
    && typeof value.select === 'function' && typeof value.clear === 'function'
    && typeof value.hooks === 'object' && value.hooks !== null && 'execHost' in value.hooks
}

/**
 * Read the face the option's slot entry injects for one Session.
 * @param slots - registry holding the option's entry.
 * @param sessionId - Session the row shows.
 * @returns the entry's face, narrowed from its untyped inject result.
 */
function faceOf(slots: SlotRegistry, sessionId: SessionId): ExecHostFace {
  const [entry] = slots.entries('conversation.hero.options')
  const injected = entry?.inject?.(sessionId as never)
  if (injected === undefined || !isOptionFace(injected)) throw new Error('the option entry injected no face')
  return injected
}

/** The Remote double, accepting the generated `execHostOption` contribution as the Client Remote service would. */
class MountingRemote extends TestRemote {
  readonly mounted = vi.fn()
  readonly unmounted = vi.fn(async () => {})

  override $mount(value?: TypertRemoteContribution): Promise<() => Promise<void>> {
    this.mounted(value)
    return Promise.resolve(this.unmounted)
  }
}

/** The generated namespace face, scripted to commit what it is asked for. */
function namespace() {
  return {
    state: vi.fn(async (_sessionId: SessionId) => ({ ok: true as const, value: STATE })),
    setSelection: vi.fn(async (_sessionId: SessionId, handle: string, cwd: string) => (
      { ok: true as const, value: { host: handle, cwd } }
    )),
    clearSelection: vi.fn(async (_sessionId: SessionId) => ({ ok: true as const, value: undefined })),
    listDirectories: vi.fn(async (_handle: string, path: string | undefined) => ({
      ok: true as const, value: { path: path ?? '/home/build', root: '/', home: '/home/build', crumbs: [], directories: [], truncated: false },
    })),
  }
}

/** The browser services the plugin needs, with the option's slot declared and no plugin mounted yet. */
async function base(face = namespace()) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SlotRegistry)
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  const remote = new MountingRemote(ctx, { execHostOption: face })
  const slots = ctx.get('slots') as SlotRegistry
  slots.register({
    name: 'root',
    children: {
      'conversation.hero.options': { kind: 'list', scope: 'session' },
      'settings.section': { kind: 'list', scope: 'root' },
      'settings.section.icon': { kind: 'list', scope: 'root', inline: true },
      'conversation.session.panel.environment.row': { kind: 'list', scope: 'session' },
    },
  } as never, () => null)
  return { ctx, locale, remote, slots, face }
}

async function bench(face = namespace()) {
  const services = await base(face)
  const fiber = services.ctx.plugin({ inject: [...inject], apply: (child: Context) => mountExecHost(child, contribution) })
  await fiber.await()
  return { ...services, fiber }
}

it('contributes the option, reads each Session\'s state once, and withdraws the option before the Remote', async () => {
  const { locale, remote, slots, fiber, face } = await bench()
  const [entry] = slots.entries('conversation.hero.options')
  expect(entry).toMatchObject({ locale: 'execHost', component: ExecHostOption })
  expect(entry?.options.id).toBe('remote-exec-host')
  const alone = faceOf(slots, SESSION)
  alone.ensure()
  alone.ensure()
  await vi.waitFor(() => { expect(alone.hooks.execHost.getSnapshot()).toEqual({ status: 'ready', state: STATE }) })
  expect(face.state).toHaveBeenCalledOnce()
  expect(face.state).toHaveBeenCalledWith(SESSION)

  // The same Session keeps one controller, so a second face publishes beside the first.
  const same = faceOf(slots, SESSION)
  expect(same.hooks.execHost).toBe(alone.hooks.execHost)
  const second = faceOf(slots, OTHER)
  expect(second.hooks.execHost).not.toBe(alone.hooks.execHost)
  second.ensure()
  await vi.waitFor(() => { expect(second.hooks.execHost.getSnapshot()).toEqual({ status: 'ready', state: STATE }) })
  expect(face.state).toHaveBeenCalledTimes(2)

  // The panel row shares the Session's controller with the option, so it reads the same state and never a second time.
  const [row] = slots.entries('conversation.session.panel.environment.row')
  expect(row).toMatchObject({ locale: 'execHost', component: ExecHostRow })
  expect(row?.options).toMatchObject({ id: 'exec-host.execution', order: 10 })
  const rowFace = row?.inject?.(SESSION as never) as Pick<ExecHostFace, 'hooks' | 'ensure'> | undefined
  expect(rowFace?.hooks.execHost).toBe(alone.hooks.execHost)
  rowFace?.ensure()
  expect(face.state).toHaveBeenCalledTimes(2)

  expect(remote.mounted).toHaveBeenCalledWith(contribution)
  expect(locale.bind('execHost')('localFailed')).toBe('Couldn’t return to the local machine. Try again.')
  await fiber.dispose()
  expect(slots.entries('conversation.hero.options')).toEqual([])
  expect(slots.entries('conversation.session.panel.environment.row')).toEqual([])
  expect(remote.unmounted).toHaveBeenCalledOnce()
})

const draft: SshHostDraft = {
  name: 'Test host', hostname: 'dev.example.test', user: 'dev', auth: 'agent', identityFile: '', port: 22, directory: '/workspace',
}
const saved: SshHostRow = { displayName: draft.name, handle: 'vd-ssh-example', draft, source: 'managed', revision: 'version1' }

async function desktop() {
  const services = await base()
  const { ctx, slots, remote, locale } = services
  const keyFile = vi.fn(async () => '/test/identity')
  vi.stubGlobal('dshDesktop', { protocolVersion: 1, pickSshIdentity: keyFile })
  onTestFinished(() => { cleanup(); vi.unstubAllGlobals() })
  const api = {
    save: vi.fn(async () => ({ ok: true, value: saved })),
    list: vi.fn<() => Promise<object>>(async () => ({ ok: true, value: [saved] })),
    removeHost: vi.fn(async () => ({ ok: true, value: undefined })),
    test: vi.fn(async () => ({ ok: true, value: { kind: 'failed', issue: 'timeout' } })),
  }
  remote.provideNamespaces({ sshManager: api })
  const openSection = vi.fn()
  ctx.provide('configForms', { openSection })
  const fiber = ctx.plugin({ inject: [...inject], apply: (child: Context) => mountExecHost(child, contribution) })
  await fiber.await()
  const entry = slots.entries('settings.section')[0]!
  const manager = entry.inject!().manager as ManagerActions
  const picker = faceOf(slots, SESSION)
  return { ...services, locale, api, keyFile, picker, fiber, openSection, entry, manager }
}

it('offers the Desktop actions, forwards only structured values and refreshes mounted Session options after writes', async () => {
  const { manager, entry, locale, slots, picker, api, face, openSection, fiber, keyFile } = await desktop()
  expect(entry.options.id).toBe('ssh-hosts')
  expect(typeof entry.options.label === 'function' && entry.options.label()).toBe('SSH hosts')
  expect(picker.management?.addLabel).toBe('Add SSH host')
  expect(picker.management?.manageLabel).toBe('Manage SSH hosts')
  picker.management?.open(false)
  picker.management?.open(true)
  expect(openSection.mock.calls).toEqual([['ssh-hosts', undefined], ['ssh-hosts', 'add']])
  const Section = entry.component as ComponentType<Omit<SshManagerProps, 'initialAdd'> & { initialAction: string }>
  const Icon = slots.entries('settings.section.icon')[0]!.component as ComponentType<{ size: number }>
  const view = render(<><Icon size={16} /><Section manager={manager} close={vi.fn()} initialAction="add" t={locale.bind('sshManager')} /></>)
  expect(await screen.findByRole('dialog', { name: 'Add SSH host' })).toBeTruthy()
  view.unmount()
  expect(await manager.keyFile()).toBe('/test/identity')
  expect(keyFile).toHaveBeenCalledWith()
  picker.ensure()
  await vi.waitFor(() => { expect(picker.hooks.execHost.getSnapshot().status).toBe('ready') })
  expect(await manager.save(draft, null)).toEqual(saved)
  expect(await manager.save(draft, saved)).toEqual(saved)
  expect(api.save).toHaveBeenCalledWith(draft, null, '', expect.anything())
  expect(api.save).toHaveBeenCalledWith(draft, saved.handle, saved.revision, expect.anything())
  const test = new AbortController()
  const target = { kind: 'saved', handle: saved.handle } as const
  expect(await manager.test(target, null, test.signal)).toEqual({ kind: 'failed', issue: 'timeout' })
  expect(api.test).toHaveBeenCalledWith(target, null, expect.anything())
  await manager.remove(saved)
  expect(api.removeHost).toHaveBeenCalledWith(saved.handle, saved.revision, expect.anything())
  picker.refresh?.()
  expect(face.state).toHaveBeenCalledTimes(5)
  for (const [code, issue] of [['sshManager/failed', 'invalid'], ['execHostOption/unknown-host', 'missing'],
    ['execHostOption/refused', 'directory'], ['gateway/internal', 'unknown']]) {
    api.list.mockResolvedValueOnce({ ok: false, error: { code, details: { issue }, message: 'not for clients' } })
    await expect(manager.list()).rejects.toMatchObject({ issue })
  }
  await fiber.dispose()
  expect(slots.entries('settings.section')).toHaveLength(0)
  expect(slots.entries('settings.section.icon')).toHaveLength(0)
})

it('keeps the desktop bridge out of remote views and out of browsers without a file picker', async () => {
  onTestFinished(() => { vi.unstubAllGlobals() })
  for (const pickSshIdentity of [undefined, vi.fn()]) {
    vi.stubGlobal('dshDesktop', { protocolVersion: 1, pickSshIdentity })
    const { ctx, slots, remote } = await base()
    remote.provideNamespaces({ sshManager: {} })
    remote.$host.isLoopback = false
    await ctx.plugin({ inject: [...inject], apply: (child: Context) => mountExecHost(child, contribution) })
    expect(faceOf(slots, SESSION).management).toBeUndefined()
    expect(slots.entries('settings.section')).toHaveLength(0)
  }
})

it('creates and verifies a new Session in the active Workspace before navigation, even on a first visit', async () => {
  const { ctx, face, manager } = await desktop()
  const signal = new AbortController().signal
  const use = () => manager.start(saved, draft.directory, signal)
  await expect(manager.start(saved, '', signal)).rejects.toMatchObject({ issue: 'directory' })
  await expect(use()).rejects.toMatchObject({ issue: 'denied' })
  const release = vi.fn()
  const create = vi.fn(async () => OTHER)
  const sessions = { [SESSION]: { id: SESSION, retainedBy: {} as { mainView?: number } } }
  ctx.provide('sessions', { list: { getSnapshot: () => ({ byId: sessions }) }, create,
    retain: () => ({ ready: Promise.resolve(), release }) })
  await expect(use()).rejects.toMatchObject({ issue: 'denied' })
  const items = [
    { workspaceId: 'active', updatedAt: '2025-01-01', sessionIds: [SESSION] },
    { workspaceId: 'newest', updatedAt: '2026-01-01', sessionIds: [] },
  ]
  const createWorkspace = vi.fn(async () => ({ workspaceId: 'first' }))
  ctx.provide('workspaces', { list: { getSnapshot: () => ({ items }) }, create: createWorkspace })
  await expect(use()).rejects.toMatchObject({ issue: 'denied' })
  const openSession = vi.fn()
  ctx.provide('uiWorkspace', { openSession, pickDirectory: async () => null })
  await use()
  expect(create).toHaveBeenCalledWith({ workspaceId: 'newest' })
  sessions[SESSION]!.retainedBy.mainView = 1
  await use()
  expect(create).toHaveBeenLastCalledWith({ workspaceId: 'active' })
  expect(face.setSelection).toHaveBeenLastCalledWith(OTHER, saved.handle, draft.directory, expect.anything())
  expect(openSession).toHaveBeenCalledWith(OTHER)
  expect(release).toHaveBeenCalledTimes(2)
  items.length = 0
  await expect(use()).rejects.toMatchObject({ issue: 'cancelled' })
  vi.stubGlobal('__DSH_DIRECTORY_PICKER__', { pick: async () => '/local' })
  await use()
  expect(createWorkspace).toHaveBeenCalledWith({ path: '/local' })
  expect(create).toHaveBeenLastCalledWith({ workspaceId: 'first' })
  for (const value of [{ host: 'other', cwd: draft.directory }, { host: saved.handle, cwd: '/changed' }]) {
    face.setSelection.mockResolvedValueOnce({ ok: true, value })
    await expect(use()).rejects.toMatchObject({ issue: 'conflict' })
  }
  expect(openSession).toHaveBeenCalledTimes(3)
  expect(release).toHaveBeenCalledTimes(5)
})

it('keeps a previously ready selection when a refresh fails', async () => {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const state = vi.fn().mockResolvedValueOnce({ ok: true, value: STATE }).mockResolvedValue({ ok: false })
  new TestRemote(ctx, { execHostOption: { state } })
  const controller = new ExecHostController(ctx, SESSION)
  controller.face().ensure()
  await vi.waitFor(() => { expect(controller.store.getSnapshot().status).toBe('ready') })
  controller.refresh()
  await Promise.resolve()
  expect(controller.store.getSnapshot()).toEqual({ status: 'ready', state: STATE })
})

it('withdraws the Remote when the option cannot register', async () => {
  const { ctx, remote } = await base()
  const original = ctx.slots.inject.bind(ctx.slots)
  vi.spyOn(ctx.slots, 'inject').mockImplementation((name, ...rest) => {
    if (name === 'conversation.hero.options') throw new Error('slot failed')
    return original(name, ...rest)
  })
  const fiber = ctx.plugin({ inject: [...inject], apply: (child: Context) => mountExecHost(child, contribution) })
  await expect(fiber).rejects.toThrow('slot failed')
  expect(remote.unmounted).toHaveBeenCalledOnce()
})

it('reports that the Host cannot describe the Session', async () => {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  new TestRemote(ctx, {
    execHostOption: {
      state: async () => ({ ok: false, error: { code: 'execHostOption/unavailable', message: 'no', details: { host: null } } }),
    },
  })
  const face = new ExecHostController(ctx, SESSION).face()
  face.ensure()
  await vi.waitFor(() => { expect(face.hooks.execHost.getSnapshot()).toEqual({ status: 'unavailable' }) })
})

it('reads the state through the Client Remote service', async () => {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const face = namespace()
  const remote = new TestRemote(ctx, { execHostOption: face })
  expect(remote).toBeDefined()
  const controller = new ExecHostController(ctx, SESSION)
  const snapshot = controller.face()
  snapshot.ensure()
  await vi.waitFor(() => { expect(snapshot.hooks.execHost.getSnapshot()).toEqual({ status: 'ready', state: STATE }) })
  await expect(snapshot.select('build', '/srv/app')).resolves.toEqual({ ok: true, value: { host: 'build', cwd: '/srv/app' } })
  expect(snapshot.hooks.execHost.getSnapshot()).toEqual({
    status: 'ready', state: { ...STATE, selection: { host: 'build', cwd: '/srv/app' } },
  })
  await expect(snapshot.clear()).resolves.toEqual({ ok: true, value: undefined })
  expect(snapshot.hooks.execHost.getSnapshot()).toEqual({ status: 'ready', state: STATE })
  await expect(snapshot.listDirectories('build', '/srv/app', new AbortController().signal)).resolves.toMatchObject({
    ok: true, value: { path: '/srv/app' },
  })
})

it('publishes nothing a refused selection, a refused return, or a disposed controller reports', async () => {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  new TestRemote(ctx, {
    execHostOption: {
      state: async (): Promise<{ ok: true; value: ExecHostOptionState }> => ({ ok: true, value: STATE }),
      setSelection: async () => ({
        ok: false, error: { code: 'execHostOption/refused', message: 'no', details: { host: 'build', reason: 'sessionLocked' } },
      }),
      clearSelection: async () => ({
        ok: false, error: { code: 'execHostOption/refused', message: 'no', details: { host: null, reason: 'sessionLocked' } },
      }),
      listDirectories: async () => ({
        ok: false, error: { code: 'execHostOption/unavailable', message: 'no', details: { host: 'build' } },
      }),
    },
  })
  const controller = new ExecHostController(ctx, SESSION)
  const face = controller.face()
  // A selection committed before the first read settles publishes nothing beside it.
  await expect(face.select('build', '/srv/app')).resolves.toMatchObject({ ok: false })
  face.ensure()
  await vi.waitFor(() => { expect(face.hooks.execHost.getSnapshot()).toEqual({ status: 'ready', state: STATE }) })
  await expect(face.select('build', '/srv/app')).resolves.toMatchObject({ ok: false })
  await expect(face.clear()).resolves.toMatchObject({ ok: false })
  expect(face.hooks.execHost.getSnapshot()).toEqual({ status: 'ready', state: STATE })

  // A settlement that arrives after the plugin withdrew is dropped.
  const late = namespace()
  const delayed = new Context()
  onTestFinished(async () => { await delayed.fiber.dispose() })
  new TestRemote(delayed, { execHostOption: late })
  const closing = new ExecHostController(delayed, OTHER)
  const closed = closing.face()
  closing.dispose()
  closed.ensure()
  await vi.waitFor(() => { expect(closed.hooks.execHost.getSnapshot()).toEqual({ status: 'reading' }) })
})

it('ignores late picker refreshes after a selection, error, newer list or disposal', async () => {
  const { ctx, face } = await base()
  const controller = new ExecHostController(ctx, SESSION)
  const picker = controller.face()
  controller.refresh()
  expect(face.state).not.toHaveBeenCalled()
  picker.ensure()
  await vi.waitFor(() => { expect(controller.store.getSnapshot().status).toBe('ready') })
  const delayed = Promise.withResolvers<Awaited<ReturnType<typeof face.state>>>()
  face.state.mockImplementationOnce(() => delayed.promise)
  controller.refresh()
  await picker.select('build', '/srv/selected')
  delayed.resolve({ ok: true, value: STATE })
  await delayed.promise
  expect(controller.store.getSnapshot()).toMatchObject({ state: { selection: { host: 'build', cwd: '/srv/selected' } } })
  controller.refresh()
  await vi.waitFor(() => { expect(controller.store.getSnapshot()).toMatchObject({ state: { selection: STATE.selection } }) })
  controller.dispose()
  controller.refresh()
  expect(face.state).toHaveBeenCalledTimes(3)
})

it('loads the browser entry through its generated Remote contribution', async () => {
  vi.doMock('@deepseek-ai/dsh-client-ui-exec-host/remote', () => ({ default: contribution }))
  onTestFinished(() => { vi.doUnmock('@deepseek-ai/dsh-client-ui-exec-host/remote') })
  const browser = await import('../src/client/index.ts')
  expect(browser.inject).toEqual(inject)
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SlotRegistry)
  ctx.provide('locale', new LocaleRuntime(ctx))
  const remote = new MountingRemote(ctx, { execHostOption: namespace() })
  const fiber = ctx.plugin({ inject: [...browser.inject], apply: browser.apply })
  await fiber.await()
  expect(remote.mounted).toHaveBeenCalledWith(contribution)
  await fiber.dispose()
  expect(remote.unmounted).toHaveBeenCalledOnce()
})

it('publishes a committed selection only beside a ready read', async () => {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  let release: (value: { ok: true; value: ExecHostOptionState }) => void = () => {}
  new TestRemote(ctx, {
    execHostOption: {
      state: async () => await new Promise<{ ok: true; value: ExecHostOptionState }>((resolve) => { release = resolve }),
      setSelection: async (_sessionId: SessionId, handle: string, cwd: string) => ({ ok: true, value: { host: handle, cwd } }),
      clearSelection: async () => ({ ok: true, value: undefined }),
      listDirectories: async () => ({
        ok: false, error: { code: 'execHostOption/unavailable', message: 'no', details: { host: 'build' } },
      }),
    },
  })
  const controller = new ExecHostController(ctx, SESSION)
  const face = controller.face()
  face.ensure()
  const committed = await face.select('build', '/srv/app')
  expect(committed).toEqual({ ok: true, value: { host: 'build', cwd: '/srv/app' } })
  release({ ok: true, value: STATE })
  await vi.waitFor(() => { expect(face.hooks.execHost.getSnapshot()).toEqual({ status: 'ready', state: STATE }) })
  await face.clear()
  expect((face.hooks.execHost.getSnapshot() as Extract<ExecHostSnapshot, { status: 'ready' }>).state.selection).toBeNull()
})
