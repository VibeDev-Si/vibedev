/** Chat Completions places tool-result media in the SDK's adjacent user message. */
export const TOOL_RESULT_MEDIA_TEXT = 'Attached media from tool result:'
const imageHeading = 'Attached image(s) from tool result:'
const bridge = 'I have processed the tool results.'

/**
 * Distinguish message objects from arrays and scalar content.
 * @param value - untrusted SDK payload field.
 * @returns whether the field is a non-null, non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One Chat Completions file part with inline data and an optional display name. */
export interface NativeFilePart {
  type: 'file'
  file: { file_data: string; filename?: string }
}

/**
 * Visit the user and tool text fields in which a generated attachment caption may appear.
 * @param messages - SDK Chat Completions messages.
 * @param visit - replace the visible text; content index -1 identifies a scalar string.
 * @returns messages with only the visited text fields replaced.
 */
export function mapMediaText(
  messages: readonly unknown[],
  visit: (value: string, role: 'user' | 'tool', messageIndex: number, contentIndex: number) => string,
): unknown[] {
  return messages.map((message, index) => {
    if (!isRecord(message) || (message.role !== 'user' && message.role !== 'tool')) return message
    const role = message.role
    if (typeof message.content === 'string') return { ...message, content: visit(message.content, role, index, -1) }
    if (!Array.isArray(message.content)) return message
    const content = (message.content as unknown[]).map((part, i) => isRecord(part) && part.type === 'text' && typeof part.text === 'string'
      ? { ...part, text: visit(part.text, role, index, i) } : part)
    return { ...message, content }
  })
}

/**
 * Strip every native file from message content, including in an unsupported role.
 * @param messages - SDK messages before placement of verified files.
 * @returns the filtered messages, or undefined if the body already has no files.
 */
export function stripVisibleNativeFiles(messages: readonly unknown[]): unknown[] | undefined {
  // Synchronous collection callbacks can set these flags; the compiler does not track their writes.
  let changed = false as boolean
  const stripped = messages.map((message) => {
    if (!isRecord(message) || !Array.isArray(message.content)) return message
    const content = (message.content as unknown[]).filter(part => !isRecord(part) || part.type !== 'file')
    if (content.length === message.content.length) return message
    changed = true
    return { ...message, content }
  })
  return changed ? stripped : undefined
}

type Part = NativeFilePart | { type: 'text'; text: string }
type Resolve = (text: string, role: 'user' | 'tool', messageIndex: number) => readonly Part[] | undefined

function toolMessage(item: unknown): item is Record<string, unknown> {
  return isRecord(item) && item.role === 'tool'
}

function imageFollowUp(item: unknown): item is Record<string, unknown> & { content: unknown[] } {
  if (!isRecord(item) || item.role !== 'user' || !Array.isArray(item.content)) return false
  const first: unknown = item.content[0]
  return isRecord(first) && first.type === 'text' && first.text === imageHeading
    && item.content.some((part: unknown) => isRecord(part) && part.type === 'image_url')
}

/**
 * Resolve exact user parts or tool-result lines. All other messages, calls and image parts keep their order.
 * @param payload - outbound Chat Completions request.
 * @param resolve - supplies replacement parts for a matching marker.
 * @param assistantAfterToolResult - insert a bridge before a new user message when the provider requires one.
 * @returns the updated payload, or undefined if no marker was replaced.
 */
export function placeNativeFiles(payload: unknown, resolve: Resolve, assistantAfterToolResult = false): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) return undefined
  const original: readonly unknown[] = payload.messages
  const messages: unknown[] = []
  let changed = false as boolean
  let index = 0
  while (index < original.length) {
    const message = original[index]
    if (!toolMessage(message)) {
      if (isRecord(message) && message.role === 'user' && Array.isArray(message.content)) {
        const content = (message.content as unknown[]).flatMap((part): unknown[] => {
          if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return [part]
          const replacement = resolve(part.text, 'user', index)
          if (replacement === undefined) return [part]
          changed = true
          return [...replacement]
        })
        messages.push({ ...message, content })
      } else messages.push(message)
      index++
      continue
    }
    const moved: Part[] = []
    for (; index < original.length && toolMessage(original[index]); index++) {
      const tool = original[index] as Record<string, unknown>
      let stripped = false as boolean
      const keep = (line: string): boolean => {
        const replacement = resolve(line, 'tool', index)
        if (replacement === undefined) return true
        moved.push(...replacement)
        stripped = true
        return false
      }
      const content = typeof tool.content === 'string'
        ? tool.content.split('\n').filter(keep).join('\n') || '(see attached media)'
        : Array.isArray(tool.content)
          ? (tool.content as unknown[]).filter(part => !(isRecord(part) && part.type === 'text' && typeof part.text === 'string') || keep(part.text))
          : tool.content
      changed ||= stripped
      messages.push(stripped ? { ...tool, content } : tool)
    }
    if (!moved.length) continue
    const next = original[index]
    const hasBridge = isRecord(next) && next.role === 'assistant' && next.content === bridge
    const followUp = original[index + Number(hasBridge)]
    if (imageFollowUp(followUp)) {
      if (hasBridge) messages.push(next)
      messages.push({ ...followUp, content: [...followUp.content, ...moved] })
      index += 1 + Number(hasBridge)
    } else {
      if (assistantAfterToolResult) messages.push({ role: 'assistant', content: bridge })
      messages.push({ role: 'user', content: [{ type: 'text', text: TOOL_RESULT_MEDIA_TEXT }, ...moved] })
    }
  }
  return changed ? { ...payload, messages } : undefined
}
