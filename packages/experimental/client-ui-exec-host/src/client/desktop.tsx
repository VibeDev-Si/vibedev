/** Bridge SSH settings to the local Desktop shell, the generated Remote, and the workspace of a verified directory. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { IconTerminalOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SettingsSectionOwnerProps, SettingsSectionIconOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { SshHostIssue } from '../types.ts'
import type { HostManagement } from './AddRemoteWorkspace.tsx'
import { SshManager, type ManagerActions } from './manager/Manager.tsx'
import { NS, zh, en, ja, es, fr, de, ru, pt, type Copy } from './manager/locales.ts'

const SECTION = 'ssh-hosts'

class SettingsFailure extends HarnessError {
  constructor(readonly issue: SshHostIssue) { super(`SSH settings: ${issue}`, 'SSH_SETTINGS_FAILURE') }
}

function valueOf<T>(result: RemoteResult<T>): T {
  if (result.ok) return result.value
  if (result.error.code === 'sshManager/failed') throw new SettingsFailure(result.error.details.issue)
  if (result.error.code === 'execHostOption/unknown-host') throw new SettingsFailure('missing')
  if (result.error.code === 'execHostOption/not-a-directory') throw new SettingsFailure('directory')
  if (result.error.code === 'execHostOption/unavailable') throw new SettingsFailure('network')
  if (result.error.code === 'execHostOption/workspace-failed') throw new SettingsFailure('storage')
  throw new SettingsFailure('unknown')
}

function Section({ manager, initialAction, close, t }: SettingsSectionOwnerProps & Copy & { manager: ManagerActions }) {
  return <SshManager manager={manager} initialAdd={initialAction === 'add'} close={close} t={t} />
}

function SectionIcon({ size }: SettingsSectionIconOwnerProps) {
  return <IconTerminalOutlineMedium size={size} />
}

/**
 * Add the verified directory as a workspace, or find the one added before, and open a new Session in it, as the
 * sidebar's add-folder action does.
 * @param ctx - browser owner of the local profile.
 * @param handle - verified registration.
 * @param directory - canonical remote working directory.
 * @param signal - abort the remaining steps when the settings visit or the plugin ends.
 */
async function start(ctx: Context, handle: string, directory: string, signal: AbortSignal): Promise<void> {
  const workspaces = ctx.get('workspaces')
  const navigation = ctx.get('uiWorkspace')
  if (!workspaces || !navigation) throw new SettingsFailure('denied')
  const { path } = valueOf(await ctx.remote.execHostOption.createWorkspace(handle, directory, signal))
  signal.throwIfAborted()
  const { workspaceId } = await workspaces.create({ path })
  signal.throwIfAborted()
  await navigation.openWorkspace(workspaceId)
}

/**
 * Register settings only where the origin-scoped Desktop bridge exists. The Host independently checks each RPC.
 * @param ctx - client plugin owning registrations.
 * @returns the way to the settings from the add-folder dialog; undefined in web and remote-machine views.
 */
export function registerDesktopManager(ctx: Context): HostManagement | undefined {
  const desktop = (globalThis as typeof globalThis & {
    dshDesktop?: { protocolVersion: number; pickSshIdentity?: () => Promise<string | null> }
  }).dshDesktop
  if (desktop?.protocolVersion !== 1 || typeof desktop.pickSshIdentity !== 'function' || !ctx.remote.$host.isLoopback) return undefined
  const keyFile = desktop.pickSshIdentity
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() }, 'sshManager: local requests')
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'sshManager: dictionaries')
  const t = ctx.locale.bind(NS)
  const manager: ManagerActions = {
    list: async () => valueOf(await ctx.remote.sshManager.list(lifetime.signal)),
    save: async (draft, previous) =>
      valueOf(await ctx.remote.sshManager.save(draft, previous?.handle ?? null, previous?.revision ?? '', lifetime.signal)),
    remove: async (row) => { valueOf(await ctx.remote.sshManager.removeHost(row.handle, row.revision, lifetime.signal)) },
    test: async (target, fingerprint, signal) => valueOf(await ctx.remote.sshManager.test(target, fingerprint,
      AbortSignal.any([signal, lifetime.signal]))),
    keyFile,
    async start(row, directory, signal) {
      if (!directory) throw new SettingsFailure('directory')
      await start(ctx, row.handle, directory, AbortSignal.any([lifetime.signal, signal]))
    },
  }
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: SECTION, order: 26, locale: NS, label: () => t('sectionTitle'), inject: () => ({ manager }),
  }, Section))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({ name: 'settings.section.icon', id: SECTION }, SectionIcon))
  return {
    open: (add) => { ctx.get('configForms')?.openSection(SECTION, add ? 'add' : undefined) },
    get addLabel() { return t('addHost') },
    get manageLabel() { return t('manageHosts') },
    get emptyLabel() { return t('emptyTitle') },
  }
}
