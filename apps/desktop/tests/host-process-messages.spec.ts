/** VibeDev: chat authorization requests to the Host; a malformed answer fails one authorization, never the Host. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DesktopHostProcess } from '../src/host-process.ts'

const HANDLE = 'h'.repeat(43)
const CALLBACK = `https://matrix.example.org/_synapse/client/oidc/callback?state=${'s'.repeat(24)}&code=${'c'.repeat(43)}`

// The answer depends on the subject, so each case selects what the Host sends back; service checks take their answers
// in order, and 'silent' sends none.
const HOST = `
const answers = {
  '1': { status: 'redirect', url: ${JSON.stringify(CALLBACK)} },
  '2': { status: 'redirect', url: 42 },
  '3': 'not an object',
  '4': { status: 'surprise' },
  '5': { status: 'unavailable' },
}
const available = [true, 'yes', false, 'silent']
const waiting = []
const cancelled = []
// The Host is ready only after the main process delivered its credential (dsh 0.2.3, protocol 5).
process.once('message', message => {
  if (message.type !== 'desktop-auth') throw new Error('expected authentication')
  process.send({ type: 'ready', url: 'http://127.0.0.1:9/' })
})
process.send({ type: 'starting', runId: 'c254ab28-97c9-4382-95e6-2db9c66f98c8' })
process.on('message', message => {
  if (message.type === 'messages-consent-status') {
    const answer = available.shift()
    if (answer !== 'silent') process.send({ type: 'messages-consent-status', requestId: message.requestId, available: answer })
    return
  }
  if (message.type === 'messages-consent') {
    if (message.subject === '6') return
    if (message.subject === '7') { process.send({ type: 'messages-consent', requestId: message.requestId, error: 'consent failed' }); return }
    process.send({ type: 'messages-consent', requestId: message.requestId, result: answers[message.subject] })
    return
  }
  if (message.type === 'messages-translate-cancel') { cancelled.push(message.requestId); return }
  if (message.type === 'messages-translate') {
    if (message.text === 'wait') { waiting.push(message.requestId); return }
    const text = message.text === 'report' ? JSON.stringify({ waiting, cancelled }) : message.text.toUpperCase()
    process.send({ type: 'messages-translate', requestId: message.requestId, result: { status: 'translated', text } })
    return
  }
  if (message.type === 'shutdown') process.send({ type: 'shutdown-complete' }, () => process.disconnect())
})
`

const roots: string[] = []
const hosts: DesktopHostProcess[] = []
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.stop()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function start(onFailure: (error: Error) => void): Promise<DesktopHostProcess> {
  const project = mkdtempSync(join(tmpdir(), 'dsh-desktop-host-messages-'))
  roots.push(project)
  const packageRoot = join(project, 'node_modules', '@deepseek-ai', 'dsh-desktop-host')
  mkdirSync(join(packageRoot, 'lib'), { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), '{"name":"@deepseek-ai/dsh-desktop-host","type":"module"}\n')
  writeFileSync(join(packageRoot, 'lib', 'index.js'), HOST)
  const host = new DesktopHostProcess(process.execPath, project, project, { environment: process.env, onFailure })
  hosts.push(host)
  await host.start()
  return host
}

it('passes a contract answer and reads every malformed one as failed while the Host keeps running', async () => {
  const failure = vi.fn()
  const host = await start(failure)
  const resolve = (subject: string) => host.resolveMessagesConsent({ subject, handle: HANDLE, approve: true })
  await expect(resolve('1')).resolves.toEqual({ status: 'redirect', url: CALLBACK })
  await expect(resolve('2')).resolves.toEqual({ status: 'failed' })
  await expect(resolve('3')).resolves.toEqual({ status: 'failed' })
  await expect(resolve('4')).resolves.toEqual({ status: 'failed' })
  await expect(resolve('5')).resolves.toEqual({ status: 'unavailable' })
  await expect(resolve('7')).resolves.toEqual({ status: 'failed' })
  await expect(host.messagesConsentAvailable()).resolves.toBe(true)
  await expect(host.messagesConsentAvailable()).resolves.toBe(false)
  await expect(host.messagesConsentAvailable()).resolves.toBe(false)
  expect(failure).not.toHaveBeenCalled()
  await expect(resolve('1')).resolves.toEqual({ status: 'redirect', url: CALLBACK })
})

it('fails an unanswered authorization at its deadline, and reports an unanswered service check as no answer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const host = await start(vi.fn())
    const answer = host.resolveMessagesConsent({ subject: '6', handle: HANDLE, approve: false })
    await vi.advanceTimersByTimeAsync(15_000)
    await expect(answer).resolves.toEqual({ status: 'failed' })
    for (const expected of [true, false, false]) await expect(host.messagesConsentAvailable()).resolves.toBe(expected)
    const silent = host.messagesConsentAvailable()
    await vi.advanceTimersByTimeAsync(3_000)
    await expect(silent).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith('desktop messages: the Host did not report the consent service', 'desktop messages: service check timed out')
  } finally {
    vi.useRealTimers()
    warn.mockRestore()
  }
})

it('returns a translation answer for the caller to parse, and the Host keeps running', async () => {
  const failure = vi.fn()
  const host = await start(failure)
  await expect(host.translateMessagesSelection({ text: 'hello', targetLanguage: 'zh', provider: 'bing' }))
    .resolves.toEqual({ status: 'translated', text: 'HELLO' })
  expect(failure).not.toHaveBeenCalled()
  await expect(host.messagesConsentAvailable()).resolves.toBe(true)
})

it('stops a translation in the Host when the caller gives up on it', async () => {
  const host = await start(vi.fn())
  const abort = new AbortController()
  const pending = host.translateMessagesSelection({ text: 'wait', targetLanguage: 'zh', provider: 'bing' }, abort.signal)
  abort.abort(new Error('closed'))
  await expect(pending).rejects.toThrow('closed')
  const report = await host.translateMessagesSelection({ text: 'report', targetLanguage: 'zh', provider: 'bing' }) as { text: string }
  const { waiting, cancelled } = JSON.parse(report.text) as { waiting: number[]; cancelled: number[] }
  expect(waiting).toHaveLength(1)
  expect(cancelled).toEqual(waiting)
})

it('fails without a running Host', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const host = new DesktopHostProcess(process.execPath, tmpdir(), tmpdir())
    await expect(host.resolveMessagesConsent({ subject: '1', handle: HANDLE, approve: true })).resolves.toEqual({ status: 'failed' })
    await expect(host.messagesConsentAvailable()).resolves.toBeUndefined()
  } finally { warn.mockRestore() }
})
