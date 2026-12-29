/** Substitute machine-local values in the two generated Web fields and their rendered copies. */
export function tokenizeWebRuntime(record: unknown): void {
  if (record === null || typeof record !== 'object') return
  const event = record as {
    type?: string
    data?: {
      source?: { kind?: string; form?: string; sections?: { name: string; text: string }[] }
      content?: { type: string; text?: string }[]
    }
  }
  const source = event.data?.source
  if (event.type !== 'user/message' || source?.kind !== 'runtime-context' || source.form !== 'snapshot') return
  for (const section of source.sections ?? []) {
    const previous = section.text
    if (section.name === 'harness:source') {
      section.text = previous.replace(/^(Current VibeDev implementation checkout: )"(?:[^"\\]|\\.)+"\.$/u, '$1"{{sourceRoot}}".')
    } else if (section.name === 'app:web-surface') {
      section.text = previous.replace(/^(Current VibeDev Web GUI URL: )"http:\/\/(?:127\.0\.0\.1|localhost):\d+"\.$/u, '$1"{{webUrl}}".')
    }
    if (section.text === previous) continue
    for (const block of event.data?.content ?? []) {
      if (block.type === 'text' && block.text !== undefined) {
        block.text = block.text.split('\n').map(line => line === previous ? section.text : line).join('\n')
      }
    }
  }
}
