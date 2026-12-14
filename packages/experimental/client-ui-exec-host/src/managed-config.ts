/** Input and on-disk validation for VibeDev's managed SSH destinations. @module */
import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { normalize } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'
import type { SshHostDraft, SshHostIssue } from './types.ts'

/** A namespace, not proof of ownership: only a store-owned provider can be managed. */
export const MANAGED_SSH_PREFIX = 'vd-ssh-'

/** Management failures carry a localizable issue; file paths and input never enter the message. */
export class ManagedSshError extends HarnessError {
  constructor(readonly issue: SshHostIssue, options?: ErrorOptions) {
    super(`Managed SSH host: ${issue}`, `MANAGED_SSH_${issue.toUpperCase()}`, options)
  }
}

const invisible = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
const drive = /^[a-zA-Z]:[\\/]/
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i

function hostname(value: string): boolean {
  if (value.includes('%')) return false
  if (isIP(value) !== 0) return true
  // Reject alternative numeric addresses (octal, hex, and shortened IPv4).
  if (/^(?:0x[\da-f]+|\d+)(?:\.(?:0x[\da-f]+|\d+))*$/i.test(value)) return false
  return value.split('.').every(label => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))
}

/**
 * Admit only literal, local absolute path components that are safe in OpenSSH's quoted path options.
 * @param value - native path, without home shorthand.
 * @returns whether no shell, glob, config or OpenSSH token expansion is possible.
 */
export function localSshPath(value: string): boolean {
  if (value.length > 4096) return false
  const windows = process.platform === 'win32'
  if (windows ? !drive.test(value) : !value.startsWith('/')) return false
  const parts = value.slice(windows ? 3 : 1).split(windows ? /[\\/]/ : /\//)
  return parts.every(part => /^[\p{L}\p{M}\p{N} ._@+-]+$/u.test(part)
    && part === part.trim() && !part.endsWith('.') && !(windows && windowsDevice.test(part)))
}

function directory(value: string): boolean {
  if (!value) return true
  if (invisible.test(value) || /^[\\/]{2}/.test(value)) return false
  return (value.startsWith('/') || drive.test(value)) && !value.split(/[\\/]/).includes('..')
}

function expandIdentity(value: string): string {
  if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) {
    // Do not resolve or normalize before checking the literal components for traversal.
    return homedir() + value.slice(1)
  }
  return value
}

const draftSchema = z.strictObject({
  name: z.string().min(1).max(80).refine(value => value === value.trim() && !invisible.test(value)),
  hostname: z.string().min(1).max(253).refine(hostname),
  port: z.number().int().min(1).max(65535),
  user: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/),
  auth: z.enum(['key', 'agent']),
  identityFile: z.string().max(4096).transform(expandIdentity),
  directory: z.string().max(4096).refine(directory),
}).refine(draft => draft.auth === 'agent' ? draft.identityFile === '' : localSshPath(draft.identityFile))
  .transform((draft) => {
    if (draft.auth === 'key') draft.identityFile = normalize(draft.identityFile)
    return draft
  })

/**
 * Validate a draft and snapshot its expanded local path before admitting it to the write queue.
 * @param input - untrusted management input.
 * @returns an independent copy containing only the supported fields.
 */
export function parseDraft(input: SshHostDraft): SshHostDraft {
  const parsed = draftSchema.safeParse(input)
  if (!parsed.success) throw new ManagedSshError('invalid')
  return parsed.data
}

const recordSchema = z.strictObject({ id: z.uuidv4(), revision: z.uuidv4(), draft: draftSchema })
const documentSchema = z.strictObject({ version: z.literal(1), records: z.array(recordSchema).max(256) })

/** The generation nonce keeps a deleted and re-created connection distinct even with the same credentials. */
export type ManagedRecord = z.output<typeof recordSchema>

/**
 * Bind a session's handle to both the record generation and the complete connection identity.
 * @param record - persisted generation and validated fields.
 * @returns a stable OpenSSH-safe alias, also safe against an in-place edit of the backing JSON.
 */
export function managedHandle(record: ManagedRecord): string {
  const { hostname, port, user, auth, identityFile } = record.draft
  const bytes = JSON.stringify([record.id, hostname, port, user, auth, identityFile])
  return MANAGED_SSH_PREFIX + createHash('sha256').update(bytes).digest('hex').slice(0, 32)
}

/**
 * Start a new revision, rotating the generation even when an edit returns to a previously used destination.
 * @param draft - parsed draft.
 * @param previous - current record for an edit; undefined for a new destination.
 * @returns the next record, preserving the handle for display and working-directory changes only.
 */
export function revise(draft: SshHostDraft, previous?: ManagedRecord): ManagedRecord {
  const next = { draft, id: previous?.id ?? randomUUID(), revision: randomUUID() }
  if (previous && managedHandle(previous) !== managedHandle(next)) next.id = randomUUID()
  return next
}

/**
 * Reject a damaged, ambiguous or unsupported document as a whole; never repair it by dropping entries.
 * @param value - parsed JSON document or candidate document before publication.
 * @returns validated records in insertion order.
 */
export function recordsOf(value: unknown): ManagedRecord[] {
  const parsed = documentSchema.safeParse(value)
  if (!parsed.success) throw new ManagedSshError('storage')
  const { records } = parsed.data
  if (new Set(records.map(record => record.id)).size !== records.length) throw new ManagedSshError('storage')
  return records
}

/**
 * Render a private, single-alias `-F` file. The system provider still owns user SSH configuration discovery.
 * @param record - only validated connection fields, never display or directory text, enter the file.
 * @returns a complete OpenSSH config with no interactive fallback, forwarding or sharing of agent credentials.
 */
export function sshConfigText(record: ManagedRecord): string {
  const { draft } = record
  const options = [
    `Host ${managedHandle(record)}`,
    `  HostName ${draft.hostname}`,
    `  Port ${draft.port}`,
    `  User ${draft.user}`,
    '  BatchMode yes',
    '  StrictHostKeyChecking yes',
    '  UpdateHostKeys no',
    '  VerifyHostKeyDNS no',
    '  PasswordAuthentication no',
    '  KbdInteractiveAuthentication no',
    '  PreferredAuthentications publickey',
    '  PubkeyAuthentication yes',
    '  ForwardAgent no',
    '  AddKeysToAgent no',
    '  ForwardX11 no',
    '  ClearAllForwardings yes',
    '  PermitLocalCommand no',
    '  ProxyCommand none',
    '  ControlMaster no',
    '  ControlPath none',
    '  RequestTTY no',
  ]
  if (draft.auth === 'key') {
    options.push('  IdentitiesOnly yes', '  IdentityAgent none', `  IdentityFile "${draft.identityFile.replaceAll('\\', '/')}"`)
  } else {
    options.push('  IdentitiesOnly no', '  IdentityFile none')
  }
  return options.join('\n') + '\n'
}
