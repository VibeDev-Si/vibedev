/** Fork-specific expectations for the upstream SDK corpus. Never transform observed output. */
type Row = Record<string, unknown>

const upstream = 'Check DSH’s plugins when the user asks how to do something in this app, whether it can, or says a capability'
const product = 'Check VibeDev’s plugins when users ask how to do something in this app, whether it can, or say a capability'

/**
 * The shipped SDK disables log uploads. Upstream delivery acknowledgements still occupy
 * sequence numbers in the recordings. Translate their dependent references after the
 * upstream normalizer has validated and decoded the original log, including retained V3.
 * @param rows - Freshly parsed expected Session or SDK notification records.
 * @returns Product expectations with the original order and all remaining events intact.
 */
export function productRecording(rows: readonly Row[]): Row[] {
  const offsets = new Map<unknown, number[]>()
  return structuredClone(rows).filter((row, index) => {
    const params = row.method === 'session.event' ? row.params as Row : undefined
    const event = params ? params.event as Row : row
    const removed = offsets.get(params?.sessionId) ?? []
    if (event.type === 'session-log-deepseek/delivery-accepted') {
      // The persisted Session header precedes event zero. Wire records include an explicit seq.
      removed.push(typeof event.seq === 'number' ? event.seq : index - 1)
      offsets.set(params?.sessionId, removed)
      return false
    }

    const data = event.data as Row | undefined
    if (event.type === 'user/message' && (data?.source as Row | undefined)?.kind === 'skill-catalog') {
      event.data = JSON.parse(JSON.stringify(data).replaceAll(upstream, product))
    }
    if (removed.length === 0) return true

    function remap(seq: number): number {
      if (removed.includes(seq)) throw new Error('recorded event refers to a removed delivery acknowledgement')
      return seq - removed.filter(value => value < seq).length
    }
    function shift(target: Row, ...keys: string[]) {
      for (const key of keys) {
        const value = target[key]
        if (typeof value === 'number') target[key] = remap(value)
        else if (Array.isArray(value)) target[key] = value.map(remap)
      }
    }
    shift(event, 'seq', 'sourceEventSeqs')
    if (event.type === 'developer/message' && data) shift(data, 'headerSeq')
    if (event.type === 'command/done' && data) shift(data, 'sourceEventSeq')
    if (event.type === 'compaction/summary' && data) {
      shift(data, 'shadowedSeqs')
      if (data.shadowedRange) shift(data.shadowedRange as Row, 'start', 'end')
    }
    if (event.surfaceOp && typeof event.surfaceOp === 'object') shift(event.surfaceOp as Row, 'startSeq', 'endSeq')
    return true
  })
}
