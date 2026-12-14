// @vitest-environment jsdom
/** The New Session option: the execution-host menu, and the directory browser Factory that picks its directory. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { RemoteError, type RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { WorkingDirectoryHost } from '@deepseek-ai/dsh-working-directory/types'
import type { DirectoryBrowserDialogProps } from '@deepseek-ai/dsh-client-ui-directory-picker-browse/src/client/flow.ts'
import { DirectoryBrowserDialog } from '@deepseek-ai/dsh-client-ui-directory-picker-browse/src/client/flow.ts'
import { en as browserEn } from '@deepseek-ai/dsh-client-ui-directory-picker-browse/src/client/locales.ts'
import type { ExecHostFace, ExecHostSnapshot } from '../src/client/controller.ts'
import { de, en, es, fr, ja, pt, ru, zh, type ExecHostLocaleKey } from '../src/client/locales.ts'
import { ExecHostOption, type ExecHostOptionProps } from '../src/client/ExecHostOption.tsx'
import type { ExecHostOptionListing, ExecHostOptionState, ExecHostOptionUnavailableReason } from '../src/types.ts'

afterEach(cleanup)

/** Interpolate one dictionary entry. */
function fill(text: string, params?: Record<string, string>): string {
  return Object.entries(params ?? {}).reduce<string>((value, [name, replacement]) => value.replaceAll(`{${name}}`, replacement), text)
}

function translator(dictionary: Record<ExecHostLocaleKey, string>): ExecHostOptionProps['t'] {
  return ((key: ExecHostLocaleKey, params?: Record<string, string>): string => fill(dictionary[key], params)) as ExecHostOptionProps['t']
}

/** One English label the browse package's dialog Factory injects. */
function copy(key: keyof typeof browserEn): string {
  return browserEn[key]
}

/** Stand-in for the renderer's standing seat: renders the real dialog definition the browse provider registers. */
const renderFactorySlot: RenderFactorySlot = (name, props) => {
  if (name !== 'directory.browser.dialog') return null
  const t = ((key: keyof typeof browserEn, params?: Record<string, string>): string => fill(browserEn[key], params)) as Parameters<typeof DirectoryBrowserDialog>[0]['t']
  return <DirectoryBrowserDialog {...(props as DirectoryBrowserDialogProps)} t={t} />
}

const STATE: ExecHostOptionState = {
  hosts: [{ handle: 'build', displayName: 'Build host' }, { handle: 'ci', displayName: 'CI host' }],
  selection: null,
}

/** The execution host's home directory, and one directory below it. */
const APP: ExecHostOptionListing = {
  path: '/home/build',
  root: '/',
  home: '/home/build',
  crumbs: [
    { name: '/', path: '/', hidden: false },
    { name: 'home', path: '/home', hidden: false },
    { name: 'build', path: '/home/build', hidden: false },
  ],
  directories: [{ name: 'alpha', path: '/home/build/alpha', hidden: false }],
  truncated: false,
}
const ALPHA: ExecHostOptionListing = {
  path: '/home/build/alpha',
  root: '/',
  home: '/home/build',
  crumbs: [
    { name: '/', path: '/', hidden: false },
    { name: 'home', path: '/home', hidden: false },
    { name: 'build', path: '/home/build', hidden: false },
    { name: 'alpha', path: '/home/build/alpha', hidden: false },
  ],
  directories: [],
  truncated: false,
}

const missing = (path: string, parent: string | null): RemoteFailure =>
  new RemoteError('execHostOption/not-a-directory', `cannot list "${path}": not found`, { path, parent })
const unreachable = (host: string): RemoteFailure =>
  new RemoteError('execHostOption/unavailable', 'the connection closed', { host, reason: 'unreachable' })
const refused = (host: string | null, reason: 'sessionLocked' | 'invalidSelection' | 'aliasConflict'): RemoteFailure =>
  new RemoteError('execHostOption/refused', 'the Host refused the selection', { host, reason })
const unclassified = (): RemoteFailure =>
  new RemoteError('execHostOption/unknown-host', 'unknown host "build"', { handle: 'build' })

/** Render the option over a scripted face; a listing the script does not name fails with `missing`. */
function renderOption(state: ExecHostSnapshot = { status: 'ready', state: STATE }, script: {
  readonly dictionary?: Record<ExecHostLocaleKey, string>
  readonly projection?: WorkingDirectoryHost | null
  readonly management?: NonNullable<ExecHostFace['management']>
  readonly listings?: Readonly<Record<string, ExecHostOptionListing>>
  readonly listDirectories?: ExecHostFace['listDirectories']
  readonly select?: ExecHostFace['select']
  readonly clear?: ExecHostFace['clear']
} = {}) {
  const store = createSnapshotStore<ExecHostSnapshot>(state)
  const listings = script.listings ?? { '/home/build': APP, '/home/build/alpha': ALPHA }
  const defaultList: ExecHostFace['listDirectories'] = async (_handle, path) => {
    const resolved = path ?? '/home/build'
    const listed = listings[resolved]
    return listed === undefined ? { ok: false, error: missing(resolved, '/home') } : { ok: true, value: listed }
  }
  const defaultSelect: ExecHostFace['select'] = async (handle, cwd) => ({ ok: true, value: { host: handle, cwd } })
  const defaultClear: ExecHostFace['clear'] = async () => ({ ok: true, value: undefined })
  const listDirectories = vi.fn(script.listDirectories ?? defaultList)
  const select = vi.fn(script.select ?? defaultSelect)
  const clear = vi.fn(script.clear ?? defaultClear)
  const ensure = vi.fn()
  const refresh = vi.fn()
  let projection = script.projection
  const props: ExecHostOptionProps = {
    t: translator(script.dictionary ?? en), useExecHost: bindSnapshotSelector(store),
    useProjection: (key: string) => key === 'workingDirectoryHost' ? projection : undefined,
    ...(script.management ? { management: script.management, refresh } : {}),
    ensure, listDirectories, select, clear, renderFactorySlot,
  }
  const view = render(<ExecHostOption {...props} />)
  function project(next: WorkingDirectoryHost | null) {
    projection = next
    view.rerender(<ExecHostOption {...props} />)
  }
  return { store, ensure, listDirectories, select, clear, refresh, project }
}

/** The option's button. */
function trigger(): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>('[data-exec-host] button')
  if (button === null) throw new Error('the option is not rendered')
  return button
}

/** One row of the open menu. */
function item(name: string | RegExp): HTMLElement {
  return screen.getByRole('menuitem', { name })
}

/** Choose a host from the menu, which opens the browser on its home directory. */
async function browse(name: string): Promise<void> {
  fireEvent.click(trigger())
  fireEvent.click(item(name))
  await screen.findByRole('dialog', { name: copy('browser.title') })
}

/** The dialog's bottom-row button. */
function dialogButton(name: string): HTMLElement {
  return screen.getByRole('button', { name })
}

it('shows nothing while the Host has not described the Session, and nothing once it cannot', () => {
  const { ensure } = renderOption({ status: 'reading' })
  expect(document.querySelector('[data-exec-host]')).toBeNull()
  expect(ensure).toHaveBeenCalledOnce()
  cleanup()
  renderOption({ status: 'unavailable' })
  expect(document.querySelector('[data-exec-host]')).toBeNull()
})

it('offers no control when the Host lists no host and nothing is selected', () => {
  renderOption({ status: 'ready', state: { ...STATE, hosts: [] } })
  expect(document.querySelector('[data-exec-host]')).toBeNull()
})

const privateTarget = { id: 'vd-ssh-private', cwd: '/private/remote/project' }

it.each([zh, en, ja, es, fr, de, ru, pt])('shows $restricted without a switch or identifying details before and after the projection arrives', (dictionary) => {
  const { project, select, clear, listDirectories } = renderOption({ status: 'ready', state: {
    hosts: [], selection: null, restricted: true,
  } }, { dictionary })
  const readOnly = () => screen.getByRole('status', { name: dictionary.tipRestricted })
  expect(readOnly().textContent).toBe(dictionary.restricted)
  project(privateTarget)
  fireEvent.click(readOnly())
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByRole('menuitem')).toBeNull()
  expect(document.body.innerHTML).not.toContain(privateTarget.id)
  expect(document.body.innerHTML).not.toContain(privateTarget.cwd)
  for (const operation of [select, clear, listDirectories]) expect(operation).not.toHaveBeenCalled()
})

it('closes an open picker when another client selects a private host and follows a later local or alias selection', async () => {
  const { project, select, clear, store } = renderOption(undefined, { projection: null })
  await browse('Build host')
  project(privateTarget)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.getByRole('status').textContent).toBe(en.restricted)
  expect(screen.queryByText(en.label)).toBeNull()
  expect(select).not.toHaveBeenCalled()
  expect(clear).not.toHaveBeenCalled()
  act(() => { store.set({ status: 'ready', state: { ...STATE, restricted: true } }) })
  project(null)
  expect(trigger().getAttribute('aria-label')).toBe(en.tipLocal)
  project({ id: 'build', cwd: '/srv/public' })
  expect(trigger().textContent).toContain('Build host')
  expect(trigger().textContent).toContain('/srv/public')
  fireEvent.click(trigger())
  expect(item('CI host')).toBeDefined()
})

it('keeps the Desktop picker available for managed hosts the Host exposes to it', () => {
  const management = { open: vi.fn(), addLabel: 'Add SSH host', manageLabel: 'Manage SSH hosts' }
  const hosts = [{ handle: privateTarget.id, displayName: 'Personal desktop host' }]
  renderOption({ status: 'ready', state: { hosts, selection: null } }, { management, projection: privateTarget })
  expect(trigger().textContent).toContain('Personal desktop host')
  expect(trigger().textContent).toContain(privateTarget.cwd)
  fireEvent.click(trigger())
  expect(item(en.label)).toBeDefined()
  expect(item(management.manageLabel)).toBeDefined()
})

it('keeps Add and Manage in the desktop picker without connecting when there are no profiles', () => {
  const open = vi.fn()
  const management = { open, addLabel: 'Add SSH host', manageLabel: 'Manage SSH hosts' }
  const { refresh, listDirectories, select, clear } = renderOption({ status: 'ready', state: { ...STATE, hosts: [] } }, { management })
  for (const label of [management.addLabel, management.manageLabel]) {
    fireEvent.click(trigger())
    fireEvent.click(item(label))
    expect(screen.queryByRole('menuitem')).toBeNull()
  }
  expect(open.mock.calls).toEqual([[true], [false]])
  expect(refresh).toHaveBeenCalledTimes(2)
  for (const operation of [listDirectories, select, clear]) expect(operation).not.toHaveBeenCalled()
})

it('starts at the managed default but keeps the separate Home crumb', async () => {
  const hosts = [{ handle: 'build', displayName: 'Build host', directory: ALPHA.path }]
  const { listDirectories } = renderOption({ status: 'ready', state: { selection: null, hosts } })
  await browse('Build host')
  expect(listDirectories).toHaveBeenCalledWith('build', ALPHA.path, expect.anything())
  fireEvent.click(await screen.findByRole('button', { name: copy('browser.home') }))
  await waitFor(() => { expect(listDirectories).toHaveBeenLastCalledWith('build', APP.home, expect.anything()) })
})

it('names the local machine and lists the hosts, without a directory stage of its own', () => {
  renderOption()
  expect(trigger().getAttribute('aria-label')).toBe(en.tipLocal)
  expect(trigger().textContent).toContain(en.label)
  fireEvent.click(trigger())
  expect(trigger().getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByText(en.tipLocal)).toBeTruthy()
  expect(item('Local machine')).toBeDefined()
  expect(item('Build host')).toBeDefined()
  expect(item('CI host')).toBeDefined()
  // The directory navigation lives in the shared browser, so the menu holds no directory rows.
  expect(screen.queryAllByRole('menuitem')).toHaveLength(3)
})

it('closes the menu from its own button', () => {
  renderOption()
  fireEvent.click(trigger())
  fireEvent.click(trigger())
  expect(trigger().getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('menuitem')).toBeNull()
})

it('opens the shared browser on the chosen host, starting at its home directory', async () => {
  const { listDirectories } = renderOption()
  await browse('Build host')
  expect(listDirectories).toHaveBeenCalledWith('build', undefined, expect.anything())
  // The menu is gone, and the browser shows the level's child directory.
  expect(screen.queryByRole('menuitem')).toBeNull()
  expect(await screen.findByRole('button', { name: copy('browser.home') })).toBeTruthy()
  expect(await screen.findByText('alpha')).toBeTruthy()
  // The option creates no folders, so the browser offers no New folder action.
  expect(screen.queryByRole('button', { name: 'New folder' })).toBeNull()
})

it('commits the confirmed directory to the chosen host and closes the browser', async () => {
  const { select } = renderOption()
  await browse('Build host')
  fireEvent.click(await screen.findByText('alpha'))
  await waitFor(() => { expect(dialogButton(copy('browser.open'))).toBeTruthy() })
  fireEvent.click(dialogButton(copy('browser.open')))
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  expect(select).toHaveBeenCalledWith('build', '/home/build/alpha')
})

it('keeps the previous selection when the browser is cancelled', async () => {
  const { select } = renderOption({
    status: 'ready',
    state: { ...STATE, selection: { host: 'build', cwd: '/srv/app' } },
  })
  await browse('Build host')
  fireEvent.click(dialogButton(copy('browser.cancel')))
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  expect(select).not.toHaveBeenCalled()
  // The chip still names the committed selection.
  expect(trigger().textContent).toContain('/srv/app')
})

it.each([
  ['sessionLocked', en.refusedUse],
  ['invalidSelection', en.invalidSelection],
  ['aliasConflict', en.aliasConflict],
] as const)('pins the reason a %s refusal stays where it was', async (reason, message) => {
  const { select } = renderOption(undefined, { select: async () => ({ ok: false, error: refused('build', reason) }) })
  await browse('Build host')
  fireEvent.click(dialogButton(copy('browser.open')))
  expect(await screen.findByRole('status')).toBeTruthy()
  expect(screen.getByRole('status').textContent).toBe(fill(message, { host: 'Build host' }))
  expect(select).toHaveBeenCalledOnce()
})

it.each([
  [unreachable('build'), en.unreachable],
  [new RemoteError('execHostOption/unavailable', 'the directory check failed', { host: 'build' }), en.switchFailed],
  [unclassified(), en.invalidSelection],
  [new RemoteError('gateway/internal', 'internal transport diagnostic', {}), en.switchFailed],
])('pins the localized notice for a failed remote selection (%s)', async (failure, message) => {
  renderOption(undefined, { select: async () => ({ ok: false, error: failure }) })
  await browse('Build host')
  fireEvent.click(dialogButton(copy('browser.open')))
  expect((await screen.findByRole('status')).textContent).toBe(fill(message, { host: 'Build host' }))
})

it('returns the Session\'s tool calls to the local machine', async () => {
  const { clear } = renderOption({
    status: 'ready',
    state: { ...STATE, selection: { host: 'build', cwd: '/srv/app' } },
  })
  fireEvent.click(trigger())
  fireEvent.click(item('Local machine'))
  await waitFor(() => { expect(clear).toHaveBeenCalledOnce() })
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('pins each reason a return to the local machine did not happen', async () => {
  for (const [failure, key] of [[refused(null, 'sessionLocked'), en.refusedLocal], [unreachable('build'), en.localUnavailable]] as const) {
    const { clear } = renderOption(undefined, { clear: async () => ({ ok: false, error: failure }) })
    fireEvent.click(trigger())
    fireEvent.click(item('Local machine'))
    await waitFor(() => { expect(clear).toHaveBeenCalledOnce() })
    await waitFor(() => { expect(screen.getByRole('status').textContent).toBe(fill(key)) })
    cleanup()
  }
  renderOption(undefined, { clear: async () => ({ ok: false, error: new RemoteError('execHostOption/unknown-host', 'boom', { handle: 'build' }) }) })
  fireEvent.click(trigger())
  fireEvent.click(item('Local machine'))
  await waitFor(() => { expect(screen.getByRole('status').textContent).toBe(fill(en.localFailed)) })
})

it.each([
  'unreachable', 'nodeNotFound', 'nodeUnsupported', 'nodeBootstrapFailed',
  'sshDependencyMissing', 'sshHostKeyUntrusted', 'daemonIncompatible', 'bootstrapFailed',
  'sshHostKeyChanged', 'sshAuthFailed', 'sshTimeout', 'sshNetwork', 'wireIncompatible',
] as const satisfies readonly ExecHostOptionUnavailableReason[])('shows the %s recovery notice', async (reason) => {
  const failure = new RemoteError('execHostOption/unavailable', 'Host diagnostic', { host: 'build', reason })
  renderOption(undefined, { listDirectories: async () => ({ ok: false, error: failure }) })
  await browse('Build host')
  expect((await screen.findByRole('alert')).textContent).toBe(fill(en[reason], { host: 'Build host' }))
})

it('shows a selection whose host is gone, and can still return to the local machine', () => {
  renderOption({ status: 'ready', state: { ...STATE, hosts: [], selection: { host: 'gone', cwd: '/w' } } })
  expect(trigger().getAttribute('aria-label')).toBe(fill(en.tipStale, { handle: 'gone', cwd: '/w' }))
  fireEvent.click(trigger())
  expect(item('Local machine')).toBeDefined()
})

it('shows the browser failure when the host cannot list the directory it asked for', async () => {
  const { listDirectories } = renderOption(undefined, {
    listDirectories: async (_handle, path) => ({ ok: false, error: missing(path ?? '/home/build', '/home') }),
  })
  await browse('Build host')
  expect(listDirectories).toHaveBeenCalledWith('build', undefined, expect.anything())
  expect((await screen.findByRole('alert')).textContent).toBe(fill(en.missingDirectory, { path: '/home/build' }))
})

it('shows the missing Node.js recovery instructions in Chinese when opening a remote directory', async () => {
  const failure = new RemoteError('execHostOption/unavailable', 'Node executable node was not found', {
    host: 'build', reason: 'nodeNotFound',
  })
  renderOption(undefined, { dictionary: zh, listDirectories: async () => ({ ok: false, error: failure }) })
  await browse('Build host')
  expect((await screen.findByRole('alert')).textContent).toBe(fill(zh.nodeNotFound, { host: 'Build host' }))
})

it('shows a localized fallback when the home or directory failure has no known cause', async () => {
  const failure = new RemoteError('gateway/internal', 'internal transport diagnostic', {})
  renderOption(undefined, { listDirectories: async () => ({ ok: false, error: failure }) })
  await browse('Build host')
  expect((await screen.findByRole('alert')).textContent).toBe(fill(en.hostReadFailed, { host: 'Build host' }))
  cleanup()
  renderOption(undefined, {
    listDirectories: async (_handle, path) => path === undefined ? { ok: true, value: APP } : { ok: false, error: failure },
  })
  await browse('Build host')
  fireEvent.click(await screen.findByText('alpha'))
  expect((await screen.findByRole('alert')).textContent).toBe(fill(en.directoryReadFailed, { path: '/home/build/alpha', host: 'Build host' }))
})

it('reports a host that is no longer listed as an invalid selection', async () => {
  const failure = new RemoteError('execHostOption/unknown-host', 'unknown host "build"', { handle: 'build' })
  renderOption(undefined, { listDirectories: async () => ({ ok: false, error: failure }) })
  await browse('Build host')
  expect((await screen.findByRole('alert')).textContent).toBe(fill(en.invalidSelection, { host: 'Build host' }))
})

it('disables the rows while the Host records a selection', async () => {
  let settle: (() => void) | undefined
  renderOption(undefined, {
    clear: async () => {
      await new Promise<void>((resolve) => { settle = resolve })
      return { ok: true, value: undefined }
    },
  })
  fireEvent.click(trigger())
  fireEvent.click(item('Local machine'))
  await waitFor(() => { expect(trigger().disabled).toBe(true) })
  await act(async () => { settle?.() })
  await waitFor(() => { expect(trigger().disabled).toBe(false) })
})
