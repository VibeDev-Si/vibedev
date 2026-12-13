/**
 * VibeDev fork (FORK-DELTA.md): the device list as the Desktop window's own settings section.
 *
 * The Desktop Host listens on loopback only, so the window has no QR login, login link or pairing approval to offer.
 * It still manages the devices signed in to this computer: the directory gets a section of its own, titled for what it
 * lists, and sign-out results keep their shell toast.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { DeviceOperationsFace } from './device-operations.ts'
import { DeviceSection } from './DeviceSection.tsx'
import { en, zh, ja, es, fr, de, ru, pt, type DesktopDevicesLocaleKey } from './desktop-locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Title of the Desktop window's device section. */
    desktopDevices: DesktopDevicesLocaleKey
  }
}

/**
 * Register the device directory as the Desktop window's settings section, in place of the Remote connection panel.
 * @param scope - Remote connection scope holding Device Hub directory access.
 * @param face - sign-out state and actions the directory shares with the result toast.
 * @returns a generator of registrations owned by the current directory scope.
 * @yields disposers for the section title dictionaries and the section, released when directory access ends.
 */
export function* desktopDevices(scope: Context, face: DeviceOperationsFace): Generator<() => void, void, void> {
  yield scope.locale.register('desktopDevices', { en, zh, ja, es, fr, de, ru, pt })
  const t = scope.locale.bind('desktopDevices')
  yield scope.slots.inject('settings.section', () => scope.slots.register({
    name: 'settings.section', id: 'remote-connection', order: 25, label: () => t('title'), locale: 'remoteDevices',
    inject: () => ({ ...face, hooks: { ...face.hooks, locale: scope.locale } }),
  }, DeviceSection))
}
