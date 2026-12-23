/**
 * Sessions of VibeDev releases based on dsh 0.3.0-rc.5 or earlier. A person chose an execution host for one Session
 * above the composer, and the log records that choice alone. exec-host-policy reads a log without a list of allowed
 * machines as the local machine alone, so it would refuse every tool call of such a Session.
 * @module
 */
import type { ExecHostPolicyService } from '@deepseek-ai/dsh-exec-host-policy'
import type { Session } from '@deepseek-ai/dsh-session'

/** Event type of the list's records, as exec-host-policy writes them. */
const ALLOWED_HOSTS = 'plugin:exec-host-policy/allowed-hosts'

/**
 * Allow a Session the one execution host its log selects, when the log holds no list of allowed machines. A list that
 * exists is never changed, whatever it holds and even when its record is damaged. No host is contacted.
 * @param service - the service that owns the list.
 * @param session - Session whose Agent is being created, before it runs a turn.
 */
export async function allowSelectedHost(service: ExecHostPolicyService, session: Session): Promise<void> {
  const host = service.currentHost(session)
  // Only a Session on an execution host with a local-only list is worth reading: every other list was recorded.
  if (host.kind === 'local' || service.allowedHosts(session).some(entry => entry.kind !== 'local')) return
  const events = await session.readEvents()
  if (events.some(({ type }: { readonly type: string }) => type === ALLOWED_HOSTS)) return
  service.setAllowedHosts(session, [host])
}
