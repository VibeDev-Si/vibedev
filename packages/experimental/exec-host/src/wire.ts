/** Structured-clone encoding shared by all execution-host frames, including the first handshake. */
import v8 from 'node:v8'
import { types } from 'node:util'

/** The writer dispatches on the frame kind; only the receiver validates the wire fields. */
type Frame = { readonly type: string; readonly [field: string]: unknown }

/** The handshake cannot use this runtime's structured-clone format. No run has been sent. */
export const EXEC_HOST_WIRE_INCOMPATIBLE = 'EXEC_HOST_WIRE_INCOMPATIBLE'

/** Internal codec failure; the host assigns a public code according to whether the request was sent. */
export class WireFormatError extends /* plain-error: The standalone daemon has no HarnessError dependency. */ Error {}

/**
 * Select a writer for this connection. The Node version does not identify the V8 version embedded by Electron.
 * @returns the native format-15 writer, or a format-15 writer restricted to the common subset with format 16.
 */
export function wireEncoder(): (frame: Frame, maxMessageBytes?: number) => Buffer {
  const probe = v8.serialize(undefined).toString('hex')
  if (probe === 'ff0f5f') return v8.serialize
  if (probe === 'ff105f') {
    // Pin the changed fields: resizable and fixed lengths, multibyte capacity, and a view at a nonzero offset.
    const buffer = new ArrayBuffer(2, { maxByteLength: 128 })
    new Uint8Array(buffer).set([101, 102])
    const sample = writeFormat15([buffer, new Uint8Array(buffer, 1), new ArrayBuffer(1)])
    if (sample.toString('hex') === 'ff0f41037e02800165665c010166420100240003') return encodeCompatible
  }
  throw new WireFormatError(`Execution host cannot write V8 format 15 with this runtime (V8 ${process.versions.v8}, probe ${probe})`)
}

/**
 * V8 format 16 widens ArrayBuffer lengths and view offsets from uint32 to size_t. Unsigned varints coincide through
 * UINT32_MAX. Node's DefaultSerializer writes views as host objects containing only their visible bytes, not offsets.
 * See https://github.com/v8/v8/blob/15.2.124.45/src/objects/value-serializer.cc#L80-L96.
 */
function writeFormat15(value: unknown): Buffer {
  const writer = new v8.DefaultSerializer()
  writer.writeRawBytes(Buffer.from([0xff, 15]))
  writer.writeValue(value)
  return writer.releaseBuffer()
}

/**
 * The negotiated message limit (at most 2^31-1 bytes) bounds every buffer's byteLength but not its maxByteLength.
 * Only requests, results and copy options carry arbitrary values; the other frames contain primitives and byte views.
 * Inspect the serialized snapshot without calling user getters again or decoding messages the peer refuses for size.
 */
function encodeCompatible(frame: Frame, maxMessageBytes = 0xffff_ffff): Buffer {
  const bytes = writeFormat15(frame)
  if (bytes.length <= maxMessageBytes && (frame.type === 'request' || frame.type === 'result' || frame.type === 'copy')) {
    const snapshot: unknown = v8.deserialize(bytes)
    // The new immutable buffer tag is 'C'; only '~' carries a separate maximum length.
    if (bytes.includes(0x43) || bytes.includes(0x7e)) checkBuffers(snapshot, new WeakSet())
  }
  return bytes
}

/** Inspect clone data, including cycles, collection keys and the non-enumerable cause of a cloned error. */
function checkBuffers(value: unknown, seen: WeakSet<object>): void {
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value) || seen.has(value)) return
  seen.add(value)
  if (types.isArrayBuffer(value)) {
    if (value.maxByteLength > 0xffff_ffff) throw new WireFormatError('Execution host V8 format 15 requires a 32-bit ArrayBuffer maxByteLength')
    // V8 can deserialize immutable buffers even when ArrayBuffer.prototype.immutable is hidden. A zero-byte write
    // checks writability without changing the snapshot or allocating a second copy of the buffer.
    try {
      new Uint8Array(value, 0, 0).set([])
    } catch (cause) {
      throw new WireFormatError('Execution host V8 format 15 cannot send immutable ArrayBuffers', { cause })
    }
  } else if (types.isMap(value)) {
    for (const [key, item] of value) {
      checkBuffers(key, seen)
      checkBuffers(item, seen)
    }
  } else if (types.isSet(value)) {
    for (const item of value) checkBuffers(item, seen)
  } else if (types.isNativeError(value)) {
    checkBuffers(value.cause, seen)
  } else if (!types.isBoxedPrimitive(value)) {
    for (const item of Object.values(value)) checkBuffers(item, seen)
  }
}
