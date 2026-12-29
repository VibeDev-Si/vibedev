/** Pin the VibeDev deployment choices separately from the upstream parity checks. */
import { expect } from 'vitest'
import { leaves, type Row } from './config-rows.ts'

const sdkIdentity = 'You are an AI agent running in VibeDev.'
const standard = 'You are a coding agent powered by the {{model}} model.'
const desktop = 'You are a coding agent running in VibeDev, powered by the {{model}} model.'
const sdkChat = '该助手为DeepSeek，由深度求索公司创造。'
const desktopChat = '该助手是 VibeDev 中的 AI 助手，由 {{model}} 模型驱动。'
const sdkCreator = standard + ' You help the user customize DeepSeek Harness itself.'
const desktopCreator = standard + ' You help the user customize VibeDev itself.'

/** Check both halves of a persona difference, including the two distinct SDK profiles. */
export function assertPersona(side: 'sdk' | 'desktop', preset: string, actual: string | undefined): void {
  const pair: Record<string, [string, string]> = {
    sdk: [sdkIdentity, standard],
    standard: [standard, standard],
    chat: [sdkChat, desktopChat],
    cordis: [sdkCreator, desktopCreator],
  }
  const expected = pair[preset]
  if (expected) expect(actual).toBe(expected[side === 'sdk' ? 0 : 1])
}

/** Project exactly the three reviewed Desktop overrides onto the upstream SDK declarations. */
export function expectedDesktopPreset(row: Row): Row {
  if (row.id !== 'preset-chat' && row.id !== 'preset-cordis') return row
  const config = row.config as { plugins: Row[] }
  const chat = row.id === 'preset-chat'
  const plugins = config.plugins.map((plugin) => {
    if (plugin.id === 'persona') {
      const persona = plugin.config as { prefix: string }
      expect(persona.prefix).toBe(chat ? sdkChat : sdkCreator)
      return { ...plugin, config: { ...persona, prefix: chat ? desktopChat : desktopCreator } }
    }
    if (!chat && plugin.id === 'tool-plugin-market') {
      expect(plugin.disabled).toBe("!!js !ctx.get('profileContext')")
      return { ...plugin, disabled: true }
    }
    return plugin
  })
  return { ...row, config: { ...config, plugins } }
}

/** The comparison omits disabled entries. Check the fork's deliberate opt-outs too. */
export function assertHostPolicy(sdk: readonly Row[], web: readonly Row[]): void {
  const host = leaves(web)
  const api = leaves(sdk)
  for (const rows of [api, host]) {
    expect(rows.get('dsh-vibedev')).toMatchObject({ name: '@vibedev-si/dsh-vibedev', disabled: false })
    expect(rows.get('session-log-deepseek')).toMatchObject({ disabled: true })
    expect(rows.get('web-search-deepseek')).toMatchObject({ disabled: true })
    expect(rows.get('web')).toMatchObject({ config: { searchProvider: 'vibedev-gateway', fetchProvider: 'http' } })
    expect(rows.get('llm-deepseek')).toMatchObject({ disabled: true })
    expect(rows.get('llm-deepseek-account')).toMatchObject({ disabled: false })
    expect(rows.get('agent-default-model')).toMatchObject({ config: { provider: 'vibedev-gateway' } })
  }
  expect(api.get('system-prompt')).toMatchObject({ config: { personaPrefix: sdkIdentity, includeHarnessIdentity: false } })
  expect(host.get('system-prompt')).toMatchObject({ config: {
    personaPrefix: desktop, includeHarnessIdentity: false,
    personaSuffix: expect.stringContaining('vibedev-app plugin --profile desktop add <package>'),
  } })
  for (const id of ['desktop-product-telemetry', 'product-analytics']) expect(host.get(id)).toMatchObject({ disabled: true })
  expect(host.get('plugin-market')).toEqual({
    name: '@deepseek-ai/dsh-plugin-market', disabled: "!!js !ctx.get('profileContext')",
    config: { indexes: ['https://download.vibedev.studio/plugin-index/index.json'] },
  })
  for (const [id, name] of [
    ['tool-session-control', '@deepseek-ai/dsh-tool-session-control'],
    ['vibedev-brand', '@vibedev/dsh-client-brand'],
    ['vibedev-web-runtime', '@vibedev/dsh-web-defaults'],
  ] as const) expect(host.get(id)).toMatchObject({ name, disabled: false })
}

const description = 'Send a message to an independent session. Use this tool only when the user explicitly asks you to send a message to another session.'

/** Pin the native declaration rather than accepting arbitrary changes to a Desktop-only tool. */
export function assertSessionTool(tools: readonly { name: string }[]): void {
  expect(tools.filter(tool => tool.name === 'session_send_message')).toEqual([{
    name: 'session_send_message', description,
    parameters: {
      type: 'object', required: ['session_id', 'message'],
      properties: {
        session_id: { type: 'string', description: 'The target session ID.' },
        message: { type: 'string', description: 'Nonblank message to deliver.' },
      },
    },
  }])
}

/** Extract only this exact binding. Missing or edited bindings must fail parity. */
export const sessionBinding = [
  'Available `run_code` tool `session_send_message`:', '', description, '```ts',
  'tools.session_send_message: (args: {',
  '  /** The target session ID. */', '  session_id: string;',
  '  /** Nonblank message to deliver. */', '  message: string;',
  '}) => Promise<{', '  message_id: string;', '}>', '```', '', '',
].join('\n')
