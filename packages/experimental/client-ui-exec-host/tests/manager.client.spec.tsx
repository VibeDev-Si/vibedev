// @vitest-environment jsdom
/** User-visible SSH management flows with stubbed Host actions and real settings primitives. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SshManager, type ManagerActions, type SshManagerProps } from '../src/client/manager/Manager.tsx'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/manager/locales.ts'
import type { SshHostCheck, SshHostDraft, SshHostRow } from '../src/types.ts'

afterEach(cleanup)

const draft: SshHostDraft = {
  name: 'Café build', hostname: 'dev.example.test', user: 'alex', auth: 'key', identityFile: '/local/keys/id_dev',
  directory: '/srv/alpha-project', port: 2222,
}
const host: SshHostRow = { displayName: draft.name, handle: 'managed-1', source: 'managed', revision: 'v1', draft }
const alias: SshHostRow = { displayName: 'ops', handle: 'ops', source: 'openssh', revision: '', draft: null }
const verified: SshHostCheck = {
  kind: 'verified', platform: 'linux', directory: '/srv/work', writable: true, sandbox: true, search: false,
}
const trust: SshHostCheck = {
  kind: 'trust', hostname: '2001:db8::1', port: 2222, keys: [
    { type: 'ssh-ed25519', fingerprint: `SHA256:${'A'.repeat(43)}` },
    { type: 'ecdsa-sha2-nistp256', fingerprint: `SHA256:${'B'.repeat(43)}` },
  ],
}

function setup(options: { rows?: readonly SshHostRow[]; initialAdd?: boolean; dictionary?: typeof en; list?: ManagerActions['list'] } = {}) {
  const dictionary: Record<string, string> = options.dictionary ?? en
  const t: SshManagerProps['t'] = (key, params) => (dictionary[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name]))
  const manager = {
    list: vi.fn<ManagerActions['list']>(options.list ?? (async () => options.rows ?? [host, alias])),
    save: vi.fn<ManagerActions['save']>(async value => ({ ...host, handle: 'new', revision: 'v2', displayName: value.name, draft: value })),
    remove: vi.fn<ManagerActions['remove']>(async () => {}),
    keyFile: vi.fn<ManagerActions['keyFile']>(async () => '/home/dev/My Keys/id_work'),
    test: vi.fn<ManagerActions['test']>(async () => verified),
    start: vi.fn<ManagerActions['start']>(async () => {}),
  }
  const close = vi.fn()
  const view = render(<SshManager manager={manager} t={t} initialAdd={options.initialAdd ?? false} close={close} />)
  return { ...manager, close, ...view }
}

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string | RegExp) => fireEvent.click(button(name))
const input = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name })
const change = (name: string, value: string) => fireEvent.change(input(name), { target: { value } })
const dialog = (name: string) => screen.findByRole('dialog', { name })
const search = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } })
const escape = () => fireEvent.keyDown(document, { key: 'Escape' })

it('distinguishes the first load, an empty list and a retryable read failure, without revealing raw errors', async () => {
  const request = Promise.withResolvers<readonly SshHostRow[]>()
  const page = setup({ list: () => request.promise })
  expect(screen.getByRole('status', { name: en.loading })).toBeTruthy()
  expect(screen.queryByText(en.emptyTitle)).toBeNull()
  await act(async () => { request.reject(Object.assign(new Error('raw private details'), { issue: 'storage' })) })
  expect(screen.getByRole('alert').textContent).toContain(en.storage)
  expect(screen.queryByText(/raw private details/)).toBeNull()
  page.list.mockResolvedValueOnce([])
  click(en.retry)
  await screen.findByText(en.emptyTitle)
  expect(screen.queryByRole('searchbox')).toBeNull()
  click(en.addHost)
  await dialog(en.addHost)
  expect(button(en.save).disabled).toBe(true)
  expect(button(en.saveAndUse).disabled).toBe(true)
  expect(button(en.test).disabled).toBe(true)
  fireEvent.submit(input(en.name).form as HTMLFormElement)
  expect(page.save).not.toHaveBeenCalled()
  escape()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('keeps aliases read-only, ranks matching names across sources and searches paths as substrings only', async () => {
  const first = { ...alias, handle: 'ops-cafe', displayName: 'ops-cafe' }
  const page = setup({ rows: [first, host] })
  await screen.findByText(host.displayName)
  expect(screen.getByText(en.readOnly)).toBeTruthy()
  expect(screen.getByText(en.configHint)).toBeTruthy()
  const system = within(screen.getByRole('list', { name: en.openssh }))
  expect(system.queryByRole('button', { name: /Edit|Delete/ })).toBeNull()
  expect(system.getByRole('button', { name: /Test connection/ })).toBeTruthy()
  expect(system.getByRole('button', { name: /Use in new session/ })).toBeTruthy()
  search('ＣＡＦＥ')
  expect(screen.getAllByRole('listitem')[0]?.textContent).toContain(host.displayName)
  search('cfe alex /srv/alpha')
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  search('apjt')
  expect(screen.getByRole('status').textContent).toContain(en.noMatches)
  click(en.clearSearch)
  search('2222')
  expect(screen.queryByText(first.displayName)).toBeNull()
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape', isComposing: true })
  expect(screen.queryByText(first.displayName)).toBeNull()
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
  expect(screen.getByText(first.displayName)).toBeTruthy()
  page.list.mockRejectedValueOnce(new Error('untrusted text'))
  click(en.refresh)
  expect((await screen.findByRole('alert')).textContent).toContain(en.unknown)
  expect(screen.getByText(host.displayName)).toBeTruthy()
})

it('validates typed values, preserves the key draft across tabs, and sends no key path for SSH agent', async () => {
  const page = setup({ initialAdd: true, dictionary: zh, rows: [] })
  await dialog(zh.addHost)
  expect(input(zh.port).value).toBe('22')
  fireEvent.blur(input(zh.name))
  expect(screen.getByText(zh.invalidName)).toBeTruthy()
  change(zh.name, '研发 主机')
  change(zh.host, 'alex@dev.test:22')
  change(zh.user, '-user')
  change(zh.port, '0')
  change(zh.workdir, '/srv/../etc')
  for (const message of [zh.invalidHost, zh.invalidUser, zh.invalidPort, zh.invalidDirectory]) {
    expect(screen.getByText(message)).toBeTruthy()
  }
  for (const value of ['65536', '1.2', '1e3', '']) {
    change(zh.port, value)
    expect(button(zh.save).disabled).toBe(true)
  }
  change(zh.host, '2001:db8::1')
  change(zh.user, 'alice')
  change(zh.port, '65535')
  change(zh.workdir, 'D:\\资料\\projects')
  fireEvent.keyDown(screen.getByRole('tab', { name: zh.byAgent }), { key: 'ArrowRight' })
  expect(button(zh.test).disabled).toBe(true)
  for (const path of ['id.key', '/key/../id', '/key/secret*', '//share/id', '-----BEGIN PRIVATE KEY-----']) {
    change(zh.keyPath, path)
    expect(screen.getByText(zh.invalidKey)).toBeTruthy()
    expect(button(zh.save).disabled).toBe(true)
  }
  expect(input(zh.keyPath).value).toBe('')
  click(zh.browse)
  await waitFor(() => { expect(input(zh.keyPath).value).toBe('/home/dev/My Keys/id_work') })
  expect(button(zh.test).disabled).toBe(false)
  fireEvent.click(screen.getByRole('tab', { name: zh.byAgent }))
  fireEvent.click(screen.getByRole('tab', { name: zh.byKey }))
  expect(input(zh.keyPath).value).toBe('/home/dev/My Keys/id_work')
  fireEvent.click(screen.getByRole('tab', { name: zh.byAgent }))
  click(zh.save)
  await screen.findByText('研发 主机')
  expect(page.save).toHaveBeenCalledWith({
    name: '研发 主机', hostname: '2001:db8::1', port: 65535, user: 'alice', auth: 'agent', identityFile: '', directory: 'D:\\资料\\projects',
  }, null)
  expect(screen.getByText('alice@[2001:db8::1]:65535')).toBeTruthy()
  expect(page.test).not.toHaveBeenCalled()
  expect(page.close).not.toHaveBeenCalled()
})

it('preserves edits across file cancellation and write errors, and replaces only the committed revision', async () => {
  const page = setup()
  await screen.findByText(host.displayName)
  const trigger = button('Edit: Café build')
  trigger.focus()
  fireEvent.click(trigger)
  await dialog(en.editHost)
  page.keyFile.mockResolvedValueOnce(null)
  click(en.browse)
  await waitFor(() => { expect(button(en.browse).disabled).toBe(false) })
  expect(input(en.keyPath).value).toBe(draft.identityFile)
  page.keyFile.mockRejectedValueOnce({ issue: 'key' })
  click(en.browse)
  await screen.findByText(en.browseFailed)
  change(en.name, 'Renamed')
  page.save.mockRejectedValueOnce({ issue: 'conflict' })
  click(en.saveAndUse)
  await screen.findByText(en.saveFailed)
  expect(screen.getByRole('alert').textContent).toContain(en.conflict)
  expect(input(en.name).value).toBe('Renamed')
  expect(page.start).not.toHaveBeenCalled()
  expect(page.test).not.toHaveBeenCalled()
  click(en.save)
  await screen.findByText('Renamed')
  expect(page.save).toHaveBeenLastCalledWith({ ...draft, name: 'Renamed' }, host)
  expect(screen.getByText(alias.displayName)).toBeTruthy()
  expect(screen.queryByText(host.displayName)).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('keeps a failed deletion visible and restores keyboard focus after cancelling confirmation', async () => {
  const page = setup()
  await screen.findByText(host.displayName)
  const trigger = button('Delete: Café build')
  trigger.focus()
  fireEvent.click(trigger)
  await dialog(en.removeTitle)
  expect(document.activeElement).toBe(button(en.cancel))
  escape()
  expect(document.activeElement).toBe(trigger)
  expect(page.remove).not.toHaveBeenCalled()
  fireEvent.click(trigger)
  page.remove.mockRejectedValueOnce({ issue: 'storage' })
  click(en.remove)
  await screen.findByText(en.removeFailed)
  expect(screen.getAllByText(host.displayName)).toHaveLength(2)
  click(en.remove)
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  expect(page.remove).toHaveBeenCalledWith(host)
  expect(screen.queryByText(host.displayName)).toBeNull()
  expect(screen.getByText(alias.displayName)).toBeTruthy()
})

it('requires an explicit fingerprint choice and confirmation before testing a draft, then invalidates its result on edit', async () => {
  const page = setup()
  await screen.findByText(host.displayName)
  click('Edit: Café build')
  change(en.workdir, '/different')
  page.test.mockResolvedValueOnce(trust)
  click(en.test)
  await dialog(en.trustTitle)
  const target = { kind: 'draft', draft: { ...draft, directory: '/different' } }
  expect(page.test).toHaveBeenCalledWith(target, null, expect.any(AbortSignal))
  expect(screen.getByText('[2001:db8::1]:2222')).toBeTruthy()
  expect(screen.getAllByRole<HTMLInputElement>('radio').every(radio => !radio.checked)).toBe(true)
  expect(button(en.trust).disabled).toBe(true)
  fireEvent.click(screen.getByRole('radio', { name: /ecdsa/ }))
  expect(page.test).toHaveBeenCalledTimes(1)
  click(en.trust)
  await screen.findByText(verified.directory)
  expect(page.test).toHaveBeenLastCalledWith(target, trust.keys[1]?.fingerprint, expect.any(AbortSignal))
  expect(screen.getByText(en.writable)).toBeTruthy()
  expect(screen.getByText(en.available)).toBeTruthy()
  expect(screen.getByText(en.unavailable)).toBeTruthy()
  expect(page.save).not.toHaveBeenCalled()
  expect(page.start).not.toHaveBeenCalled()
  escape()
  expect(input(en.workdir).value).toBe('/different')
  expect(screen.getByRole('status').textContent).toContain(en.passed)
  change(en.workdir, '/changed')
  expect(screen.queryByRole('status')).toBeNull()
})

it('saves before checking a new session, and opens it only after trust and a verified remote directory', async () => {
  const page = setup({ rows: [], initialAdd: true })
  await dialog(en.addHost)
  change(en.name, 'New host')
  change(en.host, 'dev.test')
  change(en.user, 'alex')
  page.test.mockResolvedValueOnce(trust)
  click(en.saveAndUse)
  await dialog(en.trustTitle)
  const target = { kind: 'saved', handle: 'new', revision: 'v2' }
  expect(page.test).toHaveBeenCalledWith(target, null, expect.any(AbortSignal))
  expect(page.start).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('radio', { name: /ssh-ed25519/ }))
  click(en.trust)
  await waitFor(() => { expect(page.close).toHaveBeenCalledOnce() })
  expect(page.test).toHaveBeenLastCalledWith(target, trust.keys[0]?.fingerprint, expect.any(AbortSignal))
  expect(page.start).toHaveBeenCalledWith(expect.objectContaining({ displayName: 'New host', handle: 'new' }),
    verified.directory, expect.any(AbortSignal))
  expect(screen.getByText('New host')).toBeTruthy()
})

it('never offers trust or starts a session when the host key changes, even after another challenge', async () => {
  const page = setup()
  await screen.findByText(host.displayName)
  page.test.mockResolvedValueOnce({ kind: 'failed', issue: 'changed' })
  click('Use in new session: Café build')
  await screen.findByText(en.changed)
  expect(screen.queryByRole('button', { name: en.trust })).toBeNull()
  expect(screen.queryByRole('button', { name: en.retry })).toBeNull()
  escape()
  page.test.mockResolvedValueOnce(trust).mockResolvedValueOnce(trust)
  click('Use in new session: Café build')
  await dialog(en.trustTitle)
  fireEvent.click(screen.getByRole('radio', { name: /ecdsa/ }))
  click(en.trust)
  await screen.findByText(en.changed)
  expect(page.start).not.toHaveBeenCalled()
  expect(page.close).not.toHaveBeenCalled()
})

it('tests a read-only alias, shows recovery and the last result, and rechecks before each new session attempt', async () => {
  const page = setup()
  await screen.findByText(alias.displayName)
  page.test.mockRejectedValueOnce({ issue: 'network' })
  click('Test connection: ops')
  await screen.findByText(en.network)
  click(en.retry)
  await screen.findByText(verified.directory)
  expect(page.test).toHaveBeenCalledWith({ kind: 'saved', handle: alias.handle, revision: '' }, null, expect.any(AbortSignal))
  escape()
  click('View last test result: ops')
  expect(page.test).toHaveBeenCalledTimes(2)
  page.start.mockRejectedValueOnce({ issue: 'missing' })
  click(en.use)
  await screen.findByText(en.startFailed)
  expect(screen.getByRole('alert').textContent).toContain(en.missing)
  expect(page.close).not.toHaveBeenCalled()
  click(en.retry)
  await waitFor(() => { expect(page.close).toHaveBeenCalledOnce() })
  expect(page.test).toHaveBeenCalledTimes(4)
  expect(page.start).toHaveBeenCalledWith(alias, verified.directory, expect.any(AbortSignal))
})

it('aborts on cancel and unmount, and ignores a late success from the previous attempt', async () => {
  const page = setup()
  await screen.findByText(host.displayName)
  const old = Promise.withResolvers<SshHostCheck>()
  const current = Promise.withResolvers<SshHostCheck>()
  page.test.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
  click('Use in new session: Café build')
  expect(screen.getByText(en.testing)).toBeTruthy()
  click(en.cancelTest)
  expect(page.test.mock.calls[0]?.[2].aborted).toBe(true)
  expect(screen.getByText(/Cancelled ·/)).toBeTruthy()
  click('View last test result: Café build')
  expect(screen.getByText(en.cancelled)).toBeTruthy()
  click(en.done)
  click('Use in new session: ops')
  await act(async () => { old.resolve(verified) })
  expect(page.start).not.toHaveBeenCalled()
  expect(screen.getByText(en.testing)).toBeTruthy()
  page.unmount()
  expect(page.test.mock.calls[1]?.[2].aborted).toBe(true)
  await act(async () => { current.resolve(verified) })
  expect(page.start).not.toHaveBeenCalled()
})

it('dismisses an unapproved fingerprint without connecting, and does not reuse results for a new revision', async () => {
  const page = setup()
  await screen.findByText(host.displayName)
  page.test.mockResolvedValueOnce(trust)
  click('Use in new session: Café build')
  await dialog(en.trustTitle)
  fireEvent.click(screen.getByRole('radio', { name: /ecdsa/ }))
  click(en.cancel)
  expect(page.test).toHaveBeenCalledOnce()
  expect(page.start).not.toHaveBeenCalled()
  page.list.mockResolvedValueOnce([{ ...host, revision: 'updated' }])
  click(en.refresh)
  await waitFor(() => { expect(screen.queryByRole('button', { name: /View last test/ })).toBeNull() })
  expect(screen.getByText(en.notTested)).toBeTruthy()
})

it('keeps a single fingerprint unchecked and focuses Cancel, even when reopening the same prompt', async () => {
  const page = setup({ dictionary: zh })
  await screen.findByText(host.displayName)
  const single = { ...trust, keys: trust.keys.slice(0, 1) }
  page.test.mockResolvedValueOnce(single).mockResolvedValueOnce(single)
  click(`测试连接：${draft.name}`)
  await dialog(zh.trustTitle)
  expect(document.activeElement).toBe(button(zh.cancel))
  expect(screen.getByText(`SHA256:${'A'.repeat(43)}`)).toBeTruthy()
  const confirm = screen.getByRole<HTMLInputElement>('checkbox', { name: zh.verifiedKey })
  expect(confirm.checked).toBe(false)
  expect(button(zh.trust).disabled).toBe(true)
  fireEvent.click(confirm)
  expect(button(zh.trust).disabled).toBe(false)
  fireEvent.click(confirm)
  expect(button(zh.trust).disabled).toBe(true)
  fireEvent.click(confirm)
  escape()
  expect(page.test).toHaveBeenCalledOnce()
  click(`测试连接：${draft.name}`)
  await dialog(zh.trustTitle)
  expect(button(zh.trust).disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  click(zh.trust)
  await screen.findByText(verified.directory)
  expect(page.test).toHaveBeenLastCalledWith({ kind: 'saved', handle: host.handle, revision: host.revision },
    single.keys[0]?.fingerprint, expect.any(AbortSignal))
  expect(page.start).not.toHaveBeenCalled()
})

it('displays read-only and missing capabilities separately, and never substitutes a local path', async () => {
  const page = setup({ rows: [host] })
  await screen.findByText(host.displayName)
  const directory = '/very/' + 'long-directory/'.repeat(100)
  page.test.mockResolvedValueOnce({ ...verified, directory, platform: 'win32', writable: false, sandbox: false, search: true })
  click('Test connection: Café build')
  const result = within(await dialog(en.test))
  await result.findByText(directory)
  expect(result.getByText('Windows')).toBeTruthy()
  expect(result.getByText(en.readOnlyDir)).toBeTruthy()
  expect(result.getByText(en.available)).toBeTruthy()
  expect(result.getByText(en.unavailable)).toBeTruthy()
  page.test.mockResolvedValueOnce({ ...verified, platform: 'freebsd' })
  click(en.testAgain)
  await result.findByText(verified.directory)
  expect(result.getByText('freebsd')).toBeTruthy()
  expect(page.test).toHaveBeenCalledTimes(2)
  expect(page.start).not.toHaveBeenCalled()
  escape()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('prevents duplicate saves, preserves a committed row after a failed check, and retries without resaving', async () => {
  const page = setup({ rows: [], initialAdd: true })
  await dialog(en.addHost)
  change(en.name, draft.name)
  change(en.user, draft.user)
  change(en.host, '192.0.2.10')
  fireEvent.click(screen.getByRole('tab', { name: en.byKey }))
  change(en.keyPath, '~/.ssh/id_test')
  const saving = Promise.withResolvers<SshHostRow>()
  page.save.mockReturnValueOnce(saving.promise)
  page.test.mockResolvedValueOnce({ kind: 'failed', issue: 'protocol' })
  click(en.saveAndUse)
  expect(button(en.saving).disabled).toBe(true)
  expect(button(en.cancel).disabled).toBe(true)
  expect(button(en.test).disabled).toBe(true)
  fireEvent.submit(input(en.name).form as HTMLFormElement)
  escape()
  expect(page.save).toHaveBeenCalledOnce()
  expect(page.test).not.toHaveBeenCalled()
  await act(async () => { saving.resolve(host) })
  await screen.findByText(en.protocol)
  expect(page.start).not.toHaveBeenCalled()
  expect(screen.getByRole('listitem').textContent).toContain(host.displayName)
  const starting = Promise.withResolvers<undefined>()
  page.start.mockReturnValueOnce(starting.promise)
  click(en.retry)
  await screen.findByText(en.starting)
  escape()
  expect(page.close).not.toHaveBeenCalled()
  await act(async () => { starting.resolve(undefined) })
  expect(page.save).toHaveBeenCalledOnce()
  expect(page.start).toHaveBeenCalledWith(host, verified.directory, expect.any(AbortSignal))
  expect(page.close).toHaveBeenCalledOnce()
})

it('does not launch or check a late save after the settings visit ends', async () => {
  const page = setup()
  await screen.findByText(host.displayName)
  const saving = Promise.withResolvers<SshHostRow>()
  page.save.mockReturnValueOnce(saving.promise)
  click('Edit: Café build')
  click(en.saveAndUse)
  page.unmount()
  await act(async () => { saving.resolve(host) })
  expect(page.test).not.toHaveBeenCalled()
  expect(page.start).not.toHaveBeenCalled()
  expect(page.close).not.toHaveBeenCalled()
})

it('keeps an unchanged draft result on save and validates IP, path and name boundaries', async () => {
  const page = setup()
  await screen.findByText(host.displayName)
  click('Edit: Café build')
  for (const bad of ['a'.repeat(254), '0x7f000001', 'fe80::1%eth0', '[::1]', '999.1.2.3']) {
    change(en.host, bad)
    expect(button(en.save).disabled).toBe(true)
  }
  change(en.host, draft.hostname)
  for (const bad of [' ', 'a'.repeat(81), '\u200b']) {
    change(en.name, bad)
    expect(screen.getByText(en.invalidName)).toBeTruthy()
  }
  change(en.name, draft.name)
  for (const bad of ['relative', '~/not-absolute', '//files', '/dir/../tmp', '/dir/' + 'x'.repeat(4096)]) {
    change(en.workdir, bad)
    expect(screen.getByText(en.invalidDirectory)).toBeTruthy()
  }
  change(en.workdir, draft.directory)
  click(en.test)
  await screen.findByText(verified.directory)
  escape()
  click(en.save)
  await screen.findByRole('button', { name: 'View last test result: Café build' })
  expect(page.test).toHaveBeenCalledOnce()
  expect(page.save).toHaveBeenCalledWith(draft, host)
})

it('warns that a changed connection makes a saved host a different one, and not about its name or folder', async () => {
  setup()
  await screen.findByText(host.displayName)
  click(en.actionFor.replace('{action}', en.edit).replace('{name}', host.displayName))
  await dialog(en.editHost)
  const warning = () => screen.queryByText(en.identityHint)
  change(en.name, 'Renamed')
  change(en.workdir, '/srv/other')
  expect(warning()).toBeNull()
  for (const [field, value, saved] of [[en.host, 'other.example.test', draft.hostname], [en.port, '22', '2222'],
    [en.user, 'root', draft.user], [en.keyPath, '/local/keys/other', draft.identityFile]] as const) {
    change(field, value)
    expect(warning()).toBeTruthy()
    change(field, saved)
    expect(warning()).toBeNull()
  }
  fireEvent.click(screen.getByRole('tab', { name: en.byAgent }))
  expect(warning()).toBeTruthy()
  escape()
  click(en.addHost)
  await dialog(en.addHost)
  change(en.host, 'new.example.test')
  expect(warning()).toBeNull()
})

it('shows the same dynamic fields in every translation', () => {
  const parameters = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort()
  for (const dictionary of [zh, ja, es, fr, de, pt, ru]) {
    for (const [key, value] of Object.entries(dictionary)) {
      expect(value.trim()).not.toBe('')
      expect(parameters(value)).toEqual(parameters(en[key as keyof typeof en]))
    }
  }
})

it('keeps the confirmation open while deleting and ignores a picker failure after unmount', async () => {
  const page = setup()
  await screen.findByText(host.displayName)
  const deleting = Promise.withResolvers<undefined>()
  page.remove.mockReturnValueOnce(deleting.promise)
  click('Delete: Café build')
  click(en.remove)
  escape()
  expect(button(en.removing).disabled).toBe(true)
  await act(async () => { deleting.reject({ issue: 'conflict' }) })
  expect(screen.getByRole('alert').textContent).toContain(en.conflict)
  click(en.cancel)
  click('Edit: Café build')
  const browsing = Promise.withResolvers<string | null>()
  page.keyFile.mockReturnValueOnce(browsing.promise)
  click(en.browse)
  page.unmount()
  await act(async () => { browsing.reject({ issue: 'storage' }) })
  expect(page.save).not.toHaveBeenCalled()
})

it.each(['resolve', 'reject'])('does not close another visit on a late list or session %s', async (settlement) => {
  const loading = Promise.withResolvers<readonly SshHostRow[]>()
  const first = setup({ list: () => loading.promise })
  first.unmount()
  const page = setup()
  await screen.findByText(host.displayName)
  const starting = Promise.withResolvers<undefined>()
  page.start.mockReturnValueOnce(starting.promise)
  click('Use in new session: ops')
  await screen.findByText(en.starting)
  page.unmount()
  await act(async () => {
    if (settlement === 'resolve') {
      loading.resolve([])
      starting.resolve(undefined)
    } else {
      loading.reject({ issue: 'storage' })
      starting.reject({ issue: 'network' })
    }
  })
  expect(first.close).not.toHaveBeenCalled()
  expect(page.close).not.toHaveBeenCalled()
})
