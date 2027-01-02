/** Contribute SSH-config aliases through the single-destination SSH provider and follow changes to the configuration. */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { FiberState, type Context, type Fiber } from '@deepseek-ai/cordis'
import ExecHostRegistry from '@deepseek-ai/dsh-exec-host'
import schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { expandHomePath } from '@deepseek-ai/dsh-home-paths'
import * as SshExecHost from '@deepseek-ai/dsh-exec-host-ssh'
import { discoverHosts } from './discover.ts'
import { DirectoryWatch } from './watch.ts'

/** Cordis plugin name. */
export const name = 'exec-host-ssh-config'
/** Registry populated by the SSH child providers, and the subprocess runtime every child provider injects. */
export const inject = ['execHosts', 'subprocess']

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host-only SSH provider factory. Draft probes never enter the Session registry. */
    sshHostProviders: SshHostProviders
  }
}

/** Single-host SSH settings after schema validation. */
export type SshProviderProfile = SshExecHost.Config

/** Factory shared by SSH discovery sources attached to this execution registry. */
export interface SshHostProviders {
  /**
   * List aliases across loaded OpenSSH configuration files.
   * @returns handles contributed by discovery, not by other transports.
   */
  aliases(): readonly string[]
  /**
   * Track a separate configuration source for its lifetime.
   * @param source - reads only handles from this source's active child providers.
   * @returns a disposer that stops including these aliases.
   */
  include(source: () => readonly string[]): () => void
  /**
   * Validate a profile before registering it.
   * @param input - local SSH profile.
   * @returns the validated provider configuration.
   */
  create(input: Partial<SshProviderProfile>): SshProviderProfile
  /**
   * Register one saved profile for selection in Sessions.
   * @param profile - a validated local profile.
   * @param verify - recheck the private configuration and identity before invoking OpenSSH.
   * @returns a lease on the live registration.
   */
  mount(profile: SshProviderProfile, verify?: () => Promise<void>): Promise<{ dispose(): Promise<void> }>
  /**
   * Test a draft without publishing it to Sessions.
   * @param profile - one temporary profile.
   * @param verify - recheck the draft configuration and identity before invoking OpenSSH.
   * @returns a private registry and its teardown.
   */
  preview(profile: SshProviderProfile, verify?: () => Promise<void>): Promise<{ registry: ExecHostRegistry; dispose(): Promise<void> }>
}

/** Discovery source and common SSH-provider configuration. */
export interface Config {
  /** User SSH configuration; Include paths follow OpenSSH's user-directory rules. */
  file: string
  /** Stable prefix used before each declared Host alias. */
  handlePrefix?: string
  /** Optional alias allowlist; an empty list selects all concrete aliases. */
  hosts: string[]
  /** Milliseconds without further changes to the watched files and directories before discovery runs again. */
  debounceMs: number
  /** Common daemon and transport settings; each alias supplies host, handle, displayName and configFile. */
  ssh: Omit<Partial<SshExecHost.Config>, 'host' | 'handle' | 'displayName' | 'configFile'>
}

/* v8 ignore next 3 -- the SSH Config object is enforced by the config-catalog gate. */
if (SshExecHost.Config.dict === undefined) {
  throw new Error('SSH provider does not expose an object configuration schema')
}
const sharedSshFields = Object.fromEntries(
  Object.entries(SshExecHost.Config.dict).filter(([field]) => !['host', 'handle', 'displayName', 'configFile'].includes(field)),
)
// The dictionary projection preserves the SSH schema's validation and defaults.
const sharedSshConfig = schema.object(sharedSshFields) as schema<Config['ssh']>

/** Loader configuration and defaults. */
export const Config: schema<Config> = schema.object({
  file: schema.string().default(join(homedir(), '.ssh', 'config')),
  handlePrefix: schema.string().default('ssh-'),
  hosts: schema.array(schema.string()).default([]),
  debounceMs: schema.natural().max(2_147_483_647).default(100),
  ssh: sharedSshConfig.default({}),
})
const objectFields = z.looseObject({})
const configSchema = z.object({
  file: z.string().min(1), handlePrefix: z.string().min(1).default('ssh-'), hosts: z.array(z.string().min(1)),
  debounceMs: z.number().int().nonnegative().max(2_147_483_647),
  ssh: objectFields.default({}),
}).strict()

function assertKnownSshFields(input: Record<string, unknown>, fields: Record<string, schema>, prefix = ''): void {
  for (const [field, value] of Object.entries(input)) {
    const path = `${prefix}${field}`
    const fieldSchema = fields[field]
    if (fieldSchema === undefined || !Object.hasOwn(fields, field)) throw new schema.ValidationError(`Unknown SSH configuration field: ${path}`, {})
    const nested = fieldSchema.dict
    if (nested !== undefined) assertKnownSshFields(objectFields.parse(value), nested, `${path}.`)
  }
}

/**
 * Register configured aliases without connecting to their destinations, then follow changes to the configuration
 * files until the provider is disposed.
 * @param ctx - owns the SSH child providers, their registrations and the file watchers.
 * @param config - local discovery source and common SSH settings.
 * @returns when all alias configurations have been admitted and watching has started.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const parsed = configSchema.parse(config)
  for (const field of ['host', 'handle', 'displayName', 'configFile']) {
    if (field in parsed.ssh) throw new Error(`ssh.${field} is supplied by the SSH configuration provider`)
  }
  assertKnownSshFields(parsed.ssh, sharedSshFields)
  // Validate shared settings even when discovery contributes no execution hosts.
  const common = SshExecHost.Config({ ...parsed.ssh, host: 'configuration-validation' })
  if (common.node !== undefined && common.bootstrap?.node?.file !== undefined) {
    throw new schema.ValidationError('Configure either ssh.node or ssh.bootstrap.node.file, not both.', {})
  }
  const file = resolve(expandHomePath(parsed.file))
  // OpenSSH reads no user configuration when ~/.ssh/config is absent; any other configured file must exist.
  const optional = file === join(homedir(), '.ssh', 'config')
  const select = (aliases: readonly string[]): readonly string[] =>
    parsed.hosts.length === 0 ? aliases : parsed.hosts.filter(host => aliases.includes(host))
  const children = new Map<string, Fiber<void>>()
  let disposed = false

  /** Remove the children of unselected aliases, then add children for selected aliases whose handles are free. */
  async function reconcile(selected: readonly string[], loading: boolean): Promise<void> {
    for (const [host, child] of children) {
      if (selected.includes(host)) continue
      children.delete(host)
      if (parsed.hosts.includes(host)) ctx.logger.warn('SSH Host alias "%s" is no longer declared in %s; its execution host is removed', host, file)
      await child.dispose()
    }
    for (const host of selected) {
      if (disposed) return
      const handle = ctx.execHosts.handle(`${parsed.handlePrefix}${host}`)
      // A handle registered by another provider stays with that provider.
      if (children.has(host) || ctx.execHosts.list().some(execHost => execHost.handle === handle)) continue
      try {
        const child = ctx.use(SshExecHost, SshExecHost.Config(Object.assign({}, common, {
          host, handle, displayName: host, configFile: file,
        })))
        children.set(host, child)
        await child
      } catch (error) {
        if (loading) throw error
        await children.get(host)?.dispose()
        children.delete(host)
        ctx.logger.warn('Cannot add SSH Host alias "%s" from %s: %s', host, file, error)
      }
    }
  }

  let watched = new Set<string>()
  const aliases = await discoverHosts(file, { optional, directories: watched })
  for (const requested of parsed.hosts) {
    if (!aliases.includes(requested)) throw new Error(`SSH Host alias "${requested}" is not declared in ${file}`)
  }
  await reconcile(select(aliases), true)

  // The provider, not a settings client, owns the SSH plugin and its constructor identity.
  const source = (): string[] => Array.from(children).flatMap(([alias, child]) =>
    child.state === FiberState.ACTIVE ? [`${parsed.handlePrefix}${alias}`] : [])
  const sources = new Set<() => readonly string[]>([source])
  const managed = (verify?: () => Promise<void>) => ({
    name: 'managed-ssh-provider', inject: SshExecHost.inject, Config: SshExecHost.Config,
    apply: (scope: Context, config: SshProviderProfile) => { SshExecHost.apply(scope, config, verify) },
  })
  const providers: SshHostProviders = {
    aliases: () => Array.from(sources).flatMap(read => read()),
    include(read) {
      sources.add(read)
      return () => { sources.delete(read) }
    },
    create: input => SshExecHost.Config(input),
    async mount(profile, verify) {
      const child = ctx.use(managed(verify), profile)
      try {
        await child
        if (child.state !== FiberState.ACTIVE) {
          throw new SshExecHost.SshExecHostError('EXEC_HOST_SSH_DEPENDENCY_MISSING', 'SSH registration requires a local subprocess provider')
        }
        return { dispose: child.dispose }
      } catch (error) {
        await child.dispose()
        throw error
      }
    },
    async preview(profile, verify) {
      const isolated = ctx.isolate('execHosts')
      const owner = isolated.use(ExecHostRegistry)
      try {
        await owner
        const child = owner.ctx.use(managed(verify), profile)
        await child
        const registry = isolated.get('execHosts')
        if (!registry || child.state !== FiberState.ACTIVE) {
          throw new SshExecHost.SshExecHostError('EXEC_HOST_SSH_DEPENDENCY_MISSING', 'The SSH preview registry did not start')
        }
        return { registry, dispose: owner.dispose }
      } catch (error) {
        await owner.dispose()
        throw error
      }
    },
  }
  // Multiple source files with distinct prefixes can share a registry. Elect one live owner even during hot reload.
  let subscribed: SshHostProviders | undefined
  let leave: (() => void) | undefined
  const share = (): void => {
    if (disposed) return
    const current = ctx.get('sshHostProviders')
    if (current && current === subscribed) return
    leave?.()
    leave = undefined
    if (!current) {
      subscribed = providers
      ctx.provide('sshHostProviders', providers)
    } else {
      subscribed = current
      if (current !== providers) leave = current.include(source)
    }
  }
  share()
  ctx.on('internal/service', (key) => { if (key === 'sshHostProviders' && ctx.fiber.state === FiberState.ACTIVE) share() })
  ctx.effect(() => () => { disposed = true; leave?.() }, 'exec-host-ssh-config.alias-source')

  /** Discover again; a failure keeps the current aliases and adds the directories it reached to the watched set. */
  async function reload(): Promise<void> {
    const found = new Set<string>()
    let current: readonly string[] | undefined
    let failure: unknown
    try {
      current = await discoverHosts(file, { optional, directories: found })
    } catch (error) {
      failure = error
    }
    if (disposed) return
    if (current === undefined) ctx.logger.warn('Keeping the SSH Host aliases discovered before the last change: %s', failure)
    watched = current === undefined ? new Set([...watched, ...found]) : found
    const rewatched = await watches.update(watched)
    try {
      if (current !== undefined) await reconcile(select(current), false)
    } finally {
      // A new watcher can miss a change made while it starts, so rediscover once more even when reconciling failed.
      if (rewatched) schedule()
    }
  }

  let work: Promise<unknown> = Promise.resolve()
  let timer: NodeJS.Timeout | undefined
  const schedule = (): void => {
    if (disposed) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      work = work.then(reload).catch((error: unknown) => {
        // The next change starts another rediscovery.
        ctx.logger.warn('SSH configuration rediscovery failed: %s', error)
      })
    }, parsed.debounceMs)
  }
  const watches = new DirectoryWatch(schedule, (directory, error) => {
    ctx.logger.warn('Cannot watch %s for SSH configuration changes: %s', directory, error)
  })
  ctx.effect(() => async () => {
    disposed = true
    clearTimeout(timer)
    try {
      await work
    } finally {
      watches.close()
    }
  }, 'exec-host-ssh-config.watch')
  work = watches.update(watched)
  await work
  // A change made before a new watcher started reporting, which on macOS is shortly after it is created, is read by one
  // more discovery after the debounce time; reloads that change the watched directories do the same.
  schedule()
}
