/** SSH checks run the production file operations on a temporary directory, with no transport or daemon process. */
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ExecHostConfirmation, ExecHostContext, ExecHostExecResult, ExecHostRegistry } from '@deepseek-ai/dsh-exec-host'
import { SshHostKeyUntrustedError } from '@deepseek-ai/dsh-exec-host-ssh'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { checkSshHost, issueFor, SshTrustDecision } from '../src/check-host.ts'
import { ManagedSshError } from '../src/managed-store.ts'
import { inProcessRegistry, type InProcessRegistry } from './fixtures/in-process-registry.ts'

const fingerprint = `SHA256:${'A'.repeat(43)}`
const key = { type: 'ED25519', fingerprint }
const question: ExecHostConfirmation = {
  hostname: 'build.example.test', port: 2222, keys: [key], detail: 'Trust the SSH host key of private-host-key-alias?',
}
const scope = 'saved:build:revision-1'
const untrusted = new SshHostKeyUntrustedError('private transport transcript')
const confined = { runners: ['bwrap'], enforcement: 'full' } as const
const success: ExecHostExecResult = {
  exitCode: 0, signal: null, stdout: 'private stdout', stderr: 'private stderr', stdoutTruncated: false, stderrTruncated: false,
  sandbox: { mode: 'read-only', enforcement: 'full', denied: false },
}

afterEach(() => { vi.restoreAllMocks() })

/** Observe the actual file operations and permission probe. Refuse even a transient write, including a deleted canary. */
async function probe(platform: string = process.platform, run: {
  platform?: string
  mode?: ExecHostContext['sandbox']['mode']
  enforcement?: ExecHostContext['sandbox']['enforcement']
} = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'vd-host-check-')))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
  const folder = join(home, 'project data $(not-a-command)')
  await mkdir(folder)
  await writeFile(join(folder, 'notes'), 'untouched')
  const local = inProcessRegistry([], { cwd: folder, home })
  const capabilities = vi.fn<ExecHostRegistry['capabilities']>(async (handle, options) => ({
    ...await local.capabilities(handle, options), platform, bash: platform !== 'win32', search: platform === 'linux',
    sandbox: platform === 'linux' ? confined : { runners: [], enforcement: 'none' },
  }))
  const permission = vi.fn(access)
  const list = vi.fn(readdir)
  const execute = vi.fn<ExecHostContext['exec']>(async () => success)
  const refused = vi.fn((name: PropertyKey): never => { throw new Error(`Unexpected filesystem operation: ${String(name)}`) })
  const requests: unknown[] = []
  const define: InProcessRegistry['define'] = (fn, options) => {
    const observed: typeof fn = (args, env) => {
      const fs = new Proxy(env.fs, {
        get(target, name) {
          if (name === 'access') return permission
          if (name === 'readdir') return list
          if (name === 'stat' || name === 'lstat' || name === 'realpath') return target[name]
          return refused(name)
        },
      })
      const sandbox = { ...env.sandbox, mode: run.mode ?? 'read-only', enforcement: run.enforcement ?? 'full' }
      return fn(args, { ...env, fs, platform: run.platform ?? platform, sandbox, exec: execute, ripgrep: '/fixture/rg' })
    }
    const invoke = local.define(observed, options)
    return (handle, args, call) => {
      requests.push({ handle, args, sandbox: call.sandbox, awaitStop: call.awaitStop })
      return invoke(handle, args, call)
    }
  }
  ctx.provide('execHosts', { ...local, capabilities, define })
  const stop = new AbortController()
  const input = {
    registry: ctx.execHosts, handle: 'ssh-build', directory: folder, scope,
    decision: new SshTrustDecision(), fingerprint: null, signal: stop.signal,
  }
  return { input, folder, home, capabilities, requests, permission, list, refused, stop, execute }
}

describe('SSH directory check', () => {
  it.each([
    { platform: 'linux', read: 5, write: 3, writable: true, search: true, sandbox: true, bash: 'verified' },
    { platform: 'darwin', read: 5, write: 3, writable: true, search: false, sandbox: false, bash: 'restricted' },
    { platform: 'win32', read: 4, write: 2, writable: false, search: false, sandbox: false, bash: 'unavailable' },
  ])('lists the folder and checks access without writing on $platform', async ({ platform, read, write, writable, search, sandbox, bash }) => {
    const { input, folder, requests, permission, list, refused, execute } = await probe(platform)
    if (!writable) permission.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('read only'))
    await expect(checkSshHost(input)).resolves.toEqual({ kind: 'verified', platform, directory: folder, writable, search, sandbox, bash })
    expect(requests).toMatchObject([
      { handle: input.handle, args: { op: 'resolve', path: folder } },
      { handle: input.handle, args: { op: 'list', path: folder } },
      { handle: input.handle, args: { folder }, awaitStop: true, sandbox: { mode: 'read-only', workspaceRoot: folder } },
    ])
    expect(list).toHaveBeenCalledOnce()
    expect(permission.mock.calls).toEqual([[folder, read], [folder, write]])
    if (sandbox) {
      expect(execute).toHaveBeenCalledExactlyOnceWith([
        '/usr/bin/env', '-u', 'BASH_ENV', '-u', 'ENV', '-u', 'SHELLOPTS', '-u', 'BASHOPTS', '-u', 'BASH_FUNC_:%%',
        'bash', '--noprofile', '--norc', '-c', ':',
      ], { cwd: '/' })
    } else expect(execute).not.toHaveBeenCalled()
    expect(refused).not.toHaveBeenCalled()
    expect(await readdir(folder)).toEqual(['notes'])
    expect(await readFile(join(folder, 'notes'), 'utf8')).toBe('untouched')
  })

  it('starts at the daemon home rather than its cwd when no directory was supplied', async () => {
    const { input, home, list } = await probe()
    await expect(checkSshHost({ ...input, directory: '' })).resolves.toMatchObject({ kind: 'verified', directory: home })
    expect(list).toHaveBeenCalledWith(home, expect.anything())
  })

  it('rejects missing, non-directory and unreadable paths before checking writability', async () => {
    const { input, folder, list, permission, execute } = await probe('linux')
    const failure = { kind: 'failed', issue: 'directory' }
    for (const path of ['missing', 'notes']) {
      await expect(checkSshHost({ ...input, directory: join(folder, path) })).resolves.toEqual(failure)
    }
    expect(list).not.toHaveBeenCalled()
    list.mockRejectedValueOnce(Object.assign(new Error('private path'), { code: 'EACCES' }))
    await expect(checkSshHost(input)).resolves.toEqual(failure)
    expect(list).toHaveBeenCalledOnce()
    expect(permission).not.toHaveBeenCalled()
    permission.mockRejectedValueOnce(new Error('no traversal'))
    await expect(checkSshHost(input)).resolves.toEqual(failure)
    expect(permission).toHaveBeenCalledExactlyOnceWith(folder, 5)
    expect(execute).not.toHaveBeenCalled()
  })
})

describe('confined Bash check', () => {
  it('keeps old capabilities unknown even if the daemon supplies a ripgrep path and a sandbox', async () => {
    const { input, folder, home, capabilities, execute } = await probe('linux')
    capabilities.mockResolvedValueOnce({ platform: 'linux', cwd: folder, home, sandbox: confined })
    await expect(checkSshHost(input)).resolves.toEqual({
      kind: 'verified', directory: folder, platform: 'linux', writable: true, search: null, sandbox: true, bash: 'unknown',
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    { sandbox: { runners: [], enforcement: 'none' }, bash: true, expected: 'restricted' },
    { sandbox: { runners: [], enforcement: 'full' }, bash: true, expected: 'restricted' },
    { sandbox: { runners: ['landlock'], enforcement: 'full' }, bash: true, expected: 'restricted' },
    { sandbox: confined, bash: false, expected: 'unavailable' },
  ] as const)('does not launch when the handshake cannot confirm Bash or confinement: %j', async ({ sandbox, bash, expected }) => {
    const { input, folder, home, capabilities, execute } = await probe('linux')
    capabilities.mockResolvedValueOnce({ platform: 'linux', cwd: folder, home, sandbox, bash, search: false })
    await expect(checkSshHost(input)).resolves.toMatchObject({ kind: 'verified', directory: folder, bash: expected, search: false })
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([{ mode: 'danger-full-access' }, { mode: 'workspace-write' }, { enforcement: 'none' }, { platform: 'darwin' }] as const)(
    'rechecks the actual run before executing when the handshake promised confinement: %j', async (run) => {
      const { input, execute } = await probe('linux', run)
      await expect(checkSshHost(input)).resolves.toMatchObject({ kind: 'verified', sandbox: false, bash: 'restricted' })
      expect(execute).not.toHaveBeenCalled()
    },
  )

  it.each([
    { exitCode: 127, bash: 'unavailable' },
    { signal: 'SIGKILL', bash: 'unknown' },
    { sandbox: { mode: 'read-only', enforcement: 'full', denied: true }, bash: 'restricted' },
    { sandbox: { mode: 'read-only', enforcement: 'none', denied: false }, bash: 'restricted' },
    { sandbox: { mode: 'danger-full-access', denied: false }, bash: 'restricted' },
  ] as const)('never treats an unsuccessful or unconfined check as proof of capability: %j', async ({ bash, ...details }) => {
    const { input, execute } = await probe('linux')
    execute.mockResolvedValueOnce({ ...success, ...details })
    await expect(checkSshHost(input)).resolves.toMatchObject({ kind: 'verified', writable: true, bash })
    expect(execute).toHaveBeenCalledOnce()
  })

  it.each([
    ['SANDBOX_UNAVAILABLE', 'restricted', false], ['SANDBOX_DENIED', 'restricted', true], ['OTHER', 'unknown', true],
  ] as const)('keeps directory results but not private diagnostics on %s', async (code, bash, sandbox) => {
    const { input, folder, execute } = await probe('linux')
    execute.mockRejectedValueOnce(Object.assign(new Error('private stderr'), { code }))
    await expect(checkSshHost(input)).resolves.toEqual({
      kind: 'verified', directory: folder, platform: 'linux', writable: true, search: true, sandbox, bash,
    })
    expect(execute).toHaveBeenCalledOnce()
  })

  it('returns directory results when the command exceeds its budget, without waiting for the connection timeout', async () => {
    const { input, execute } = await probe('linux')
    const entered = Promise.withResolvers<undefined>()
    const stalled = Promise.withResolvers<ExecHostExecResult>()
    execute.mockImplementationOnce(() => { entered.resolve(undefined); return stalled.promise })
    vi.useFakeTimers()
    try {
      const checking = checkSshHost(input)
      await entered.promise
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(checking).resolves.toMatchObject({ kind: 'verified', writable: true, bash: 'unknown' })
    } finally {
      stalled.resolve(success)
      vi.useRealTimers()
    }
  })

  it('honors cancellation even when the daemon finishes successfully before its stop request arrives', async () => {
    const { input, stop, execute } = await probe('linux')
    execute.mockImplementationOnce(async () => { stop.abort(); return success })
    await expect(checkSshHost(input)).rejects.toBeInstanceOf(DOMException)
    expect(execute).toHaveBeenCalledOnce()
  })
})

describe('host key questions', () => {
  it('returns only the public question, retaining a snapshot of the original provider identity', () => {
    const decision = new SshTrustDecision()
    const prompt = { ...question, keys: [{ ...key }] }
    const displayed = decision.ask(scope, prompt)
    expect(displayed).toEqual({ kind: 'trust', hostname: question.hostname, port: question.port, keys: [key] })
    prompt.detail = 'different alias'
    prompt.keys[0]!.type = 'RSA'
    expect(decision.take(scope, fingerprint)).toEqual(question)
    expect(() => decision.take(scope, fingerprint)).toThrow(ManagedSshError)
  })

  it.each([
    { keys: [] }, { keys: [key, key] }, { keys: [{ ...key, fingerprint: 'SHA256:short' }] },
    { keys: [{ ...key, type: 'ED25519\nRSA' }] }, { keys: [{ ...key, type: 'X'.repeat(65) }] },
    { port: 0 }, { port: 65536 }, { port: 22.5 }, { hostname: '' }, { hostname: 'x'.repeat(254) },
    { hostname: 'host\r\nother' }, { hostname: 'host\u202etest' },
  ])('refuses a malformed provider question: %j', (override) => {
    const decision = new SshTrustDecision()
    expect(() => decision.ask(scope, { ...question, ...override })).toThrow(expect.objectContaining({ issue: 'changed' }))
    expect(() => decision.take(scope, fingerprint)).toThrow(ManagedSshError)
  })

  it('consumes mismatched, expired, cancelled and superseded questions instead of allowing a second guess', () => {
    const decision = new SshTrustDecision()
    const now = vi.spyOn(performance, 'now').mockReturnValue(25)
    const changed = new ManagedSshError('changed')
    expect(() => decision.take(scope, fingerprint)).toThrow(changed)
    decision.ask(scope, question)
    expect(() => decision.take('saved:build:revision-2', fingerprint)).toThrow(changed)
    expect(() => decision.take(scope, fingerprint)).toThrow(changed)
    decision.ask(scope, question)
    expect(() => decision.take(scope, `SHA256:${'B'.repeat(43)}`)).toThrow(changed)
    expect(() => decision.take(scope, fingerprint)).toThrow(changed)
    decision.ask(scope, question)
    now.mockReturnValue(120_026)
    expect(() => decision.take(scope, fingerprint)).toThrow(changed)
    decision.ask(scope, question)
    decision.clear()
    expect(() => decision.take(scope, fingerprint)).toThrow(changed)
    decision.ask(scope, question)
    expect(decision.take('other', null)).toBeUndefined()
    expect(() => decision.take(scope, fingerprint)).toThrow(changed)
  })

  it.each([
    ['network host', { hostname: 'other.example.test' }], ['port', { port: 22 }],
    ['HostKeyAlias', { detail: 'Trust the SSH host key of another-alias?' }],
    ['key type', { keys: [{ ...key, type: 'RSA' }] }], ['extra key', { keys: [key, key] }],
    ['key rotation', { keys: [{ ...key, fingerprint: `SHA256:${'B'.repeat(43)}` }] }],
  ] as const)('never accepts a changed %s with a prior approval', async (_field, replacement) => {
    const { input, capabilities, requests } = await probe()
    input.decision.ask(scope, question)
    const answers: boolean[] = []
    capabilities.mockImplementationOnce(async (_handle, { confirm }) => {
      answers.push(await confirm!({ ...question, ...replacement }))
      throw untrusted
    })
    await expect(checkSshHost({ ...input, fingerprint })).resolves.toEqual({ kind: 'failed', issue: 'changed' })
    expect(answers).toEqual([false])
    expect(requests).toEqual([])
  })

  it('permits only one confirmation per connection attempt', async () => {
    const { input, capabilities } = await probe()
    input.decision.ask(scope, question)
    const answers: boolean[] = []
    capabilities.mockImplementationOnce(async (_handle, { confirm }) => {
      answers.push(await confirm!(question))
      answers.push(await confirm!(question))
      throw untrusted
    })
    await expect(checkSshHost({ ...input, fingerprint })).resolves.toEqual({ kind: 'failed', issue: 'changed' })
    expect(answers).toEqual([true])
  })

  it('does not turn a different failure after a question into a trust prompt', async () => {
    const { input, capabilities } = await probe()
    capabilities.mockImplementationOnce(async (_handle, { confirm }) => {
      await confirm!(question)
      throw new HarnessError('private auth transcript', 'EXEC_HOST_SSH_AUTH_FAILED')
    })
    await expect(checkSshHost(input)).resolves.toEqual({ kind: 'failed', issue: 'auth' })
    expect(() => input.decision.take(scope, fingerprint)).toThrow(ManagedSshError)
  })

  it('stops a late confirmation on cancellation without granting trust', async () => {
    const { input, capabilities, stop, requests } = await probe()
    const reason = new Error('request ended')
    input.decision.ask(scope, question)
    capabilities.mockImplementationOnce(async (_handle, { confirm }) => {
      stop.abort(reason)
      await confirm!(question)
      throw untrusted
    })
    await expect(checkSshHost({ ...input, fingerprint })).rejects.toBe(reason)
    expect(requests).toEqual([])
    expect(() => input.decision.take(scope, fingerprint)).toThrow(ManagedSshError)
  })
})

describe('SSH issue classification', () => {
  it.each([
    ['EXEC_HOST_SSH_NETWORK_TIMEOUT', 'timeout'], ['EXEC_HOST_SSH_CONNECTION_REFUSED', 'network'],
    ['EXEC_HOST_SSH_CONNECTION_FAILED', 'network'], ['EXEC_HOST_SSH_AUTH_FAILED', 'auth'],
    ['EXEC_HOST_SSH_HOST_KEY_CHANGED', 'changed'], ['EXEC_HOST_SSH_HOST_KEY_UNTRUSTED', 'changed'],
    ['EXEC_HOST_SSH_NODE_NOT_FOUND', 'node'], ['EXEC_HOST_SSH_NODE_UNSUPPORTED', 'node'],
    ['EXEC_HOST_SSH_NODE_BOOTSTRAP_FAILED', 'node'], ['EXEC_HOST_SSH_DEPENDENCY_MISSING', 'dependency'],
    ['EXEC_HOST_PROTOCOL_UNSUPPORTED', 'protocol'], ['EXEC_HOST_DAEMON_UPGRADE_REQUIRED', 'protocol'],
    ['EXEC_HOST_WIRE_INCOMPATIBLE', 'protocol'], ['EXEC_HOST_SSH_DAEMON_INCOMPATIBLE', 'protocol'],
    ['EXEC_HOST_SSH_DAEMON_START_FAILED', 'daemon'], ['EXEC_HOST_SSH_BOOTSTRAP_FAILED', 'daemon'],
    ['FS_NOT_DIRECTORY', 'directory'], ['FS_NOT_FOUND', 'directory'], ['FS_PERMISSION_DENIED', 'directory'],
  ] as const)('preserves %s behind filesystem and connection wrappers as %s', (code, issue) => {
    const cause = new HarnessError('private transcript', code)
    const transport = new HarnessError('transport', 'EXEC_HOST_UNREACHABLE', { cause })
    expect(issueFor(new HarnessError('file read', 'FS_IO_ERROR', { cause: transport }))).toBe(issue)
  })

  it('uses safe fallbacks for uncoded, cyclic and cancelled failures', () => {
    const cyclic = new Error('private path')
    cyclic.cause = cyclic
    expect(issueFor(cyclic)).toBe('unknown')
    expect(issueFor('raw transcript')).toBe('unknown')
    expect(issueFor(new Error('wrapper', { cause: new ManagedSshError('key') }))).toBe('key')
    expect(issueFor(new DOMException('deadline', 'TimeoutError'))).toBe('timeout')
    expect(issueFor(new DOMException('closed', 'AbortError'))).toBe('cancelled')
    expect(issueFor(new HarnessError('unreachable', 'EXEC_HOST_UNREACHABLE'))).toBe('network')
    expect(issueFor(new HarnessError('file read', 'FS_IO_ERROR'))).toBe('directory')
  })
})
