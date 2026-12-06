import { afterEach, vi } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import * as verifiedFiles from '../src/verified-files.ts'
import { memoryAuth } from './auth-double.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'
import { nativeWireCases, type ChatBody } from './native-wire-cases.ts'

afterEach(async () => {
  vi.restoreAllMocks()
  await closeMockServers()
})

nativeWireCases(async (input, store, damage, observer) => {
  const server = await mockServer([{ events: textEvents }])
  const adapter = new PiAiAdapter({
    profiles: () => resolveProfiles({ media: { api: 'openai-completions', baseURL: server.url, apiKeyEnv: 'TEST_KEY', models: [{ id: 'gem', input: ['text', 'image'] }] } }),
    resolveApiKey: () => Promise.resolve('test-key'),
    auth: memoryAuth(),
    resolveAttachments: () => store,
    ...observer ? { onNativeFileReceipt: observer } : {},
  })
  if (damage) {
    const prepare = verifiedFiles.prepareVerifiedFiles
    vi.spyOn(verifiedFiles, 'prepareVerifiedFiles').mockImplementationOnce(async (...args) => {
      const plan = (await prepare(...args))!
      return { ...plan, inject: (payload, bridge, written) => {
        damage(payload as ChatBody)
        return plan.inject(payload, bridge, written)
      } }
    })
  }
  for await (const chunk of adapter.stream({ provider: 'media', model: 'gem', ...input } as unknown as GenerateOptions)) {
    if (chunk.type === 'finish' && chunk.reason.kind === 'error') throw new Error(JSON.stringify(chunk.reason))
  }
  return server.requests[0] as ChatBody
})
