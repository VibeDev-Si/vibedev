/** Draft editing and deletion of application-managed SSH profiles only. */
import { useCallback, useEffect, useId, useRef, useState, type ChangeEvent } from 'react'
import { Button, IconFolderOpenOutlineRegular, Input, Modal, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { z } from 'zod'
import type { SshHostDraft, SshHostIssue, SshHostRow } from '../../types.ts'
import { destination, issueOf, type ManagerActions } from './actions.ts'
import { reportLabel, type Report } from './Connection.tsx'
import type { Copy } from './locales.ts'
import css from './Manager.module.css'

type Fields = Omit<SshHostDraft, 'port'> & { port: string }
type FieldName = Exclude<keyof Fields, 'auth'>
const empty: Fields = { name: '', user: '', hostname: '', port: '22', auth: 'agent', identityFile: '', directory: '' }
const invisible = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
const ip = z.union([z.ipv4(), z.ipv6()])

function validHost(value: string): boolean {
  if (value.length > 253 || value.includes('%')) return false
  if (ip.safeParse(value).success) return true
  if (/^(?:0x[\da-f]+|\d+)(?:\.(?:0x[\da-f]+|\d+))*$/i.test(value)) return false
  return value.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))
}

function validPath(path: string, key: boolean): boolean {
  if (!key && path === '') return true
  if (path.length > 4096 || invisible.test(path) || /^[\\/]{2}/.test(path)) return false
  const prefix = /^(?:[a-z]:[\\/]|\/|~[\\/])/i.exec(path)?.[0]
  if (!prefix || (!key && prefix.startsWith('~'))) return false
  const parts = path.slice(prefix.length).split(/[\\/]/)
  if (!key) return !parts.includes('..')
  return parts.every(part => /^[\p{L}\p{M}\p{N} ._@+-]+$/u.test(part) && part.trim() === part && !part.endsWith('.'))
}

/** Keep the port as typed until all required fields are valid. The Host validates files and access. */
function validate(fields: Fields, t: Copy['t']) {
  const errors: Partial<Record<FieldName, string>> = {}
  const { name, hostname, port, user, auth, identityFile, directory } = fields
  if (!name || name.trim() !== name || name.length > 80 || invisible.test(name)) errors.name = t('invalidName')
  if (!validHost(hostname)) errors.hostname = t('invalidHost')
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) errors.port = t('invalidPort')
  if (!/^[a-z0-9_][a-z0-9_.-]{0,63}$/i.test(user)) errors.user = t('invalidUser')
  if (auth === 'key' && !validPath(identityFile, true)) errors.identityFile = t('invalidKey')
  if (!validPath(directory, false)) errors.directory = t('invalidDirectory')
  return errors
}

function Field({ name, label, value, hint, error, disabled, change, picker, t }: Copy & {
  name: FieldName
  label: string
  value: string
  hint?: string
  error: string | undefined
  disabled: boolean
  change: (data: Partial<Fields>) => void
  picker?: { browse: () => void; busy: boolean }
}) {
  const id = useId()
  const [blurred, setBlurred] = useState(false)
  const showError = error !== undefined && (blurred || value.length > 0)
  const update = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value
    if (name === 'identityFile' && /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(value)) {
      setBlurred(true)
      change({ identityFile: '' })
      return
    }
    change({ [name]: value })
  }, [change, name])
  const blur = useCallback(() => { setBlurred(true) }, [])
  return <div className={css.field} data-invalid={showError || undefined}>
    <label className={css.label} htmlFor={id}>{label}</label>
    <div className={css.entry}>
      <Input id={id} className={css.input as string} value={value} disabled={disabled} required={name !== 'directory'}
        data-modal-autofocus={name === 'name' || undefined}
        inputMode={name === 'port' ? 'numeric' : 'text'} spellCheck={false} autoCapitalize="none" autoComplete="off"
        placeholder={hint} aria-invalid={showError} aria-describedby={showError ? `${id}-error` : undefined}
        onChange={update} onBlur={blur} />
      {picker && <Button variant="outline" icon={<IconFolderOpenOutlineRegular size={16} />} disabled={disabled}
        onClick={picker.browse}>{t(picker.busy ? 'browsing' : 'browse')}</Button>}
    </div>
    {showError && <span id={`${id}-error`} role="alert" className={css.invalid}>{error}</span>}
  </div>
}

interface EditProps extends Copy {
  manager: ManagerActions
  previous: SshHostRow | null
  onClose: () => void
  onSave: (row: SshHostRow, launch: boolean, report: Report | undefined) => void
  onTest: (draft: SshHostDraft, remember: (report: Report) => void) => void
}

/**
 * Hold the editable snapshot until a successful write or dismissal. Changing any field invalidates preview results.
 * @param props - The original revision, file and save actions, and user-initiated draft test.
 * @returns The editor dialog.
 */
export function Editor({ manager, previous, onClose, onSave, onTest, t }: EditProps) {
  const id = useId()
  const [fields, setFields] = useState<Fields>(() => {
    if (!previous?.draft) return empty
    return { ...previous.draft, port: String(previous.draft.port) }
  })
  const [report, setReport] = useState<Report>()
  const [pending, setPending] = useState<'browse' | 'save' | 'launch' | null>(null)
  const [problem, setProblem] = useState<{ operation: 'browseFailed' | 'saveFailed'; issue: SshHostIssue } | null>(null)
  const job = useRef<AbortController | null>(null)
  useEffect(() => () => job.current?.abort(), [])
  const errors = validate(fields, t)
  const busy = pending !== null
  const disabled = busy || Object.keys(errors).length > 0
  const draft = useCallback((): SshHostDraft => ({
    ...fields, port: Number(fields.port), identityFile: fields.auth === 'key' ? fields.identityFile : '',
  }), [fields])

  // The Host derives a managed host's identity from these fields, so an edit of one registers a different host.
  const saved = previous?.draft
  const next = draft()
  const replaces = saved != null
    && (['hostname', 'port', 'user', 'auth', 'identityFile'] as const).some(name => next[name] !== saved[name])

  const change = useCallback((data: Partial<Fields>) => {
    setFields(current => ({ ...current, ...data }))
    setReport(undefined)
    setProblem(null)
  }, [])

  const submit = useCallback(async (action: 'browse' | 'save' | 'launch') => {
    if (job.current || (action !== 'browse' && disabled)) return
    const task = new AbortController()
    job.current = task
    setPending(action)
    setProblem(null)
    try {
      if (action === 'browse') {
        const path = await manager.keyFile()
        if (!task.signal.aborted && path !== null) change({ identityFile: path })
      } else {
        const row = await manager.save(draft(), previous)
        if (!task.signal.aborted) onSave(row, action === 'launch', report)
      }
    } catch (error) {
      const operation = action === 'browse' ? 'browseFailed' : 'saveFailed'
      if (!task.signal.aborted) setProblem({ operation, issue: issueOf(error) })
    } finally {
      job.current = null
      if (!task.signal.aborted) setPending(null)
    }
  }, [change, disabled, draft, manager, onSave, previous, report])

  function field(name: FieldName) {
    return { t, name, value: fields[name], error: errors[name], disabled: busy, change }
  }

  const dismiss = useCallback(() => { if (!busy) onClose() }, [busy, onClose])
  const test = useCallback(() => {
    setProblem(null)
    onTest(draft(), setReport)
  }, [draft, onTest])
  const launch = useCallback(() => { void submit('launch') }, [submit])
  const chooseAuth = useCallback((auth: SshHostDraft['auth']) => { change({ auth }) }, [change])
  const browse = useCallback(() => { void submit('browse') }, [submit])
  const authId = `${id}-auth`
  return <Modal open title={t(previous ? 'editHost' : 'addHost')} closeLabel={t('close')}
    className={css.editor as string} contentClassName={css.dialogContent as string} backdropBlur={false}
    onClose={dismiss}
    footer={<div className={css.editorFooter}>
      {problem && <div role="alert" className={css.notice}>
        <div><div className={css.label}>{t(problem.operation)}</div>{t(problem.issue)}</div>
      </div>}
      {report && <div role="status" className={css.hint}>{reportLabel(report, t)}</div>}
      <div className={css.editorButtons}>
        <Button variant="outline" disabled={disabled} onClick={test}>{t('test')}</Button>
        <Button disabled={busy} onClick={onClose}>{t('cancel')}</Button>
        <Button variant="outline" form={id} type="submit" disabled={disabled}>{t(pending === 'save' ? 'saving' : 'save')}</Button>
        <Button variant="primary" disabled={disabled} onClick={launch}>{t(pending === 'launch' ? 'saving' : 'saveAndUse')}</Button>
      </div>
    </div>}>
    <form id={id} className={css.stack} autoComplete="off" noValidate onSubmit={(event) => {
      event.preventDefault()
      void submit('save')
    }}>
      <div className={css.pair}>
        <Field {...field('name')} label={t('name')} hint={t('nameHint')} />
        <Field {...field('user')} label={t('user')} hint={t('userHint')} />
      </div>
      <div className={css.endpoint}>
        <Field {...field('hostname')} label={t('host')} hint={t('hostHint')} />
        <Field {...field('port')} label={t('port')} />
      </div>
      <div className={css.auth}>
        <div className={css.authHeader}>
          <span className={css.label}>{t('authMethod')}</span>
          <SegmentedControl<SshHostDraft['auth']> id={authId} label={t('authMethod')} value={fields.auth} disabled={busy}
            options={[{ value: 'agent', label: t('byAgent') }, { value: 'key', label: t('byKey') }]}
            onChange={chooseAuth} />
        </div>
        <div role="tabpanel" id={`${authId}-agent-panel`} aria-labelledby={`${authId}-agent`} hidden={fields.auth !== 'agent'}>
          <p className={css.hint}>{t('agentHint')}</p>
        </div>
        <div role="tabpanel" id={`${authId}-key-panel`} aria-labelledby={`${authId}-key`} hidden={fields.auth !== 'key'}>
          {fields.auth === 'key' && <Field {...field('identityFile')} label={t('keyPath')} hint={t('keyExample')}
            picker={{ browse, busy: pending === 'browse' }} />}
          <p className={css.hint}>{t('keyHint')}</p>
        </div>
      </div>
      <Field {...field('directory')} label={t('workdir')} hint={t('workdirHint')} />
      {replaces && <p className={css.hint} role="status">{t('identityHint')}</p>}
      <p className={css.note}>{t('preparation')}</p>
    </form>
  </Modal>
}

/**
 * Require a deliberate confirmation and keep a failed deletion open for retry.
 * @param props - The exact saved revision, removal action, and dialog callbacks.
 * @returns A confirmation dialog with non-destructive initial focus.
 */
export function RemoveHost({ row, manager, onClose, onRemove, t }: Copy & {
  row: SshHostRow
  manager: ManagerActions
  onClose: () => void
  onRemove: () => void
}) {
  const [pending, setPending] = useState(false)
  const [issue, setIssue] = useState<SshHostIssue | null>(null)
  const dismiss = useCallback(() => { if (!pending) onClose() }, [pending, onClose])
  const remove = useCallback(async () => {
    setPending(true)
    setIssue(null)
    try {
      await manager.remove(row)
    } catch (error) {
      setIssue(issueOf(error))
      setPending(false)
      return
    }
    onRemove()
  }, [manager, row, onRemove])
  const confirm = useCallback(() => { void remove() }, [remove])
  return <Modal open title={t('removeTitle')} closeLabel={t('close')} backdropBlur={false}
    className={css.confirm as string} contentClassName={css.dialogContent as string}
    onClose={dismiss}
    footer={<div className={css.buttons}>
      <Button variant="outline" data-modal-autofocus disabled={pending} onClick={onClose}>{t('cancel')}</Button>
      <Button className={css.danger} variant="primary" disabled={pending} onClick={confirm}>
        {t(pending ? 'removing' : 'remove')}
      </Button>
    </div>}>
    <div className={css.stack}>
      <div className={css.summary}>
        <div className={css.hostName}>{row.displayName}</div>
        {row.draft && <code dir="ltr">{destination(row.draft)}</code>}
      </div>
      <p className={css.hint}>{t('removeHint')}</p>
      {issue && <div className={css.notice} role="alert"><div><div className={css.label}>{t('removeFailed')}</div>{t(issue)}</div></div>}
    </div>
  </Modal>
}
