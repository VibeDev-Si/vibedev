/**
 * Admission for opportunistic JSONL reads. A declined revision has no searchable partial log.
 * @module dsh-session-persistence-jsonl/read-budget
 */
import { open } from 'node:fs/promises'
import { scheduler } from 'node:timers/promises'
import { constants, zstdDecompressSync } from 'node:zlib'
import type { JsonlCompression } from './format.ts'
import type { StablePhysicalFile } from './generation.ts'
import { scanZstdFrames } from './zstd.ts'

/** Refuse before allocating the event graph, including a single high-expansion frame. */
function decline(): never {
  throw new RangeError('Session exceeds the background read budget')
}

/**
 * Bound physical input, decompressed bytes and record count on the same read-only snapshot.
 * @param path - selected generation file.
 * @param compression - configured file encoding.
 * @param limit - maximum bytes for each representation.
 * @param signal - cancels reads between frame batches.
 * @returns the checked generation and its identity for the ordinary validating decoder.
 */
export async function readBudgetedFile(
  path: string,
  compression: JsonlCompression,
  limit: number,
  signal?: AbortSignal,
): Promise<StablePhysicalFile> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid Session read budget')
  signal?.throwIfAborted()
  const file = await open(path, 'r')
  try {
    const identity = await file.stat({ bigint: true })
    if (identity.size > limit) decline()
    const bytes = Buffer.alloc(Number(identity.size))
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset)
      if (!bytesRead) throw new Error('Session changed during bounded read')
      offset += bytesRead
    }
    const after = await file.stat({ bigint: true })
    if (identity.size !== after.size || identity.mtimeNs !== after.mtimeNs || identity.ctimeNs !== after.ctimeNs) {
      throw new Error('Session changed during bounded read')
    }
    await checkExpansion(bytes, compression, limit, signal)
    return { bytes, identity }
  } finally {
    await file.close()
  }
}

/** Count plaintext before allocating JSON objects. Frame and row limits bound tiny-record overhead. */
async function checkExpansion(bytes: Buffer, compression: JsonlCompression, limit: number, signal?: AbortSignal): Promise<void> {
  const maxEntries = 128 * 1024
  let records = 0
  function count(chunk: Buffer): void {
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, i + 1)) {
      if (++records > maxEntries) decline()
    }
  }
  signal?.throwIfAborted()
  if (compression === 'none') {
    count(bytes)
    return
  }
  const { frames, tornStart } = scanZstdFrames(bytes, maxEntries + 1)
  if (tornStart !== undefined) frames.push({ start: tornStart, end: bytes.length })
  if (frames.length > maxEntries) decline()
  let remaining = limit
  let deadline = performance.now() + 16
  for (const { start, end } of frames) {
    signal?.throwIfAborted()
    if (remaining === 0) decline()
    const output = zstdDecompressSync(bytes.subarray(start, end), {
      maxOutputLength: remaining,
      ...(start === tornStart ? { finishFlush: constants.ZSTD_e_flush } : {}),
    })
    remaining -= output.length
    count(output)
    if (performance.now() >= deadline) {
      await scheduler.yield()
      deadline = performance.now() + 16
    }
  }
  signal?.throwIfAborted()
}
