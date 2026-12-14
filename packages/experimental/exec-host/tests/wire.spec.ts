import { PassThrough } from 'node:stream'
import v8 from 'node:v8'
import { afterEach, expect, it, vi } from 'vitest'
import { HANDSHAKE_LIMITS, RpcPeer } from '../src/protocol.ts'
import { WireFormatError, wireEncoder } from '../src/wire.ts'

afterEach(() => { vi.restoreAllMocks() })

it('encodes the format-16 subset byte-for-byte as Node format 15, reading getters just once', () => {
  const native = v8.serialize
  vi.spyOn(v8, 'serialize').mockReturnValueOnce(Buffer.of(0xff, 16, 0x5f))
  const encode = wireEncoder()
  const buffer = new ArrayBuffer(3, { maxByteLength: 256 })
  const view = new DataView(buffer, 1)
  view.setUint16(0, 0x7eff)
  const error = new TypeError('test', { cause: new Set([buffer, view]) })
  const map = new Map<object, unknown>([[view, error]])
  map.set(map, undefined)
  const get = vi.fn(() => map)
  const bytes = encode({ type: 'result', id: 1, get value() { return get() } })
  expect(get).toHaveBeenCalledTimes(1)
  expect(bytes).toEqual(native({ type: 'result', id: 1, value: map }))
  const decoded = v8.deserialize(bytes) as { value: Map<object, TypeError | undefined> }
  expect(decoded.value.has(decoded.value)).toBe(true)
  const [first] = decoded.value.keys()
  expect(first).toBeInstanceOf(DataView)
  expect(decoded.value.get(first!)?.cause).toEqual(new Set([buffer, view]))
  const cancel = { type: 'cancel', id: 1 } as const
  expect(encode(cancel)).toEqual(native(cancel))
  const plain = { type: 'request', id: 2, method: 'auth', params: { small: true } }
  expect(encode(plain)).toEqual(native(plain))
  const binary = { type: 'copy', id: 3, options: [Object('C'), new ArrayBuffer(0)] }
  expect(encode(binary)).toEqual(native(binary))
})

it('checks the capacity of the serialized buffer, even as a collection key inside an error cause', () => {
  vi.spyOn(v8, 'serialize').mockReturnValueOnce(Buffer.of(0xff, 16, 0x5f))
  const encode = wireEncoder()
  // A native format-15 writer refuses this buffer itself. Supply the snapshot a format-16 writer can produce.
  const buffer = new ArrayBuffer(0, { maxByteLength: 2 ** 32 })
  vi.spyOn(v8, 'deserialize').mockReturnValueOnce(new Error('nested', { cause: new Set([new Map([[buffer, undefined]])]) }))
  expect(() => encode({ type: 'result', id: 1, value: '~' })).toThrow(/32-bit ArrayBuffer maxByteLength/)
})

it('rejects a buffer whose snapshot fails the zero-byte write check', () => {
  vi.spyOn(v8, 'serialize').mockReturnValueOnce(Buffer.of(0xff, 16, 0x5f))
  const encode = wireEncoder()
  // Node 24 has no immutable buffer constructor. The Electron smoke exercises the real V8 tag.
  const data = new ArrayBuffer(1, { maxByteLength: 64 })
  vi.spyOn(Uint8Array.prototype, 'set').mockImplementationOnce(() => { throw new TypeError('not writable') })
  expect(() => encode({ type: 'result', id: 1, value: data })).toThrow(/immutable ArrayBuffers/)
})

it('refuses a familiar version if its buffer and view encodings fail the format-15 probe', () => {
  vi.spyOn(v8, 'serialize').mockReturnValueOnce(Buffer.of(0xff, 16, 0x5f))
  vi.spyOn(v8.DefaultSerializer.prototype, 'releaseBuffer').mockReturnValueOnce(Buffer.of(0xff, 15, 0x5f))
  expect(() => wireEncoder()).toThrow(WireFormatError)
})

it('closes without sending auth if the native format is not known', async () => {
  vi.spyOn(v8, 'serialize').mockReturnValueOnce(Buffer.of(0xff, 17, 0x5f))
  const output = new PassThrough()
  const peer = new RpcPeer(new PassThrough(), output, HANDSHAKE_LIMITS)
  await expect(peer.closed).resolves.toBeInstanceOf(WireFormatError)
  await expect(peer.request('auth', {})).rejects.toThrow('cannot write V8 format 15')
  expect(output.readableLength).toBe(0)
})
