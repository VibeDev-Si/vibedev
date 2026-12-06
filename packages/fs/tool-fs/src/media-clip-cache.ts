/** Session-local prepared references and cancellable work shared by overlapping range reads. @module */

import type { Session } from '@deepseek-ai/dsh-session'
import type { RangeReadValue } from './read-media-output.ts'

/** A verified attachment and the processing configuration that produced it. */
export interface CachedClip {
  profileId: string
  sourceDurationMs: number
  clip: Omit<RangeReadValue['clips'][number], 'range_index'>
}

type Results = Map<string, CachedClip>
interface Job {
  controller: AbortController
  waiters: number
  result: Promise<Results>
}

/** Detach a cancelled caller immediately while other callers still need the same preparation. */
async function waitFor(job: Job, signal: AbortSignal): Promise<Results> {
  signal.throwIfAborted()
  job.waiters++
  const aborted = Promise.withResolvers<never>()
  const abort = (): void => { aborted.reject(signal.reason) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([job.result, aborted.promise])
  } finally {
    signal.removeEventListener('abort', abort)
    if (--job.waiters === 0 && signal.aborted) {
      job.controller.abort(signal.reason)
      await Promise.allSettled([job.result])
    }
  }
}

interface SessionClips {
  ready: Results
  pending: Map<string, Job>
}

/** The registering tool owns this index. Eviction drops only the lookup, never the stored file. */
export class MediaClipCache {
  private readonly sessions = new WeakMap<Session, SessionClips>()
  private readonly jobs = new Set<Job>()
  private readonly lifetime = new AbortController()

  constructor(private readonly maxEntries: number) {}

  /** Abort all shared work and wait for providers and attachment operations to settle on unload. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    const jobs = [...this.jobs]
    for (const job of jobs) job.controller.abort()
    await Promise.allSettled(jobs.map(job => job.result))
  }

  /**
   * Recheck each ready reference, batching only the still-needed intervals. Concurrent callers share each
   * overlapping interval even when their complete range lists differ.
   * @param session - the Session holding the current read authorization.
   * @param keys - unique source/version/budget/time keys for the call.
   * @param profileId - current processing profile, or undefined when only ready references can be served.
   * @param load - verifies ready references and prepares all remaining keys in one batch.
   * @param signal - this caller's cancellation.
   * @returns all requested references.
   */
  async resolve(
    session: Session, keys: string[], profileId: string | undefined,
    load: (keys: string[], cached: ReadonlyMap<string, CachedClip>, signal: AbortSignal) => Promise<Results>,
    signal: AbortSignal,
  ): Promise<Results> {
    this.lifetime.signal.throwIfAborted()
    signal.throwIfAborted()
    const state = this.sessions.get(session) ?? { ready: new Map<string, CachedClip>(), pending: new Map<string, Job>() }
    this.sessions.set(session, state)
    const pendingKey = (key: string) => JSON.stringify([key, profileId ?? null])
    const jobs = new Set<Job>()
    const fresh = keys.filter((key) => {
      const job = state.pending.get(pendingKey(key))
      if (job === undefined || job.controller.signal.aborted) return true
      jobs.add(job)
      return false
    })
    if (fresh.length !== 0) {
      const cached: Results = new Map()
      for (const key of fresh) {
        const found = state.ready.get(key)
        if (found && (profileId === undefined || found.profileId === profileId)) cached.set(key, found)
      }
      const controller = new AbortController()
      const result = Promise.resolve().then(() => load(fresh, cached, controller.signal)).then((values) => {
        controller.signal.throwIfAborted()
        for (const [key, value] of values) {
          state.ready.delete(key)
          state.ready.set(key, value)
        }
        while (state.ready.size > this.maxEntries) {
          const oldest = state.ready.keys().next().value
          if (oldest === undefined) break
          state.ready.delete(oldest)
        }
        return values
      }).finally(() => {
        this.jobs.delete(job)
        for (const key of fresh.map(pendingKey)) if (state.pending.get(key) === job) state.pending.delete(key)
      })
      const job: Job = { controller, waiters: 0, result }
      for (const key of fresh) state.pending.set(pendingKey(key), job)
      this.jobs.add(job)
      jobs.add(job)
    }
    const batch = new AbortController()
    const control = AbortSignal.any([signal, batch.signal])
    const waits = [...jobs].map(job => waitFor(job, control))
    try {
      const parts = await Promise.all(waits)
      return new Map(parts.flatMap(part => [...part]))
    } catch (error) {
      batch.abort(error)
      await Promise.allSettled(waits)
      throw error
    }
  }
}
