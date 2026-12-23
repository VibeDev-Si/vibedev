import type { DesktopFileActions } from '@deepseek-ai/dsh-client-ui-file-actions/types'
/** Typed preload operations exposed only by the Electron shell. */

export type { DesktopChannelState, DesktopChannelChangeResult } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import type { DesktopChannelBridge, DesktopChannelState } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import type { DesktopKeyboardApi, DesktopShortcutsApi } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { IpcMainInvokeEvent } from 'electron'
import type { DesktopBrowserBridge, DesktopBrowserLeaseId } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { DesktopFileDrag } from '@deepseek-ai/dsh-util-file-drag'
import type { SharedTextureClientExport } from '@deepseek-ai/dsh-shared-texture/types'

/** IPC channel names kept private to the desktop application bundle. */
export const DESKTOP_IPC = {
  fileSave: 'dsh-desktop:file-save',
  clipboardImageRead: 'dsh-desktop:clipboard-image-read',
  shortcutsInput: 'dsh-desktop:shortcuts-input',
  shortcutsCloseWindow: 'dsh-desktop:shortcuts-close-window',
  shortcutsGet: 'dsh-desktop:shortcuts-get',
  shortcutsEdit: 'dsh-desktop:shortcuts-edit',
  shortcutsChanged: 'dsh-desktop:shortcuts-changed',
  shortcutsRecording: 'dsh-desktop:shortcuts-recording',
  boot: 'dsh-desktop:boot',
  enterWorkspace: 'dsh-desktop:enter-workspace',
  onboardingActive: 'dsh-desktop:onboarding-active',
  onboardingApiKey: 'dsh-desktop:onboarding-api-key',
  bootFailed: 'dsh-desktop:boot-failed',
  browserAcquire: 'dsh-desktop:browser-acquire',
  browserRelease: 'dsh-desktop:browser-release',
  browserOpenRequested: 'dsh-desktop:browser-open-requested',
  messagesConfig: 'dsh-desktop:messages-config',
  messagesAccountState: 'dsh-desktop:messages-account-state',
  messagesAcquire: 'dsh-desktop:messages-acquire',
  messagesRelease: 'dsh-desktop:messages-release',
  messagesContactSupport: 'dsh-desktop:messages-contact-support',
  messagesClearData: 'dsh-desktop:messages-clear-data',
  messagesAccountChanged: 'dsh-desktop:messages-account-changed',
  messagesIdentityMismatch: 'dsh-desktop:messages-identity-mismatch',
  messagesOpenRequested: 'dsh-desktop:messages-open-requested',
  /** Sent by the chat guest's preload (preload-messages-guest.ts), not by the application document. */
  /** Equals MESSAGES_NOTIFICATION_CLICKED_CHANNEL (messages-attention.ts), which the guest preload sends. */
  messagesNotificationClicked: 'dsh-desktop:messages-notification-clicked',
  /** Equals MESSAGES_NOTIFICATION_SHOWN_CHANNEL (messages-attention.ts), which the guest preload sends. */
  messagesNotificationShown: 'dsh-desktop:messages-notification-shown',
  /** Equals MESSAGES_DOCUMENT_CLICKED_CHANNEL (messages-guest-protocol.ts), which the guest preload sends. */
  messagesDocumentClicked: 'dsh-desktop:messages-document-clicked',
  /** Equals MESSAGES_LINK_CLICKED_CHANNEL (messages-guest-protocol.ts), which the guest preload sends. */
  messagesLinkClicked: 'dsh-desktop:messages-link-clicked',
  directoryPick: 'dsh-desktop:directory-pick',
  sshIdentityPick: 'vibedev:ssh-identity-pick',
  fileDragPrepare: 'dsh-desktop:file-drag-prepare',
  fileDragCancel: 'dsh-desktop:file-drag-cancel',
  fileDragStart: 'dsh-desktop:file-drag-start',
  fileDragRelease: 'dsh-desktop:file-drag-release',
  deviceInfo: 'dsh-desktop:device-info',
  localeBootstrap: 'dsh-desktop:locale-bootstrap',
  localeChanged: 'dsh-desktop:locale-changed',
  updatesChannelGet: 'dsh-desktop:updates-channel-get',
  updatesChannelSet: 'dsh-desktop:updates-channel-set',
  updatesChannelUnlock: 'dsh-desktop:updates-channel-unlock',
  updatesChannelChanged: 'dsh-desktop:updates-channel-changed',
  updatesStatus: 'dsh-desktop:updates-status',
  updatesOpen: 'dsh-desktop:updates-open',
  updatesPresentation: 'dsh-desktop:updates-presentation',
  nativeThemeSet: 'dsh-desktop:native-theme-set',
  windowFullscreen: 'dsh-desktop:window-fullscreen',
  windowsAppearance: 'dsh-desktop:windows-appearance',
  linuxMaximized: 'dsh-desktop:linux-maximized',
  linuxCaption: 'dsh-desktop:linux-caption',
  windowsMenu: 'dsh-desktop:windows-menu',
  terminalSelectAll: 'dsh-desktop:terminal-select-all',
  sharedTexture: 'dsh-desktop:shared-texture',
  sharedTextureImported: 'dsh-desktop:shared-texture-imported',
  sharedTextureReleased: 'dsh-desktop:shared-texture-released',
  // VibeDev: the owner's machines in the desktop caption (machines.ts, preload-machines.ts).
  machinesState: 'dsh-desktop:machines-state',
  machinesChanged: 'dsh-desktop:machines-changed',
  machinesOpen: 'dsh-desktop:machines-open',
  machinesReconnect: 'dsh-desktop:machines-reconnect',
  machinesConnect: 'dsh-desktop:machines-connect',
  machinesMenu: 'dsh-desktop:machines-menu',
  machinesAction: 'dsh-desktop:machines-action',
} as const

/** Desktop release update state rendered by desktop-owned UI. */
export type DesktopUpdatePreparationFailureKind = 'stop-failed' | 'tasks-unavailable' | 'fullscreen-timeout'

export interface DesktopUpdateState {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly message?: string
  /** Main-owned diagnostics without subprocess output or credentials; hidden until expanded. */
  readonly technicalDetails?: string
  readonly percent?: number
  readonly failedOperation?: 'check' | 'download' | 'install' | 'configuration'
  /** Main-owned preparation cause; UI wording is selected by the active locale. */
  readonly preparationFailure?: DesktopUpdatePreparationFailureKind
  /** Current filesystem failure, independent of previous cache cleanup attempts. */
  readonly downloadFailure?: 'space' | 'permission' | 'busy'
}

/** Classified failure copy selected by the Web locale without exposing raw updater diagnostics. */
export type DesktopUpdateFailureKind =
  | 'configuration'
  | 'check'
  | 'check-network'
  | 'download'
  | 'download-network'
  | 'download-space'
  | 'download-permission'
  | 'download-busy'
  | 'install'
  | 'install-network'
  | 'stop-failed'
  | 'tasks-unavailable'
  | 'fullscreen-timeout'

/** Semantic status content; actions open main-process confirmation dialogs only. */
export interface DesktopUpdatePresentation {
  readonly phase: DesktopUpdateState['phase']
  readonly version?: string
  readonly percent?: number
  readonly failure?: DesktopUpdateFailureKind
  readonly configurationError?: DesktopChannelState['error']
}

/** VibeDev: preload argument of a primary window whose build configures a Messages deployment. */
export const DESKTOP_MESSAGES_ARGUMENT = '--dsh-desktop-messages'

/** VibeDev: the chat site the Messages plugin opens, from the build's deployment. */
export interface DesktopMessagesConfig {
  readonly chatUrl: string
  readonly communityRoomAlias?: string
  /**
   * Whether the deployment configures a support endpoint, so that `contactSupport()` can open a support room. This
   * desktop always reports it; it is optional because desktops before it omit it, which plugins treat as available.
   */
  readonly supportAvailable?: boolean
}

/** VibeDev: `signedIn` is absent while the account state is unknown; an open chat stays open then. */
export interface DesktopMessagesAccountState {
  readonly signedIn?: boolean
}

/** VibeDev: one Element guest reservation for the signed-in VibeDev account. */
export interface DesktopMessagesReservation {
  /** Main-issued lease; the guest's first document is `about:blank#<lease>`. */
  readonly lease: DesktopBrowserLeaseId
  /** Persistent partition of this VibeDev account. */
  readonly partition: string
  readonly chatUrl: string
}

/** VibeDev: why the desktop asks the Messages plugin to show the chat. */
export interface DesktopMessagesOpenRequest {
  /** The person clicked one of the chat's system notifications; Element itself opens the room. */
  readonly reason: 'notification'
}

/** VibeDev: outcome of opening the account's support room. */
export interface DesktopMessagesSupportResult {
  readonly status: 'ready' | 'pending' | 'sign-in' | 'unavailable' | 'failed'
}

/**
 * VibeDev: native Messages operations (bridge version 2), present only when the build configures a Messages
 * deployment. Every operation is answered by the main process for the primary application frame only. An added
 * optional member keeps the version; only a change that breaks existing plugins raises it, since plugins that know only
 * version 2 would otherwise stop using the native chat.
 */
export interface DesktopMessagesBridge {
  readonly version: 2
  /** @returns the chat site of this build's deployment, and whether it offers a support room. */
  getConfig(): Promise<DesktopMessagesConfig>
  /** @returns the VibeDev account state after a fresh read. */
  getAccountState(): Promise<DesktopMessagesAccountState>
  /** @returns a guest reservation; rejects with localized text while no VibeDev account is known to be signed in. */
  acquire(): Promise<DesktopMessagesReservation>
  /** @param lease - the caller's reservation. @returns after its guest has been destroyed. */
  release(lease: DesktopBrowserLeaseId): Promise<void>
  /** @param lease - the reservation whose chat opens the support room. @returns the outcome. */
  contactSupport(lease: DesktopBrowserLeaseId): Promise<DesktopMessagesSupportResult>
  /** @returns whether the person confirmed and the chat session and partition of the current account were cleared. */
  clearData(): Promise<{ readonly cleared: boolean }>
  /** @param listener - called when the known VibeDev account changes. @returns unsubscribe callback. */
  onAccountChanged(listener: () => void): () => void
  /** @param listener - receives a lease whose chat signed in as another Matrix user. @returns unsubscribe callback. */
  onIdentityMismatch(listener: (lease: DesktopBrowserLeaseId) => void): () => void
  /**
   * Added after version 2 shipped; plugins test `typeof bridge.onOpenRequest === 'function'`. Called after the desktop
   * brought its window forward because the person clicked a notification of the chat; the plugin shows the chat.
   * @param listener - receives the request. @returns unsubscribe callback.
   */
  onOpenRequest(listener: (request: DesktopMessagesOpenRequest) => void): () => void
}

/** Product documents cannot supply update versions, package URLs, or installation authorization. */
export interface DshDesktopProductApi {
  readonly fileActions: DesktopFileActions
  readonly protocolVersion: 1
  readonly browser: DesktopBrowserBridge
  /** VibeDev fork: present only when the build configures a Messages deployment. */
  readonly messages?: DesktopMessagesBridge
  readonly fileDrag: DesktopFileDrag
  readonly keyboard: DesktopKeyboardApi
  readonly shortcuts: DesktopShortcutsApi
  /**
   * Local machine description for the feedback questionnaire.
   * @returns `name=value` fields separated by `; `, with no hostname, user name, or serial number.
   */
  deviceInfo(): Promise<string>
  /** @returns the selected file's local path, never its key material, or null on cancellation. */
  pickSshIdentity(): Promise<string | null>
  /**
   * Textures the Desktop Host presents in this window; see {@link SharedTextureClientExport}. Desktop-internal: frame
   * forwarding consumes it for the document's whole life, so plugins use frame forwarding instead.
   */
  readonly textures: SharedTextureClientExport
  readonly updates: {
    readonly channels: DesktopChannelBridge
    status(): Promise<DesktopUpdatePresentation>
    open(): Promise<void>
    subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
  }
}

/** Scheme of Desktop-owned application documents. */
export const SCHEME = 'dsh-app'

/**
 * Reject IPC outside the allowed Desktop document origins.
 * @param event - IPC caller whose frame URL supplies the origin.
 * @param hostnames - Desktop document hosts allowed for this operation.
 */
export function assertDesktopSender(event: IpcMainInvokeEvent, hostnames: readonly string[]): void {
  const senderFrame = event.senderFrame
  if (senderFrame === null) throw new Error('dsh desktop: rejected IPC without a sender frame')
  const url = new URL(senderFrame.url)
  if (url.protocol !== `${SCHEME}:` || !hostnames.includes(url.hostname)) {
    throw new Error('dsh desktop: rejected IPC from an unowned renderer')
  }
}
