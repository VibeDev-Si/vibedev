/** SSH host settings. Saved profiles and OpenSSH aliases share checks, but only profiles have mutations. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import {
  Button, IconCloseOutlineRegular, IconEditOutlineRegular, IconHubOutlineRegular, IconInfoOutlineRegular, IconNewChatOutlineRegular,
  IconPlusOutlineRegular, IconRefreshOutlineRegular, IconSearchOutlineRegular, IconTerminalOutlineMedium,
  IconTerminalOutlineRegular, IconTrashOutlineRegular, Input, StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { TextSearchIndex, type SearchKeys } from '@deepseek-ai/dsh-util-text-search'
import type { SshHostDraft, SshHostIssue, SshHostRow } from '../../types.ts'
import { destination, issueOf, type ManagerActions } from './actions.ts'
import { ConnectionDialog, reportLabel, testStatus, useConnections, type Report } from './Connection.tsx'
import { Editor, RemoveHost } from './Editor.tsx'
import type { Copy } from './locales.ts'
import css from './Manager.module.css'

export type { ManagerActions } from './actions.ts'

/** Settings supplies the close action and the new-session picker may request a blank editor. */
export interface SshManagerProps extends Copy {
  readonly manager: ManagerActions
  readonly initialAdd: boolean
  readonly close: () => void
}

type EditorState = { kind: 'edit'; row: SshHostRow | null } | { kind: 'remove'; row: SshHostRow }
type Rows = readonly SshHostRow[]
type Directory = { rows: Rows } & ({ kind: 'loading' | 'ready' } | { kind: 'failed'; issue: SshHostIssue })
type History = ReadonlyMap<string, { revision: string; report: Report }>

function latest(row: SshHostRow, history: History): Report | undefined {
  const last = history.get(row.handle)
  if (last?.revision === row.revision) return last.report
  return undefined
}

function searchKeys(row: SshHostRow, history: History, t: Copy['t']): SearchKeys {
  const { draft } = row
  const report = latest(row, history)
  const fuzzy = [row.displayName, t(row.source), testStatus(report, t)]
  const substring = [row.handle]
  if (report) substring.push(reportLabel(report, t))
  if (draft) {
    fuzzy.push(draft.hostname, draft.user, String(draft.port), t(draft.auth === 'agent' ? 'byAgent' : 'byKey'))
    substring.push(destination(draft), draft.directory, draft.identityFile)
  } else {
    fuzzy.push(t('readOnly'))
  }
  return { fuzzy, substring }
}

function LastCheck({ row, report, check, busy, t }: Copy & Pick<ListActions, 'check'> & {
  row: SshHostRow
  report: Report | undefined
  busy: boolean
}) {
  const describedBy = useId()
  if (!report) return <span className={css.status}><StateDot state="idle" />{t('notTested')}</span>
  const result = report.result
  const cancelled = result.kind === 'failed' && result.issue === 'cancelled'
  let state: 'done' | 'warning' | 'idle' | 'error' = 'error'
  if (result.kind === 'verified') state = result.bash === 'verified' ? 'done' : 'warning'
  if (cancelled) state = 'idle'
  return <Tooltip portal label={t('review')}>
    <button type="button" className={css.status} data-state={state} disabled={busy} onClick={() => { check(row, false, report) }}
      aria-describedby={describedBy}
      aria-label={t('actionFor', { action: t('review'), name: row.displayName })}>
      <StateDot state={state} />
      <time id={describedBy} dateTime={report.at.toISOString()}>{reportLabel(report, t)}</time>
    </button>
  </Tooltip>
}

interface ListActions {
  edit: (editor: EditorState) => void
  check: (row: SshHostRow, launch: boolean, report?: Report) => void
}

function Host({ row, report, mixed, busy, edit, check, t }: Copy & ListActions & {
  row: SshHostRow
  report: Report | undefined
  mixed: boolean
  busy: boolean
}) {
  const id = useId()
  const managed = row.source === 'managed'
  const Icon = managed ? IconTerminalOutlineRegular : IconHubOutlineRegular
  const action = (key: 'test' | 'edit' | 'remove' | 'use') => t('actionFor', { action: t(key), name: row.displayName })
  const editRow = useCallback(() => { edit({ kind: 'edit', row }) }, [edit, row])
  const removeRow = useCallback(() => { edit({ kind: 'remove', row }) }, [edit, row])
  const test = useCallback(() => { check(row, false) }, [check, row])
  const launch = useCallback(() => { check(row, true) }, [check, row])
  return <li className={css.row} aria-labelledby={id}>
    <div className={css.identity}>
      <Icon size={18} className={css.rowIcon} aria-hidden="true" />
      <div className={css.identityText}>
        <div className={css.nameLine}>
          <span className={css.hostName} id={id}>{row.displayName}</span>
          <LastCheck row={row} report={report} check={check} busy={busy} t={t} />
        </div>
        {row.draft && <code className={css.address} dir="ltr">{destination(row.draft)}</code>}
        {row.draft?.directory && <Tooltip portal onlyWhenClipped label={row.draft.directory}>
          <span className={css.directory} dir="ltr">{row.draft.directory}</span>
        </Tooltip>}
        {mixed && <div className={css.source}>{t(row.source)}{!managed && <span className={css.tag}>{t('readOnly')}</span>}</div>}
      </div>
    </div>
    <div className={css.rowButtons}>
      {managed && <>
        <Tooltip portal label={t('edit')}>
          <Button size="sm" className={css.iconButton} aria-label={action('edit')} disabled={busy}
            onClick={editRow}><IconEditOutlineRegular size={15} /></Button>
        </Tooltip>
        <Tooltip portal label={t('remove')}>
          <Button size="sm" className={css.iconButton} data-danger="" aria-label={action('remove')} disabled={busy}
            onClick={removeRow}><IconTrashOutlineRegular size={15} /></Button>
        </Tooltip>
      </>}
      <Button size="sm" disabled={busy} onClick={test} aria-label={action('test')}>{t('test')}</Button>
      <Button size="sm" disabled={busy} variant="outline" icon={<IconNewChatOutlineRegular size={14} />}
        onClick={launch} aria-label={action('use')}>{t('use')}</Button>
    </div>
  </li>
}

function Hosts({ rows, history, query, busy, edit, check, t }: Copy & ListActions & {
  rows: Rows
  history: History
  query: string
  busy: boolean
}) {
  const index = useMemo(() => new TextSearchIndex(rows, row => searchKeys(row, history, t)), [rows, history, t])
  const shown = index.search(query)
  if (!shown.length) return <div className={css.noMatches} role="status">
    <IconSearchOutlineRegular size={24} aria-hidden="true" />{t('noMatches')}
  </div>
  const mixed = query.trim() !== ''
  function group(items: Rows, source?: SshHostRow['source']) {
    if (!items.length) return null
    return <div className={css.group}>
      {source && <div className={css.groupHead}>
        <h3 className={css.groupTitle}>{t(source)}</h3><span className={css.count}>{items.length}</span>
        {source === 'openssh' && <span className={css.tag}>{t('readOnly')}</span>}
      </div>}
      <ul className={css.collection} role="list" aria-label={t(source ?? 'search')}>
        {items.map(row => <Host key={row.handle} row={row} mixed={mixed} busy={busy}
          report={latest(row, history)} edit={edit} check={check} t={t} />)}
      </ul>
      {source === 'openssh' && <p className={css.hint}>{t('configHint')}</p>}
    </div>
  }
  if (mixed) return group(shown)
  return <>
    {group(shown.filter(row => row.source === 'managed'), 'managed')}
    {group(shown.filter(row => row.source === 'openssh'), 'openssh')}
  </>
}

function AddHost({ open, busy, t }: Copy & { open: () => void; busy: boolean }) {
  return <Button variant="primary" icon={<IconPlusOutlineRegular size={16} />} disabled={busy} onClick={open}>{t('addHost')}</Button>
}

/**
 * Show revision-scoped check results alongside the current directory. A reload retains visible rows on failure;
 * successful writes replace only their committed row. No user action mutates a system alias.
 * @param props - Injected operations, initial editor intent, settings dismissal and localized copy.
 * @returns The SSH settings section and its foreground dialogs.
 */
export function SshManager({ manager, initialAdd, close, t }: SshManagerProps) {
  const heading = useId()
  const [query, setQuery] = useState('')
  const [directory, setDirectory] = useState<Directory>({ kind: 'loading', rows: [] })
  const [history, setHistory] = useState<History>(() => new Map())
  const [editor, setEditor] = useState<EditorState | null>(() => {
    if (initialAdd) return { kind: 'edit', row: null }
    return null
  })
  const connection = useConnections(manager, close)
  const reading = useRef<AbortController | null>(null)
  const reload = useCallback(() => {
    reading.current?.abort()
    const request = new AbortController()
    reading.current = request
    setDirectory(current => ({ kind: 'loading', rows: current.rows }))
    void manager.list().then((rows) => {
      if (!request.signal.aborted) setDirectory({ kind: 'ready', rows })
    }, (error: unknown) => {
      if (!request.signal.aborted) setDirectory(current => ({ kind: 'failed', rows: current.rows, issue: issueOf(error) }))
    })
  }, [manager])
  useEffect(() => {
    reload()
    return () => reading.current?.abort()
  }, [reload])

  const { rows } = directory
  const busy = directory.kind === 'loading'
  const { run, review } = connection
  const remember = useCallback((row: SshHostRow, report: Report) => {
    setHistory(current => new Map(current).set(row.handle, { revision: row.revision, report }))
  }, [])
  const check = useCallback((row: SshHostRow, launch: boolean, report?: Report) => {
    const request = { kind: 'saved', row, launch, remember: (next: Report) => { remember(row, next) } } as const
    if (report) review(request, report)
    else void run(request)
  }, [remember, review, run])
  const saved = useCallback((row: SshHostRow, launch: boolean, report: Report | undefined) => {
    const previous = editor?.row
    let next: Rows = [row, ...rows]
    if (previous) next = rows.map(item => item.handle === previous.handle ? row : item)
    setDirectory({ kind: 'ready', rows: next })
    setQuery('')
    setEditor(null)
    if (report) remember(row, report)
    if (launch) check(row, true)
  }, [check, editor, remember, rows])
  const removed = useCallback(() => {
    setDirectory({ kind: 'ready', rows: rows.filter(row => row.handle !== editor?.row?.handle) })
    setEditor(null)
  }, [editor, rows])
  const testDraft = useCallback((draft: SshHostDraft, record: (report: Report) => void) => {
    void run({ kind: 'draft', draft, remember: record })
  }, [run])
  const add = useCallback(() => { setEditor({ kind: 'edit', row: null }) }, [])
  const cancel = useCallback(() => { setEditor(null) }, [])
  const updateQuery = useCallback((event: ChangeEvent<HTMLInputElement>) => { setQuery(event.target.value) }, [])
  const clearQuery = useCallback(() => { setQuery('') }, [])
  const onSearchKey = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape' && query && !event.nativeEvent.isComposing) {
      event.preventDefault()
      clearQuery()
    }
  }, [clearQuery, query])
  return <section className={css.section} aria-labelledby={heading}>
    <header className={css.header}>
      <div className={css.titleLine}>
        <h2 id={heading} className={css.title}>{t('title')}</h2>
        <div className={css.tools}>
          <Tooltip label={t('refresh')} side="bottom" portal>
            <Button className={css.iconButton} disabled={busy} aria-label={t('refresh')} onClick={reload}>
              {busy && rows.length > 0 && <StateDot state="ongoing" size={16} />}
              {(!busy || !rows.length) && <IconRefreshOutlineRegular size={16} />}
            </Button>
          </Tooltip>
          {rows.length > 0 && <AddHost t={t} open={add} busy={directory.kind !== 'ready'} />}
        </div>
      </div>
      <p className={css.intro}>{t('intro')}</p>
    </header>
    {directory.kind === 'failed' && <div role="alert" className={css.loadError}>
      <div><div className={css.label}>{t('loadFailed')}</div>{t(directory.issue)}</div>
      <Button variant="outline" size="sm" onClick={reload}>{t('retry')}</Button>
    </div>}
    {busy && !rows.length && <div className={css.skeleton} aria-label={t('loading')} role="status" aria-busy="true">
      <div aria-hidden="true" /><div aria-hidden="true" /><div aria-hidden="true" />
    </div>}
    {directory.kind === 'ready' && !rows.length && <div className={css.empty}>
      <div className={css.illustration} aria-hidden="true">
        <IconTerminalOutlineMedium size={32} />
        <span className={css.badge}><IconHubOutlineRegular size={16} /></span>
      </div>
      <h3 className={css.title}>{t('emptyTitle')}</h3>
      <p className={css.hint}>{t('emptyHint')}</p>
      <AddHost t={t} open={add} busy={busy} />
    </div>}
    {rows.length > 0 && <>
      <div className={css.search} data-empty={query === '' || undefined}>
        <Input className={css.input as string} value={query} icon={<IconSearchOutlineRegular size={16} />}
          placeholder={t('search')} aria-label={t('search')} type="search" autoComplete="off" spellCheck={false}
          onChange={updateQuery} onKeyDown={onSearchKey} />
        {query && <Tooltip label={t('clearSearch')} portal>
          <Button size="sm" className={css.clear} aria-label={t('clearSearch')} onClick={clearQuery}>
            <IconCloseOutlineRegular size={14} />
          </Button>
        </Tooltip>}
      </div>
      <Hosts rows={rows} history={history} query={query} busy={directory.kind !== 'ready'} check={check} edit={setEditor} t={t} />
      <p className={css.note}><IconInfoOutlineRegular size={14} aria-hidden="true" />{t('preparation')}</p>
    </>}
    {editor?.kind === 'edit' && directory.kind === 'ready' && <Editor previous={editor.row} manager={manager}
      onClose={cancel} onSave={saved} onTest={testDraft} t={t} />}
    {editor?.kind === 'remove' && <RemoveHost row={editor.row} manager={manager} onClose={cancel} t={t}
      onRemove={removed} />}
    {connection.check && <ConnectionDialog check={connection.check} run={run} dismiss={connection.dismiss} t={t} />}
  </section>
}
