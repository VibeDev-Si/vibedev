/** Semantic content for the Web-localized optional Desktop status indicator. */
import type { DesktopUpdateFailureKind, DesktopUpdatePresentation, DesktopUpdateState } from './ipc.ts'
import type { DesktopMessages } from './locale.ts'

const NETWORK_FAILURE = /\b(?:ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ETIMEDOUT)\b/u

/**
 * Classify one updater failure for both native and Web-localized summaries.
 * @param state Update failure and its operation.
 * @returns Stable presentation kind without raw diagnostics.
 */
function desktopUpdateFailureKind(state: DesktopUpdateState): DesktopUpdateFailureKind {
  if (state.failedOperation === 'configuration') return 'configuration'
  if (state.failedOperation === 'install' && state.preparationFailure !== undefined) return state.preparationFailure
  if (state.failedOperation === 'download' && state.downloadFailure !== undefined) return `download-${state.downloadFailure}`
  const operation = state.failedOperation ?? 'install'
  return NETWORK_FAILURE.test(state.message ?? '') ? `${operation}-network` : operation
}

/**
 * Select user-facing error copy independently of raw updater diagnostics.
 * @param state Update failure and its operation.
 * @param messages Selected shell locale.
 * @returns Localized summary suitable for both a dialog and a tooltip.
 */
export function desktopUpdateErrorSummary(state: DesktopUpdateState, messages: DesktopMessages): string {
  const kind = desktopUpdateFailureKind(state)
  const summaries: Readonly<Record<DesktopUpdateFailureKind, string>> = {
    configuration: messages.updateConfigurationFailed,
    check: messages.updateCheckFailed,
    'check-network': messages.updateCheckNetworkFailed,
    download: messages.updateDownloadFailed,
    'download-space': messages.updateDownloadSpaceFailed,
    'download-permission': messages.updateDownloadPermissionFailed,
    'download-busy': messages.updateDownloadBusyFailed,
    'download-network': messages.updateDownloadNetworkFailed,
    install: messages.updateInstallFailed,
    'install-network': messages.updateInstallNetworkFailed,
    'stop-failed': messages.updateStopFailed,
    'tasks-changed': messages.updateTasksChanged,
    'tasks-unavailable': messages.updateTasksUnavailable,
    'fullscreen-timeout': messages.updateFullscreenTimeout,
  }
  return summaries[kind]
}

/**
 * VibeDev fork: where a build without an update feed sends the user for a release — the fixed installer the website
 * offers (desktop-publisher's `desktopWebsiteInstallerUrl`; for Linux x64 the fixed AppImage `publish-release.ts --latest`
 * writes), or the website where no installer is published.
 * @param platform - Running platform.
 * @param arch - Running architecture.
 * @returns Public HTTPS download address.
 */
export function desktopLatestInstallerUrl(platform: NodeJS.Platform, arch: string): string {
  const origin = 'https://download.vibedev.studio/desktop/'
  if (platform === 'win32') return `${origin}vibedev-latest-windows-x64.exe`
  if (platform === 'darwin') return `${origin}vibedev-latest-macos-${arch === 'arm64' ? 'arm64' : 'x64'}.dmg`
  if (platform === 'linux' && arch === 'x64') return `${origin}vibedev-latest-linux-x64.AppImage`
  return 'https://vibedev.studio/'
}

/**
 * @param state - Main-process updater state.
 * @returns Semantic status without localized copy, diagnostics, or installation controls.
 */
export function presentDesktopUpdate(state: DesktopUpdateState): DesktopUpdatePresentation {
  return {
    phase: state.phase,
    ...(state.version === undefined ? {} : { version: state.version }),
    ...(state.percent === undefined ? {} : { percent: Math.floor(state.percent) }),
    ...(state.phase === 'error' ? { failure: desktopUpdateFailureKind(state) } : {}),
  }
}
