/** Top-level desktop guidance should stay scoped even when restoring an older Session. */
import { expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { pluginGuidanceFor, registerPluginGuidance } from '../src/plugin-guidance.ts'

it('keeps desktop installation instructions on supported top-level and rewound Sessions', () => {
  for (const header of [{}, { origin: 'rewind' }, { agentPreset: 'standard' }, { agentPreset: 'ptc' }, { agentPreset: 'cordis' }]) {
    const text = pluginGuidanceFor(header)
    expect(text).toContain('Plugins → Add plugin')
    expect(text).toContain('fully quit VibeDev')
    expect(text.match(/vibedev-app plugin --profile desktop add <package>/gu)).toHaveLength(1)
    expect(text).not.toContain('dsh plugin --profile web')
  }
})

it('leaves child, side, unknown, isolated and Session-less prompts alone', () => {
  expect(pluginGuidanceFor()).toBe('')
  for (const origin of ['subagent', 'side']) {
    expect(pluginGuidanceFor({ origin, agentPreset: 'standard' })).toBe('')
  }
  for (const agentPreset of ['chat', 'minimal', 'third-party']) {
    expect(pluginGuidanceFor({ agentPreset })).toBe('')
  }
})

it('mounts once per prompt service and admits the guidance once across steps', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  registerPluginGuidance(ctx)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, personaPrefix: 'Active preset.' })
  const session = await createUnpublishedSession(ctx, { id: SessionId('guidance'), meta: { agentPreset: 'standard' } })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  expect(renderPrompt(await ctx.systemPrompt.assemble())).toBe('Active preset.')
  const assembly = await ctx.systemPrompt.assemble({ session })
  expect(renderPrompt(assembly)).toBe('Active preset.\n\n' + pluginGuidanceFor({}))
  for (const { message, intent } of assembly.systemUpdates(false)) {
    session.append('system/message', { turn: 1, step: 1, message }, intent)
  }
  expect((await ctx.systemPrompt.assemble({ session })).systemUpdates(false)).toEqual([])
})
