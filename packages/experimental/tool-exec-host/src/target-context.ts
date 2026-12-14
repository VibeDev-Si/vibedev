/** Request-time observations of the selected execution host. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { ExecHostCapabilities } from '@deepseek-ai/dsh-exec-host'
import type { ToolStep } from '@deepseek-ai/dsh-tools'
import type { WorkingDirectoryHost } from '@deepseek-ai/dsh-working-directory'

/** Only bounded, fixed labels from the remote handshake belong in model instructions. */
function platformName(platform: string): string {
  switch (platform) {
    case 'linux': return 'Linux'
    case 'darwin': return 'macOS'
    case 'win32': return 'Windows'
    default: return 'other'
  }
}

function factsText(facts: ExecHostCapabilities): string {
  const sandbox = facts.platform === 'linux' && facts.sandbox.enforcement === 'full' && facts.sandbox.runners.includes('bwrap')
  const fields = [`Target OS: ${platformName(facts.platform)}.`]
  if (facts.platform === 'win32') fields.push('No remote shell is supported on Windows targets.')
  else if (facts.bash === undefined) fields.push('Remote Bash not verified; reconnect with an updated execution service before running commands.')
  else if (!facts.bash) fields.push('Remote Bash unavailable: check /usr/bin/env and bash on the SSH PATH.')
  else fields.push('Remote shell: Bash detected. Use it only if currently offered; calls start a fresh process.')
  if (sandbox) fields.push('Command sandbox available.')
  else fields.push('No command sandbox: confined commands cannot run. File tools enforce their own policy.')
  if (facts.search === undefined) fields.push('File search not verified.')
  else fields.push(facts.search ? 'Remote ripgrep detected.' : 'Remote file search unavailable.')
  return fields.join(' ')
}

/**
 * Resolve a cold selection before the first tool snapshot, never just for opening a Session. No trust dialog,
 * shell command, local fallback or additional RPC on a warm connection. The directory owner reports the path.
 * @param ctx - switch plugin lifetime and registration consumers.
 * @param switchable - whether the model has explicit host controls in addition to the selected target.
 */
export function installTargetContext(ctx: Context, switchable: boolean): void {
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() })
  if (!switchable) {
    // An external selection during generation must not move even a same-name file or program call to another machine.
    const targets = new WeakMap<ToolStep, WorkingDirectoryHost | null>()
    ctx.on('system-prompt/assemble', (_assembly, { agent, toolStep }, next) => {
      if (agent && toolStep && !targets.has(toolStep)) targets.set(toolStep, ctx.workingDirectory.host(agent.session) ?? null)
      return next()
    }, { prepend: true })
    ctx.tools.guard(({ agent, definition, toolStep }) => {
      if (!agent || !toolStep || !definition || definition.host === 'independent' || definition.host === 'explicit') return undefined
      const expected = targets.get(toolStep)
      if (expected === undefined || expected === (ctx.workingDirectory.host(agent.session) ?? null)) return undefined
      return { reason: 'The execution target changed since the request. No operation ran. Check the new target.',
        info: { name: 'HostUnavailableError', code: 'HOST_UNAVAILABLE' } }
    })
  }
  ctx.on('agent/prepare-tools', async ({ agent, signal }) => {
    const target = ctx.workingDirectory.host(agent.session)
    if (!target) return
    const registry = ctx.execHosts
    const handle = registry.handle(target.id)
    if (registry.peekCapabilities(handle) || !registry.list().some(host => host.handle === handle)) return
    const stop = AbortSignal.any([signal, lifetime.signal])
    try {
      await registry.capabilities(handle, { signal: stop })
    } catch {
      // An offline host must not prevent the user from asking for help. Never include transport diagnostics.
      stop.throwIfAborted()
    }
  })
  ctx.systemPrompt.context({
    name: 'tool-exec-host:environment',
    order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY') + 2,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      if (!agent) return ''
      const target = ctx.workingDirectory.host(agent.session)
      if (!target) return ''
      const facts = ctx.execHosts.peekCapabilities(ctx.execHosts.handle(target.id))
      const status = facts ? factsText(facts)
        : 'No verified connection. Do not assume the remote system or command availability. Ask the user to test the connection.'
      const selection = switchable ? '' : ` (${JSON.stringify(target.id)})`
      return `Remote execution${selection}: supported file operations and commands target the selected remote directory. ${status} `
        + 'Use only the tools currently offered. Never substitute a local command or delegate remote work to a local agent. '
        + 'The desktop file tree and terminal stay local.'
    },
  })
}
