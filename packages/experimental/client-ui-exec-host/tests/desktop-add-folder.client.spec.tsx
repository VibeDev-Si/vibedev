// @vitest-environment jsdom
/**
 * "Add a folder on another machine" in the Desktop window: the list of hosts always comes first and leads to the SSH
 * host settings, and a managed host opens on the starting directory its settings name.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { DirectoryBrowserDialogProps } from '@deepseek-ai/dsh-client-ui-directory-picker-browse/src/client/flow.ts'
import type { RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { useEffect, useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  AddRemoteWorkspace, type AddRemoteWorkspaceFace, type AddRemoteWorkspaceProps, type HostManagement,
} from '../src/client/AddRemoteWorkspace.tsx'
import { en, type ExecHostLocaleKey } from '../src/client/locales.ts'
import { en as managerEn } from '../src/client/manager/locales.ts'
import type { ExecHostOptionHost } from '../src/types.ts'

afterEach(cleanup)

const DEV: ExecHostOptionHost = { handle: 'vd-ssh-dev', displayName: 'Dev box', directory: '/srv/app' }
const ALIAS: ExecHostOptionHost = { handle: 'ssh-ci', displayName: 'ci' }
const t = ((key: ExecHostLocaleKey, params?: Record<string, string>): string =>
  Object.entries(params ?? {}).reduce<string>((text, [name, value]) => text.replaceAll(`{${name}}`, value), en[key])) as AddRemoteWorkspaceProps['t']

/** Stand-in for the shared folder browser: it reads its first level, shows the path, and confirms it. */
function Browser({ title, listDirectory, onOpen, onClose }: DirectoryBrowserDialogProps) {
  const [path, setPath] = useState<string>()
  useEffect(() => { void listDirectory().then((level) => { setPath(level.path) }, () => {}) }, [listDirectory])
  return (
    <div role="dialog" aria-label={title}>
      <output>{path}</output>
      <button type="button" disabled={path === undefined} onClick={() => { onOpen(path!) }}>Open</button>
      <button type="button" onClick={onClose}>Leave</button>
    </div>
  )
}

function renderAction(initial: readonly ExecHostOptionHost[], managed = true) {
  const hosts = createSnapshotStore(initial)
  const open = vi.fn<HostManagement['open']>()
  const management: HostManagement = {
    open, addLabel: managerEn.addHost, manageLabel: managerEn.manageHosts, emptyLabel: managerEn.emptyTitle,
  }
  const listDirectories = vi.fn<AddRemoteWorkspaceFace['listDirectories']>(async (_handle, path = '/home/dev') => ({
    ok: true, value: { path, root: '/', home: '/home/dev', crumbs: [], directories: [], truncated: false },
  }))
  const createWorkspace = vi.fn<AddRemoteWorkspaceFace['createWorkspace']>(async (handle, cwd) => ({ ok: true, value: { path: `/store/${handle}${cwd}` } }))
  const connect = vi.fn<AddRemoteWorkspaceFace['connect']>(async () => ({ ok: true, value: undefined }))
  const addWorkspace = vi.fn(async (_path: string) => true)
  const props = {
    busy: false, addWorkspace, connect, listDirectories, createWorkspace, t,
    useExecHosts: bindSnapshotSelector(hosts),
    renderFactorySlot: ((_name, value) => <Browser {...value as DirectoryBrowserDialogProps} />) as RenderFactorySlot,
    ...managed ? { management } : {},
  } as Partial<AddRemoteWorkspaceProps> as AddRemoteWorkspaceProps
  render(<AddRemoteWorkspace {...props} />)
  fireEvent.click(screen.getByRole('button', { name: en.flowTitle }))
  return { hosts, open, connect, listDirectories, createWorkspace, addWorkspace }
}

const list = () => screen.getByRole('dialog', { name: en.flowTitle })
const click = (name: string) => { fireEvent.click(screen.getByRole('button', { name })) }
const folder = async (host: ExecHostOptionHost) => await screen.findByRole('dialog', { name: `Select a folder on ${host.displayName}` })

it('leads to a new host from an empty list, with the focus on the only next step', () => {
  const { open } = renderAction([])
  expect(list().textContent).toContain(managerEn.emptyTitle)
  expect(list().textContent).not.toContain(en.flowDescription)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: managerEn.addHost }))
  click(managerEn.addHost)
  expect(open.mock.calls).toEqual([[true]])
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('lists even a single host before it opens one, and manages the hosts from there', async () => {
  const { hosts, open, connect } = renderAction([DEV])
  expect(list().textContent).toContain(en.flowDescription)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: DEV.displayName }))
  expect(connect).not.toHaveBeenCalled()
  // The last host can go while the list shows; the page keeps the flow, which then says so.
  hosts.set([])
  await waitFor(() => { expect(list().textContent).toContain(managerEn.emptyTitle) })
  click(managerEn.manageHosts)
  expect(open.mock.calls).toEqual([[false]])
})

it('opens a managed host on its starting directory and any other on its home directory', async () => {
  const { listDirectories, createWorkspace, addWorkspace } = renderAction([DEV, ALIAS])
  click(ALIAS.displayName)
  await folder(ALIAS)
  await waitFor(() => { expect(screen.getByRole('status').textContent).toBe('/home/dev') })
  click('Leave')
  click(DEV.displayName)
  await folder(DEV)
  await waitFor(() => { expect(screen.getByRole('status').textContent).toBe('/srv/app') })
  expect(listDirectories.mock.calls.map(([handle, path]) => [handle, path])).toEqual([['ssh-ci', undefined], ['vd-ssh-dev', '/srv/app']])
  click('Open')
  await waitFor(() => { expect(addWorkspace).toHaveBeenCalledWith('/store/vd-ssh-dev/srv/app') })
  expect(createWorkspace).toHaveBeenCalledWith(DEV.handle, '/srv/app')
})

it('says that a starting directory is gone, then opens the host on its home directory', async () => {
  const { listDirectories } = renderAction([DEV])
  listDirectories.mockResolvedValueOnce({
    ok: false, error: new RemoteError('execHostOption/not-a-directory', 'gone', { path: '/srv/app', parent: '/srv' }),
  })
  click(DEV.displayName)
  expect((await screen.findByRole('alert')).textContent).toBe('/srv/app is missing or is not a folder. Enter a different path.')
  expect(list().textContent).toContain(en.flowRetry)
  click(DEV.displayName)
  await folder(DEV)
  await waitFor(() => { expect(screen.getByRole('status').textContent).toBe('/home/dev') })
  expect(listDirectories.mock.calls.map(([, path]) => path)).toEqual(['/srv/app', undefined])
})

it('keeps the folder that could not be added ahead of the starting directory', async () => {
  const { createWorkspace, listDirectories } = renderAction([DEV])
  createWorkspace.mockResolvedValueOnce({ ok: false, error: new RemoteError('execHostOption/unavailable', 'lost', { host: DEV.handle }) })
  listDirectories.mockImplementationOnce(async () => ({
    ok: true, value: { path: '/srv/app/chosen', root: '/', home: '/home/dev', crumbs: [], directories: [], truncated: false },
  }))
  click(DEV.displayName)
  await folder(DEV)
  await waitFor(() => { expect(screen.getByRole('status').textContent).toBe('/srv/app/chosen') })
  click('Open')
  await screen.findByRole('alert')
  click(DEV.displayName)
  await folder(DEV)
  await waitFor(() => { expect(listDirectories.mock.calls.map(([, path]) => path)).toEqual(['/srv/app', '/srv/app/chosen']) })
})

it('offers no settings in a page without them, which goes straight to its one host', async () => {
  const { connect } = renderAction([ALIAS], false)
  await folder(ALIAS)
  expect(connect).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button', { name: managerEn.addHost })).toBeNull()
})
