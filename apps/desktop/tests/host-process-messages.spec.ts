/** VibeDev: chat authorization requests to the Host; a malformed answer fails one authorization, never the Host. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DesktopHostProcess } from '../src/host-process.ts'

const HANDLE = 'h'.repeat(43)
const CALLBACK = `https://matrix.example.org/_synapse/client/oidc/callback?state=${'s'.repeat(24)}&code=${'c'.repeat(43)}`

// The answer depends on the subject, so each case selects what the Host sends back.
const HOST = `
const answers = {
  '1': { status: 'redirect', url: ${JSON.stringify(CALLBACK)} },
  '2': { status: 'redirect', url: 42 },
  '3': 'not an object',
  '4': { status: 'surprise' },
  '5': { status: 'unavailable' },
}
process.send({ type: 'ready', url: 'http://127.0.0.1:9/' })
process.on('message', message => {
  if (message.type === 'messages-consent-status') {
    process.send({ type: 'messages-consent-status', requestId: message.requestId, available: message.requestId % 2 === 1 ? true : 'yes' })
    return
  }
  if (message.type === 'messages-consent') {
    if (message.subject === '6') return
    if (message.subject === '7') { process.send({ type: 'messages-consent', requestId: message.requestId, error: 'consent failed' }); return }
    process.send({ type: 'messages-consent', requestId: message.requestId, result: answers[message.subject] })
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
  const host = new DesktopHostProcess(process.execPath, project, project, undefined, process.env, onFailure)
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
  expect(failure).not.toHaveBeenCalled()
  await expect(resolve('1')).resolves.toEqual({ status: 'redirect', url: CALLBACK })
})

it('fails an unanswered authorization at its deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const host = await start(vi.fn())
    const answer = host.resolveMessagesConsent({ subject: '6', handle: HANDLE, approve: false })
    await vi.advanceTimersByTimeAsync(15_000)
    await expect(answer).resolves.toEqual({ status: 'failed' })
  } finally { vi.useRealTimers() }
})

it('fails without a running Host', async () => {
  const host = new DesktopHostProcess(process.execPath, tmpdir(), tmpdir())
  await expect(host.resolveMessagesConsent({ subject: '1', handle: HANDLE, approve: true })).resolves.toEqual({ status: 'failed' })
  await expect(host.messagesConsentAvailable()).resolves.toBe(false)
})
