/** A test is a user gesture, never a side effect of rendering or editing a profile. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Button, Checkbox, IconCheckCircleOutlineMedium, IconNewChatOutlineRegular, IconShieldOutlineRegular,
  IconWarningOutlineRegular, Modal, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SshHostCheck, SshHostCheckTarget, SshHostDraft, SshHostIssue, SshHostRow } from '../../types.ts'
import { address, destination, issueOf, type ManagerActions } from './actions.ts'
import type { Copy } from './locales.ts'
import css from './Manager.module.css'

const platforms = new Map([['win32', 'Windows'], ['darwin', 'macOS'], ['linux', 'Linux']])
type Verified = Extract<SshHostCheck, { kind: 'verified' }>
const commandLabels = {
  verified: 'passed', restricted: 'restricted', unavailable: 'unavailable', unknown: 'unconfirmed',
} as const

/** A completed check, not a claim that a connection is still live. */
export interface Report {
  readonly result: Exclude<SshHostCheck, { kind: 'trust' }>
  readonly at: Date
}

type Request = { remember: (report: Report) => void } & (
  | { kind: 'saved'; row: SshHostRow; launch: boolean }
  | { kind: 'draft'; draft: SshHostDraft }
)

type Phase =
  | { kind: 'testing' }
  | Extract<SshHostCheck, { kind: 'trust' }>
  | { kind: 'complete'; report: Report }
  | { kind: 'starting' }
  | { kind: 'startFailed'; issue: SshHostIssue }

interface Check {
  request: Request
  phase: Phase
}

/**
 * Report the outcome of the last attempt without treating optional capabilities as a failed login.
 * @param report - Current revision's last check, if any.
 * @param t - SSH manager copy.
 * @returns The status text used for search and display.
 */
export function testStatus(report: Report | undefined, t: Copy['t']): string {
  if (!report) return t('notTested')
  const { result } = report
  if (result.kind === 'verified') return t('connected', { status: t(commandLabels[result.bash]) })
  if (result.issue === 'changed') return t('blocked')
  if (result.issue === 'cancelled') return t('stopped')
  return t('failed')
}

/**
 * Label the time of the last check, not an ongoing connection.
 * @param report - Last observed result.
 * @param t - SSH manager copy.
 * @returns Local wall-clock time with the result.
 */
export function reportLabel(report: Report, t: Copy['t']): string {
  return t('checkedAt', { status: testStatus(report, t), time: report.at.toTimeString().slice(0, 8) })
}

function targetFor(request: Request): SshHostCheckTarget {
  if (request.kind === 'saved') return { kind: 'saved', handle: request.row.handle, revision: request.row.revision }
  return { kind: 'draft', draft: request.draft }
}

/** Continuing with limited capabilities applies only to the result the user just reviewed. */
function readyForSession(result: Verified, reviewed: Verified | undefined): boolean {
  if (result.bash === 'verified') return true
  return reviewed?.bash === result.bash && reviewed.directory === result.directory && reviewed.platform === result.platform
    && reviewed.sandbox === result.sandbox && reviewed.search === result.search && reviewed.writable === result.writable
}

/**
 * Own one settings visit's test and its optional continuation into a new session. An aborted or superseded
 * check cannot record a result, start a session, or dismiss a later dialog.
 * @param manager - Host test and session actions.
 * @param close - Close settings only after session creation succeeds.
 * @returns Event handlers and current connection dialog state.
 */
export function useConnections(manager: ManagerActions, close: () => void) {
  const [check, setCheck] = useState<Check | null>(null)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])

  const run = useCallback(async (request: Request, fingerprint: string | null = null, reviewed?: Verified): Promise<void> => {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setCheck({ request, phase: { kind: 'testing' } })
    let result: SshHostCheck
    try {
      result = await manager.test(targetFor(request), fingerprint, signal)
    } catch (error) {
      result = { kind: 'failed', issue: issueOf(error) }
    }
    if (controller.signal.aborted) return
    if (result.kind === 'trust') {
      // A challenge must never silently replace the key just approved.
      if (fingerprint === null) {
        setCheck({ request, phase: result })
        return
      }
      result = { kind: 'failed', issue: 'changed' }
    }
    const report = { result, at: new Date() }
    request.remember(report)
    if (result.kind !== 'verified' || request.kind !== 'saved' || !request.launch || !readyForSession(result, reviewed)) {
      setCheck({ request, phase: { kind: 'complete', report } })
      return
    }
    setCheck({ request, phase: { kind: 'starting' } })
    try {
      await manager.start(request.row, result.directory, signal)
    } catch (error) {
      if (!signal.aborted) setCheck({ request, phase: { kind: 'startFailed', issue: issueOf(error) } })
      return
    }
    if (!signal.aborted) {
      setCheck(null)
      close()
    }
  }, [manager, close])

  const dismiss = useCallback((check: Check) => {
    if (check.phase.kind === 'starting') return
    active.current?.abort()
    if (check.phase.kind === 'testing' || check.phase.kind === 'trust') {
      check.request.remember({ result: { kind: 'failed', issue: 'cancelled' }, at: new Date() })
    }
    setCheck(null)
  }, [])

  const review = useCallback((request: Request, report: Report) => {
    setCheck({ request, phase: { kind: 'complete', report } })
  }, [])

  return { check, run, review, dismiss }
}

function Acknowledge({ fingerprint, checked, select, t }: Copy & {
  fingerprint: string
  checked: boolean
  select: (key: string | null) => void
}) {
  const acknowledge = useCallback((confirmed: boolean) => { select(confirmed ? fingerprint : null) }, [fingerprint, select])
  return <Checkbox checked={checked} onChange={acknowledge} label={t('verifiedKey')} />
}

function Verification({ challenge, name, onTrust, onCancel, t }: Copy & {
  challenge: Extract<Phase, { kind: 'trust' }>
  name: string
  onTrust: (fingerprint: string) => void
  onCancel: () => void
}) {
  const group = useId()
  const [choice, select] = useState<string | null>(null)
  const accept = useMemo(() => {
    if (choice === null) return undefined
    return () => { onTrust(choice) }
  }, [choice, onTrust])
  const [first] = challenge.keys
  const single = challenge.keys.length === 1
  return <Modal open title={t('trustTitle')} closeLabel={t('close')} onClose={onCancel} backdropBlur={false}
    className={css.dialog as string} contentClassName={css.dialogContent as string}
    footer={<div className={css.buttons}>
      <Button variant="outline" data-modal-autofocus onClick={onCancel}>{t('cancel')}</Button>
      <Button variant="primary" disabled={choice === null} onClick={accept}>{t('trust')}</Button>
    </div>}>
    <div className={css.stack}>
      <div className={css.summary}>
        <div className={css.hostName}>{name}</div>
        <code dir="ltr">{address(challenge.hostname, challenge.port)}</code>
      </div>
      <div className={css.warning} role="alert">
        <IconShieldOutlineRegular size={18} aria-hidden="true" />
        <span>{t('trustHint')}</span>
      </div>
      {single && first && <div className={css.signature}>
        <span className={css.label}>{first.type}</span>
        <code className={css.fingerprint} dir="ltr">{first.fingerprint}</code>
      </div>}
      {!single && <fieldset className={css.options}>
        <legend className={css.label}>{t('fingerprints')}</legend>
        {challenge.keys.map(key => <label key={key.fingerprint} className={css.key} data-selected={choice === key.fingerprint || undefined}>
          <input type="radio" name={group} value={key.fingerprint} checked={choice === key.fingerprint}
            onChange={() => { select(key.fingerprint) }} />
          <span className={css.keyText}>
            <span>{key.type}</span>
            <code className={css.fingerprint} dir="ltr">{key.fingerprint}</code>
          </span>
        </label>)}
      </fieldset>}
      <p className={css.hint}>{t('trustStorage')}</p>
      {single && first && <Acknowledge fingerprint={first.fingerprint} checked={choice !== null} select={select} t={t} />}
    </div>
  </Modal>
}

function commandHint(result: Verified, t: Copy['t']): string {
  if (result.platform === 'win32') return t('windowsHint')
  if (result.platform === 'darwin') return t('macHint')
  if (result.bash === 'unavailable') return t('bashHint')
  if (result.platform === 'linux' && !result.sandbox) return t('linuxHint')
  if (result.bash === 'restricted') return t('policyHint')
  return t('unconfirmedHint')
}

function Capability({ label, value, available }: { label: string; value: string; available: boolean | null }) {
  let state: 'done' | 'warning' | 'idle' = 'idle'
  if (available !== null) state = available ? 'done' : 'warning'
  return <>
    <dt>{label}</dt>
    <dd className={css.capability}><StateDot size={8} state={state} /><span>{value}</span></dd>
  </>
}

function Outcome({ report, t }: Copy & { report: Report }) {
  const { result } = report
  if (result.kind === 'failed' && result.issue === 'cancelled') return <div className={css.progress} role="status">
    {t('cancelled')}
  </div>
  if (result.kind === 'failed') return <div className={css.notice} role="alert">
    <IconWarningOutlineRegular size={18} aria-hidden="true" />
    <div><div className={css.label}>{reportLabel(report, t)}</div>{t(result.issue)}</div>
  </div>
  const tested = result.bash === 'verified'
  const Icon = tested ? IconCheckCircleOutlineMedium : IconWarningOutlineRegular
  let search = t('unconfirmed')
  if (result.search !== null) search = t(result.search ? 'executable' : 'unavailable')
  return <div className={css.stack} role="status" aria-atomic="true">
    <div className={tested ? css.success : css.warning}>
      <Icon size={18} aria-hidden="true" />
      <div>
        <div className={css.verdict}>{reportLabel(report, t)}</div>
        {!tested && <div className={css.recovery}>{t('fileTools')} {commandHint(result, t)}</div>}
      </div>
    </div>
    <dl className={css.facts}>
      <dt>{t('platform')}</dt><dd>{platforms.get(result.platform) ?? result.platform}</dd>
      <dt>{t('directoryLabel')}</dt><dd><code dir="ltr">{result.directory}</code></dd>
      <Capability label={t('directoryAccess')} available value={t('readable')} />
      <Capability label={t('writeCheck')} available={result.writable} value={t(result.writable ? 'writable' : 'readOnlyDir')} />
      <Capability label={t('searchTools')} available={result.search} value={search} />
      <Capability label={t('sandbox')} available={result.sandbox} value={t(result.sandbox ? 'available' : 'unavailable')} />
      <Capability label={t('bashLabel')} available={result.bash === 'unknown' ? null : tested} value={t(commandLabels[result.bash])} />
    </dl>
  </div>
}

/**
 * Show only actual check phases. Trust always starts with no selected key, and a changed key has no override.
 * @param props - Live attempt, retry and dismissal handlers, and copy.
 * @returns The foreground connection dialog.
 */
export function ConnectionDialog({ check, run, dismiss, t }: Copy & Pick<ReturnType<typeof useConnections>, 'run' | 'dismiss'> & {
  check: Check
}) {
  const { request, phase } = check
  const complete = phase.kind === 'complete'
  const verified = complete && phase.report.result.kind === 'verified' ? phase.report.result : undefined
  const close = useCallback(() => { dismiss(check) }, [check, dismiss])
  const retry = useCallback(() => {
    if (verified && request.kind === 'saved') void run({ ...request, launch: false })
    else void run(request)
  }, [request, run, verified])
  const useInSession = useMemo(() => {
    if (request.kind !== 'saved') return undefined
    return () => { void run({ ...request, launch: true }, null, verified) }
  }, [request, run, verified])
  const trust = useCallback((key: string) => { void run(request, key) }, [request, run])
  const saved = request.kind === 'saved'
  const name = saved ? request.row.displayName : request.draft.name
  if (phase.kind === 'trust') return <Verification challenge={phase} name={name} onTrust={trust} onCancel={close} t={t} />
  const profile = saved ? request.row.draft : request.draft
  const pending = phase.kind === 'testing' || phase.kind === 'starting'
  const blocked = complete && phase.report.result.kind === 'failed' && phase.report.result.issue === 'changed'
  return <Modal open title={t('test')}
    closeLabel={t('close')} onClose={close} backdropBlur={false}
    className={css.dialog as string} contentClassName={css.dialogContent as string}
    footer={<div className={css.buttons}>
      <Button variant="outline" data-modal-autofocus disabled={phase.kind === 'starting'} onClick={close}>
        {t(phase.kind === 'testing' ? 'cancelTest' : 'done')}
      </Button>
      {(phase.kind === 'startFailed' || (complete && !blocked)) && <Button
        variant={verified && saved ? 'outline' : 'primary'} onClick={retry}>
        {t(verified ? 'testAgain' : 'retry')}
      </Button>}
      {verified && saved && <Button variant="primary" icon={<IconNewChatOutlineRegular size={16} />}
        onClick={useInSession}>{t(verified.bash === 'verified' ? 'use' : 'continueLimited')}</Button>}
    </div>}>
    <div className={css.stack}>
      <div className={css.summary}>
        <div className={css.hostName}>{name}</div>
        {profile && <code dir="ltr">{destination(profile)}</code>}
      </div>
      {pending && <div className={css.progress} role="status">
        <StateDot state="ongoing" />{t(phase.kind === 'testing' ? 'testing' : 'starting')}
      </div>}
      {complete && <Outcome report={phase.report} t={t} />}
      {phase.kind === 'startFailed' && <div className={css.notice} role="alert">
        <IconWarningOutlineRegular size={18} aria-hidden="true" />
        <div><div className={css.label}>{t('startFailed')}</div>{t(phase.issue)}</div>
      </div>}
    </div>
  </Modal>
}
