/** Product instructions for top-level Web agents that support plugin work. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'

const pluginGuidance = 'You are working in VibeDev. To install a plugin, give its package name and direct the user to '
  + 'Plugins → Add plugin in this app. For a desktop CLI installation, fully quit VibeDev first and use '
  + '`vibedev-app plugin --profile desktop add <package>` if `vibedev-app` is on PATH. '
  + 'The `dsh` command belongs to DeepSeek Harness and its web profile is separate from VibeDev desktop.'

/**
 * A restored top-level Session may predate preset metadata.
 * @param header - Session origin and preset when available.
 * @returns Desktop guidance for eligible Sessions, or an empty section.
 */
export function pluginGuidanceFor(header?: { origin?: string; agentPreset?: string }): string {
  if (!header || header.origin === 'subagent' || header.origin === 'side') return ''
  if (header.agentPreset !== undefined && !['standard', 'ptc', 'cordis'].includes(header.agentPreset)) return ''
  return pluginGuidance
}

/**
 * Register once per prompt service lifetime, independent of preset persona overrides.
 * @param ctx - Web defaults plugin context.
 */
export function registerPluginGuidance(ctx: Context): void {
  ctx.inject(['systemPrompt'], (scope) => {
    scope.systemPrompt.section({
      name: 'vibedev:plugin-guidance',
      order: scope.systemPrompt.getSectionOrder('DELIVERABLE_FILE_REFERENCES'),
      interpolate: false,
      text: ({ session }) => pluginGuidanceFor(session?.header),
    })
  })
}
