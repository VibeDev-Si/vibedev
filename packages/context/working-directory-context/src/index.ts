/**
 * The Session working directory as required runtime context.
 * @module @deepseek-ai/dsh-working-directory-context
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tool-exec-host'
import type {} from '@deepseek-ai/dsh-tools'
import { WorkingDirectoryError, type WorkingDirectoryHost } from '@deepseek-ai/dsh-working-directory'

/** Cordis plugin name. */
export const name = 'working-directory-context'
/** The prompt registry that carries the entry, and the owner of the directory it names. */
export const inject = ['systemPrompt', 'workingDirectory']

/** Runtime-context entry name. */
const CONTEXT = 'working-directory:current'
const UNAVAILABLE = 'Routing to the selected remote host is unavailable. Do not run tools locally. '
  + 'Ask the user to restore the remote execution extension or start a new local session.'

/** A switchable host has its own context entry; the directory line then describes the local Session. */
function directorySource(ctx: Context, agent: Agent): 'local' | 'unavailable' | WorkingDirectoryHost {
  const selected = ctx.workingDirectory.host(agent.session)
  if (selected === undefined) return 'local'
  const routing = ctx.get('toolExecHosts')
  if (routing === undefined) return 'unavailable'
  return routing.allowHostSwitch ? 'local' : selected
}

/**
 * Keep the required directory entry current and literal even after prompt transforms. If a recorded host loses
 * its routing service, report the missing route instead of a local directory and guard against local fallback.
 * @param ctx - plugin context; its disposal removes the registrations and fails an assembly in progress with
 *   `WorkingDirectoryError` `WORKING_DIRECTORY_UNAVAILABLE`.
 */
export function apply(ctx: Context): void {
  const lifecycle = new AbortController()
  ctx.effect(() => () => {
    lifecycle.abort(new WorkingDirectoryError('working-directory context disposed', 'WORKING_DIRECTORY_UNAVAILABLE'))
  })
  ctx.inject(['tools'], (scope) => {
    scope.tools.guard(({ agent, definition, host }) => {
      if (agent === undefined || definition === undefined || host !== undefined) return undefined
      if (definition.host === 'independent' || definition.host === 'explicit') return undefined
      if (directorySource(ctx, agent) !== 'unavailable') return undefined
      return { reason: UNAVAILABLE, info: { name: 'HostUnavailableError', code: 'HOST_UNAVAILABLE' } }
    })
  })
  const line = (directory: string): string => `Current working directory: ${JSON.stringify(directory)}.`
  const text = (agent: Agent): string => {
    const source = directorySource(ctx, agent)
    if (source === 'unavailable') return UNAVAILABLE
    if (source === 'local') return line(ctx.workingDirectory.get(agent.session))
    return line(source.cwd)
  }
  ctx.systemPrompt.context({
    name: CONTEXT,
    order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY'),
    required: true,
    interpolate: false,
    text: ({ agent }) => agent === undefined ? '' : text(agent),
  })
  ctx.on('system-prompt/assemble', async (_assembly, { agent, signal }, next) => {
    if (agent === undefined) return next()
    if (directorySource(ctx, agent) !== 'unavailable') await ctx.workingDirectory.ensure(agent, signal)
    const assembly = await next()
    lifecycle.signal.throwIfAborted()
    const entry = assembly.contexts.find(candidate => candidate.name === CONTEXT)
    if (entry === undefined) assembly.contexts.unshift({ name: CONTEXT, text: text(agent), interpolate: false })
    else {
      entry.text = text(agent)
      entry.interpolate = false
    }
    return assembly
  }, { prepend: true })
}
