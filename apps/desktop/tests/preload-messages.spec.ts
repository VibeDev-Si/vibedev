// @vitest-environment jsdom
/** VibeDev: the native Messages bridge exists only in builds with a deployment and forwards only its own channels. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DESKTOP_IPC, DESKTOP_MESSAGES_ARGUMENT, type DshDesktopProductApi } from '../src/ipc.ts'

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), off: vi.fn(), send: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
  sharedTexture: { subtle: { finishTransferSharedTexture: vi.fn() } },
}))
vi.mock('electron', () => electron)
vi.mock('../src/preload-platform.ts', () => ({ markDocumentPlatform: vi.fn(), syncWindowFullscreen: vi.fn() }))
vi.mock('../src/preload-theme.ts', () => ({ syncNativeTheme: vi.fn() }))
vi.mock('../src/preload-windows.ts', () => ({ syncWindowsAppearance: vi.fn() }))
vi.mock('../src/preload-macos.ts', () => ({ syncMacMachineCaption: vi.fn() }))
vi.mock('../src/preload-mandatory-overlay.ts', () => ({ installMandatoryUpdateOverlay: vi.fn() }))

beforeEach(() => {
  vi.stubGlobal('location', new URL('dsh-app://app/'))
  // The application preload cancels about:blank navigations through the Navigation API (dsh 0.2.3-alpha.3).
  vi.stubGlobal('navigation', new EventTarget())
})
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); vi.resetModules() })

async function productApi(argv: readonly string[]): Promise<DshDesktopProductApi> {
  vi.stubGlobal('process', { ...process, isMainFrame: true, argv: [...process.argv, ...argv] })
  await import('../src/preload-app.ts')
  return electron.contextBridge.exposeInMainWorld.mock.calls.find(([name]) => name === 'dshDesktop')?.[1] as DshDesktopProductApi
}

it('offers no Messages bridge without the main-process argument', async () => {
  expect(await productApi([])).not.toHaveProperty('messages')
})

it('forwards every bridge operation to its own channel', async () => {
  const messages = (await productApi([DESKTOP_MESSAGES_ARGUMENT])).messages!
  expect(messages.version).toBe(2)
  await messages.getConfig()
  await messages.getAccountState()
  await messages.acquire()
  await messages.release('lease' as Parameters<typeof messages.release>[0])
  await messages.contactSupport('lease' as Parameters<typeof messages.contactSupport>[0])
  await messages.clearData()
  expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
    [DESKTOP_IPC.messagesConfig], [DESKTOP_IPC.messagesAccountState], [DESKTOP_IPC.messagesAcquire],
    [DESKTOP_IPC.messagesRelease, 'lease'], [DESKTOP_IPC.messagesContactSupport, 'lease'], [DESKTOP_IPC.messagesClearData],
  ])
})

it('rejects with the shell message instead of Electron\'s remote-method wrapper', async () => {
  const messages = (await productApi([DESKTOP_MESSAGES_ARGUMENT])).messages!
  electron.ipcRenderer.invoke.mockRejectedValueOnce(
    new Error(`Error invoking remote method '${DESKTOP_IPC.messagesAcquire}': Error: Sign in to VibeDev to use Messages.`))
  await expect(messages.acquire()).rejects.toThrow(/^Sign in to VibeDev to use Messages\.$/u)
  electron.ipcRenderer.invoke.mockRejectedValueOnce(new Error('channel closed'))
  await expect(messages.getAccountState()).rejects.toThrow(/^channel closed$/u)
})

it('delivers account changes and identity mismatches until unsubscribed', async () => {
  const messages = (await productApi([DESKTOP_MESSAGES_ARGUMENT])).messages!
  const changed = vi.fn()
  const mismatch = vi.fn()
  const stopChanged = messages.onAccountChanged(changed)
  const stopMismatch = messages.onIdentityMismatch(mismatch)
  const handler = (channel: string) =>
    electron.ipcRenderer.on.mock.calls.find(([name]) => name === channel)?.[1] as (event: unknown, ...args: unknown[]) => void
  handler(DESKTOP_IPC.messagesAccountChanged)({})
  handler(DESKTOP_IPC.messagesIdentityMismatch)({}, 'lease-1')
  handler(DESKTOP_IPC.messagesIdentityMismatch)({}, 42)
  expect(changed).toHaveBeenCalledOnce()
  expect(mismatch).toHaveBeenCalledExactlyOnceWith('lease-1')
  stopChanged()
  stopMismatch()
  expect(electron.ipcRenderer.off).toHaveBeenCalledWith(DESKTOP_IPC.messagesAccountChanged, handler(DESKTOP_IPC.messagesAccountChanged))
  expect(electron.ipcRenderer.off).toHaveBeenCalledWith(DESKTOP_IPC.messagesIdentityMismatch, handler(DESKTOP_IPC.messagesIdentityMismatch))
})

it('keeps reporting version 2, which every published Messages plugin recognizes', async () => {
  const messages = (await productApi([DESKTOP_MESSAGES_ARGUMENT])).messages!
  // Plugins up to 0.2.1 accept only version 2 and fall back to the sidebar browser otherwise; added optional members
  // such as onOpenRequest keep the version.
  expect(messages.version).toBe(2)
  expect(typeof messages.onOpenRequest).toBe('function')
})

it('delivers requests to show the chat until unsubscribed, and nothing it does not know', async () => {
  const messages = (await productApi([DESKTOP_MESSAGES_ARGUMENT])).messages!
  const open = vi.fn()
  const stop = messages.onOpenRequest(open)
  const handler = electron.ipcRenderer.on.mock.calls.find(([name]) => name === DESKTOP_IPC.messagesOpenRequested)?.[1] as
    (event: unknown, ...args: unknown[]) => void
  handler({}, { reason: 'notification', extra: 'dropped' })
  handler({}, { reason: 'other' })
  handler({}, null)
  expect(open.mock.calls).toEqual([[{ reason: 'notification' }]])
  stop()
  expect(electron.ipcRenderer.off).toHaveBeenCalledWith(DESKTOP_IPC.messagesOpenRequested, handler)
})

it('keeps the bridge away from documents other than the application main frame', async () => {
  vi.stubGlobal('location', new URL('https://chat.example.org/'))
  expect(await productApi([DESKTOP_MESSAGES_ARGUMENT])).toEqual({ protocolVersion: 1 })
})
