/** Bridge SSH settings to the local Desktop shell, the generated Remote, and a fresh Session. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { IconTerminalOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SettingsSectionOwnerProps, SettingsSectionIconOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { SshHostIssue } from '../types.ts'
import type { ExecHostFace } from './controller.ts'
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
  if (result.error.code === 'execHostOption/refused') throw new SettingsFailure('directory')
  throw new SettingsFailure('unknown')
}

function Section({ manager, initialAction, close, t }: SettingsSectionOwnerProps & Copy & { manager: ManagerActions }) {
  return <SshManager manager={manager} initialAdd={initialAction === 'add'} close={close} t={t} />
}

function SectionIcon({ size }: SettingsSectionIconOwnerProps) {
  return <IconTerminalOutlineMedium size={size} />
}

/**
 * Do not reuse a blank with a draft or retarget an existing conversation. Opening the new Session is the last step.
 * @param ctx - browser owner of the local profile.
 * @param handle - verified registration.
 * @param directory - canonical remote working directory.
 * @param signal - abort navigation when the plugin unloads.
 */
async function start(ctx: Context, handle: string, directory: string, signal: AbortSignal): Promise<void> {
  const sessions = ctx.get('sessions')
  const workspaces = ctx.get('workspaces')
  const navigation = ctx.get('uiWorkspace')
  if (!sessions || !workspaces || !navigation) throw new SettingsFailure('denied')
  const items = workspaces.list.getSnapshot().items
  const current = Object.values(sessions.list.getSnapshot().byId).find(row => (row.retainedBy.mainView ?? 0) > 0)
  let workspace = items.find(item => current && item.sessionIds.includes(current.id))
    ?? [...items].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0]
  if (!workspace) {
    // The first remote Session still needs a *local* project for its file tree, terminals and diffs.
    const native = (globalThis as typeof globalThis & {
      __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> }
    }).__DSH_DIRECTORY_PICKER__
    const path = await (native ? native.pick() : navigation.pickDirectory())
    if (!path) throw new SettingsFailure('cancelled')
    signal.throwIfAborted()
    workspace = await workspaces.create({ path })
  }
  signal.throwIfAborted()
  const sessionId = await sessions.create({ workspaceId: workspace.workspaceId })
  signal.throwIfAborted()
  const use = sessions.retain(sessionId, { source: 'controllerOperation', signal })
  try {
    await use.ready
    signal.throwIfAborted()
    const selected = valueOf(await ctx.remote.execHostOption.setSelection(sessionId, handle, directory, signal))
    if (selected.host !== handle || selected.cwd !== directory) throw new SettingsFailure('conflict')
    signal.throwIfAborted()
    navigation.openSession(sessionId)
  } finally { use.release() }
}

/**
 * Register settings only where the origin-scoped Desktop bridge exists. The Host independently checks each RPC.
 * @param ctx - client plugin owning registrations.
 * @param refresh - refresh already-mounted host options after a local write.
 * @returns the local menu contribution; absent in web and remote-machine views.
 */
export function registerDesktopManager(ctx: Context, refresh: () => void): ExecHostFace['management'] {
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
    async save(draft, previous) {
      const row = valueOf(await ctx.remote.sshManager.save(draft, previous?.handle ?? null, previous?.revision ?? '', lifetime.signal))
      refresh()
      return row
    },
    async remove(row) {
      valueOf(await ctx.remote.sshManager.removeHost(row.handle, row.revision, lifetime.signal))
      refresh()
    },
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
  }
}
