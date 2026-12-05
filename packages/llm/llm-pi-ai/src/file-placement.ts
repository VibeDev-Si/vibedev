/** Chat Completions places tool-result media in the SDK's adjacent user message. */
export const TOOL_RESULT_MEDIA_TEXT = 'Attached media from tool result:'
const imageHeading = 'Attached image(s) from tool result:'
const bridge = 'I have processed the tool results.'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface NativeFilePart {
  type: 'file'
  file: { file_data: string; filename?: string }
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

/** Resolve exact user parts or tool-result lines. All other messages, calls and image parts keep their order. */
export function placeNativeFiles(payload: unknown, resolve: Resolve, assistantAfterToolResult = false): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) return undefined
  const original: readonly unknown[] = payload.messages
  const messages: unknown[] = []
  let changed = false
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
      let stripped = false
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
