/**
 * Sessions of releases that recorded the execution host a person chose without a list of allowed machines. The real
 * exec-host-policy service reads and records the lists, so the cases state what the Session's calls may use.
 */
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type SessionStartSource } from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService, scopedAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as ExecHostPolicy from '@deepseek-ai/dsh-exec-host-policy'
import type { AllowedHost } from '@deepseek-ai/dsh-exec-host-policy'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { SessionId, SessionLogOffset, type SessionEvent, type SessionHeaderMeta } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import ExecHostOptionService from '../src/index.ts'

const LIST = 'plugin:exec-host-policy/allowed-hosts'
const DEV: AllowedHost = { kind: 'exec-host', id: 'ssh-dev', cwd: '/srv/app' }
const LOCAL: AllowedHost = { kind: 'local' }

/** Boot the plugin and the real policy service. The registry holds no host, and any use of one fails the test. */
async function boot(withPolicy = true) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'vd-selected-host-')))
  const ctx = new Context()
  const contacted = vi.fn(() => { throw new Error('the migration contacts no host') })
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
    expect(contacted).not.toHaveBeenCalled()
  })
  await ctx.plugin(MemorySessionDataService)
  ctx.provide('execHosts', { list: () => [], handle: (value: string) => value, define: () => contacted, capabilities: contacted } as never)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: home })
  await ctx.plugin(WorkingDirectory, { defaultDirectory: home })
  if (withPolicy) await ctx.plugin(ExecHostPolicy, ExecHostPolicy.Config({}))
  await ctx.plugin(ExecHostOptionService, { workspaces: join(home, 'workspaces') })
  let sessions = 0
  return {
    ctx, home,
    session: async (meta: SessionHeaderMeta = {}, seed?: readonly SessionEvent[]): Promise<Session> => await createUnpublishedSession(ctx, {
      id: SessionId(`selected-host-${++sessions}`), meta: { cwd: home, ...meta },
      ...seed === undefined ? {} : { seed, inheritedEventCount: SessionLogOffset(seed.length) },
    }),
    /** Create the Agent of a Session as the Agent loop does when it opens one. */
    open: async (session: Session, source: SessionStartSource = 'resume'): Promise<void> => {
      const agent = await scopedAgent(ctx, session)
      const leave = ctx.effect(() => ctx.agents.enter(agent))
      await ctx.agents.announce(agent, source)
      await leave()
    },
  }
}

/** Record a choice of the released New Session option, or its return to this machine. */
function choose(session: Session, cwd: string, host?: { readonly id: string; readonly cwd: string }): void {
  session.append('workspace-root/change', host === undefined ? { cwd } : { cwd, host })
}

/** The payloads of the lists a Session's log records. */
const lists = (session: Session): unknown[] => session.snapshotEvents()
  .flatMap(event => (event.type as string) === LIST ? [event.data] : [])

describe('a Session that selected a host in an earlier release', () => {
  it('may use that host alone once it is opened, in the folder it selected last, and records this once', async () => {
    const { ctx, home, session: create, open } = await boot()
    const session = await create()
    choose(session, home, { id: 'ssh-other', cwd: '/tmp' })
    choose(session, home, { id: 'ssh-dev', cwd: '/srv/app' })
    // What the policy service makes of the released log: every call on the selected host is refused.
    expect(ctx.execHostPolicy.allowedHosts(session)).toEqual([LOCAL])
    await open(session)
    expect(ctx.execHostPolicy.allowedHosts(session)).toEqual([DEV])
    expect(ctx.execHostPolicy.currentHost(session)).toEqual(DEV)
    expect(ctx.execHostPolicy.canSwitchHosts(session)).toBe(false)
    const events = session.snapshotEvents().length
    await open(session)
    expect(session.snapshotEvents()).toHaveLength(events)
    expect(lists(session)).toEqual([{ hosts: [DEV] }])
  })

  it('keeps its host in a fork, also one cut before the list was recorded', async () => {
    const { ctx, home, session: create, open } = await boot()
    const parent = await create()
    choose(parent, home, { id: 'ssh-dev', cwd: '/srv/app' })
    const prefix = parent.snapshotEvents()
    await open(parent)
    const fork = await create({ parentSession: parent.id, isSeeded: true }, prefix)
    await open(fork, 'startup')
    expect(ctx.execHostPolicy.allowedHosts(fork)).toEqual([DEV])
    expect(ctx.execHostPolicy.currentHost(fork)).toEqual(DEV)
  })

  it.each([
    { label: 'this machine alone', hosts: [LOCAL] },
    { label: 'this machine and another host', hosts: [LOCAL, { kind: 'exec-host', id: 'ssh-other', cwd: '/w' }] },
    { label: 'only another host', hosts: [{ kind: 'exec-host', id: 'ssh-other', cwd: '/w' }] },
  ] as { label: string; hosts: AllowedHost[] }[])('never changes a list that names $label', async ({ hosts }) => {
    const { ctx, home, session: create, open } = await boot()
    const session = await create()
    ctx.execHostPolicy.setAllowedHosts(session, hosts)
    // An equal list records nothing, so the record is written as a plugin that narrowed the Session wrote it.
    if (lists(session).length === 0) appendPluginRecord(session, LIST, { hosts })
    choose(session, home, { id: 'ssh-dev', cwd: '/srv/app' })
    const events = session.snapshotEvents()
    await open(session)
    expect(session.snapshotEvents()).toEqual(events)
    expect(ctx.execHostPolicy.allowedHosts(session)).toEqual(hosts)
  })

  it('does not replace a damaged list, which leaves the Session on this machine alone', async () => {
    const { ctx, home, session: create, open } = await boot()
    const session = await create()
    choose(session, home, { id: 'ssh-dev', cwd: '/srv/app' })
    appendPluginRecord(session, LIST, { hosts: 'damaged' } as never)
    await open(session)
    expect(ctx.execHostPolicy.allowedHosts(session)).toEqual([LOCAL])
    expect(lists(session)).toHaveLength(1)
  })

  it('leaves a Session alone that returned to this machine, never chose a host, or runs without the policy service', async () => {
    const { ctx, home, session: create, open } = await boot()
    const returned = await create()
    choose(returned, home, { id: 'ssh-dev', cwd: '/srv/app' })
    choose(returned, home)
    const plain = await create()
    for (const session of [returned, plain]) {
      const events = session.snapshotEvents()
      await open(session)
      expect(session.snapshotEvents()).toEqual(events)
      expect(ctx.execHostPolicy.allowedHosts(session)).toEqual([LOCAL])
    }
    const unrouted = await boot(false)
    const session = await unrouted.session()
    choose(session, unrouted.home, { id: 'ssh-dev', cwd: '/srv/app' })
    await unrouted.open(session)
    expect(lists(session)).toEqual([])
  })
})
