/** Offline smoke: ELECTRON_RUN_AS_NODE=1 electron tests/electron-wire.ts /absolute/path/to/node [daemon.js]. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deserialize, serialize } from 'node:v8'
import { daemonLaunchArgv } from '@deepseek-ai/dsh-exec-host-local/src/launch.ts'
import { copyOnPeer } from '../src/copy.ts'
import { RpcPeer } from '../src/protocol.ts'
import { authRequest } from './fixtures/auth.ts'
import { shipped } from './fixtures/definitions.ts'

const [, , node, entry = fileURLToPath(new URL('../src/daemon-entry.ts', import.meta.url))] = process.argv
assert(node && isAbsolute(node), 'Pass the absolute path to standalone Node')
assert(process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1', 'Run in Electron Node mode')
assert.equal(serialize(undefined)[1], 16, 'This smoke requires a format-16 host')
const limits = { maxFrameBytes: 16384, maxMessageBytes: 2 ** 21, maxPending: 4, cancelGraceMs: 10000, killGraceMs: 1000 }
const directory = await mkdtemp(join(tmpdir(), 'exec-host-wire-'))
const [, ...args] = daemonLaunchArgv(node, entry)
const child = spawn(node, [...args, 'serve', '--stdio'], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 60000 })
const closed = once(child, 'close')
const started = Promise.withResolvers<undefined>()
const peer = new RpcPeer(child.stdout, child.stdin, limits, async (method, params) => {
  assert.equal(method, 'call')
  const call = params as { method: string; params: unknown }
  if (call.method === 'started') started.resolve(undefined)
  else if (call.method === 'fail') throw Object.assign(new Error('origin error'), { code: 'ORIGIN_CODE' })
  return call.params
})
let next = 0
const run = (source: string, payload: unknown, methods: string[] = [], signal?: AbortSignal) =>
  peer.request('run', { run: ++next, ...shipped(source, methods), args: payload }, signal, { awaitStop: true })

try {
  const auth = await peer.request('auth', authRequest(limits)) as { home: string; daemon: { node: string } }
  assert(isAbsolute(auth.home))
  const native = await run(`async (node, env) => (await env.exec([node, '-p',
    "[process.versions.v8,require('node:v8').serialize(undefined)[1]].join('/')"])).stdout.trim()`, node)
  assert.match(String(native), /\/15$/, 'The daemon must run under a format-15 Node')

  const binary = new Uint8Array(1024 * 1024 + 3).map((_, index) => index % 251)
  const map = new Map<unknown, unknown>()
  const capacity = new ArrayBuffer(3, { maxByteLength: 512 })
  const view = new Uint16Array([0x1234, 0xbeef, 0x4321]).subarray(1, 2)
  map.set(map, new Set([undefined, 42n, new Date(0), /wire/gu, view, capacity]))
  let reads = 0
  const value = {
    get graph() { reads++; return map }, binary, missing: undefined, error: new TypeError('outer', { cause: 'nested' }),
    capacity, view: new DataView(new Uint8Array([0, 0x7e, 0x43, 0]).buffer, 1, 2),
  }
  const echo = await run('(value, env) => env.origin.echo(value)', value, ['echo']) as typeof value
  assert.equal(reads, 1)
  assert.deepEqual(echo.graph.get(echo.graph), map.get(map))
  assert.deepEqual(echo.binary, binary)
  assert.equal(echo.capacity.maxByteLength, 512)
  assert.equal(echo.view.byteLength, 2)
  assert.equal(echo.view.getUint16(0), 0x7e43)
  assert(Object.hasOwn(echo, 'missing') && echo.missing === undefined)
  assert(echo.error instanceof TypeError && echo.error.cause === 'nested')
  await assert.rejects(run('(_, env) => env.origin.fail()', null, ['fail']), { code: 'ORIGIN_CODE', message: 'origin error' })

  const tooWide = new ArrayBuffer(0, { maxByteLength: 2 ** 32 })
  await assert.rejects(run('() => null', new Error('outer', { cause: new Map([[tooWide, null]]) })), /32-bit ArrayBuffer/)
  // V8 tag 'C' constructs an immutable buffer even on Electron builds that hide its JS constructor.
  const immutable: unknown = deserialize(Buffer.from('ff104300', 'hex'))
  await assert.rejects(run('() => null', { nested: [immutable] }), /immutable ArrayBuffers/)
  await assert.rejects(run('() => null', new SharedArrayBuffer(1)), /could not be cloned/)
  const controller = new AbortController()
  const pending = run(`async (_, env) => {
    await env.origin.started().catch(() => {})
    if (!env.signal.aborted) await new Promise(resolve => env.signal.addEventListener('abort', resolve))
    throw new Error('stopped on cancellation')
  }`, null, ['started'], controller.signal)
  await Promise.race([started.promise, pending])
  controller.abort()
  await assert.rejects(pending, /stopped on cancellation/)

  const localPath = join(directory, 'source')
  const remotePath = join(directory, 'uploaded')
  const destination = join(directory, 'downloaded')
  const bytes = Buffer.concat([binary, binary, binary])
  await writeFile(localPath, bytes)
  const options = { signal: AbortSignal.timeout(15000) }
  await copyOnPeer(peer, { direction: 'upload', localPath, remotePath }, options)
  assert.deepEqual(await readFile(remotePath), bytes)
  await copyOnPeer(peer, { direction: 'download', localPath: destination, remotePath }, options)
  assert.deepEqual(await readFile(destination), bytes)
  assert.equal(await run('() => undefined', undefined), undefined)
  child.stdin.end()
  assert.equal((await closed)[0], 0)
  console.log(`Electron ${process.versions.electron} V8 ${process.versions.v8}/16 ↔ Node ${auth.daemon.node} V8 ${native}: OK`)
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill()
  await closed
  await rm(directory, { recursive: true, force: true })
}
