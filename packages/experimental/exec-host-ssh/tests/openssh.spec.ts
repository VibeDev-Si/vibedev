import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { commandRunner, connectTimeoutOption, describeEnd, remoteCommand, resolveDestination, shellQuote, sshOptionQuote } from '../src/openssh.ts'

describe('OpenSSH quoting', () => {
  it('single-quotes shell words, including embedded single quotes', () => {
    expect(shellQuote('/opt/it\'s here/daemon.js')).toBe('\'/opt/it\'\\\'\'s here/daemon.js\'')
  })

  it('double-quotes option paths and refuses paths containing double quotes', () => {
    expect(sshOptionQuote('/home/me/known hosts')).toBe('"/home/me/known hosts"')
    expect(() => sshOptionQuote('/a"b')).toThrow('OpenSSH option paths cannot contain double quotes: /a"b')
  })

  it('runs a stdio execution process with quoted executable and daemon paths', () => {
    const remote = { shell: 'posix' as const, node: '/opt/node here', daemonPath: "/opt/it's here/daemon.js", digest: 'expected-digest', ripgrep: undefined }
    const command = remoteCommand(remote)
    expect(command).toContain(`exec ${shellQuote('/opt/node here')} ${shellQuote('--input-type=module')} ${shellQuote('-e')}`)
    expect(command.endsWith(["/opt/it's here/daemon.js", 'serve', '--stdio'].map(shellQuote).join(' '))).toBe(true)
    expect(command).toContain('expected-digest')
    expect(remoteCommand({ ...remote, ripgrep: '/opt/rg here/rg' }).endsWith(
      ["/opt/it's here/daemon.js", 'serve', '--stdio', '--ripgrep', '/opt/rg here/rg'].map(shellQuote).join(' '),
    )).toBe(true)
  })
})

describe('OpenSSH connection timeout', () => {
  it('rounds milliseconds up to whole seconds for ConnectTimeout', () => {
    expect(connectTimeoutOption(10_000)).toBe('ConnectTimeout=10')
    expect(connectTimeoutOption(1500)).toBe('ConnectTimeout=2')
    expect(connectTimeoutOption(1)).toBe('ConnectTimeout=1')
  })
})

describe('OpenSSH helper commands', () => {
  it('preserves home-directory spaces and quoted paths, including the Windows global defaults', async () => {
    const home = join(tmpdir(), 'Test Account')
    const common = join(tmpdir(), 'Program Data')
    const custom = join(tmpdir(), 'SSH custom', 'known hosts')
    const stdout = [
      `userknownhostsfile ${home}/.ssh/known_hosts ~/.ssh/known_hosts2 "${custom}"`,
      'globalknownhostsfile __PROGRAMDATA__\\ssh/ssh_known_hosts __PROGRAMDATA__\\ssh/ssh_known_hosts2',
    ].join('\n')
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('ProgramData', common)
    try {
      const run = async () => ({ exitCode: 0, stdout, stderr: '' })
      await expect(resolveDestination(run, ['ssh'], 'box', new AbortController().signal)).resolves.toMatchObject({
        userKnownHostsFiles: [`${home}/.ssh/known_hosts`, join(home, '.ssh', 'known_hosts2'), custom],
        globalKnownHostsFiles: [join(common, 'ssh', 'ssh_known_hosts'), join(common, 'ssh', 'ssh_known_hosts2')],
      })
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['/custom folder/hosts', 'relative another', '"/missing quote', '/tmp/%h/hosts', '/tmp/${HOME}/hosts'])(
    'refuses ambiguous or unexpanded known-hosts paths: %s', async (path) => {
      const run = async () => ({ exitCode: 0, stdout: `userknownhostsfile ${path}\n`, stderr: '' })
      await expect(resolveDestination(run, ['ssh'], 'box', new AbortController().signal)).rejects.toMatchObject({ code: 'EXEC_HOST_SSH_CONNECTION_FAILED' })
    },
  )

  it.each(['hostkeyalias *.example', 'hostkeyalias a,b', 'hostname name with spaces', 'port 0', 'port 65536'])('rejects an unsafe destination: %s', async (value) => {
    const run = async () => ({ exitCode: 0, stdout: `${value}\n`, stderr: '' })
    await expect(resolveDestination(run, ['ssh'], 'box', new AbortController().signal)).rejects.toMatchObject({ code: 'EXEC_HOST_SSH_CONNECTION_FAILED' })
  })

  it('passes text and binary standard input through unchanged', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalSubprocessRuntime)
    try {
      const run = commandRunner(ctx.subprocess, tmpdir(), 1000, 4096)
      const digest = [process.execPath, '-e', 'process.stdout.write(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(0)).digest("hex"))'] as const
      const bytes = Uint8Array.from({ length: 70_000 }, (_, index) => index % 256)
      const signal = new AbortController().signal
      await expect(run(digest, [], { input: bytes, signal })).resolves.toMatchObject({ exitCode: 0, stdout: createHash('sha256').update(bytes).digest('hex') })
      await expect(run(digest, [], { input: 'text', signal })).resolves.toMatchObject({ stdout: createHash('sha256').update('text').digest('hex') })
      // A command that exits without reading its input is judged by its outcome: input larger than a pipe holds makes the
      // write fail once the command is gone, and that failure is not reported.
      const unread = new Uint8Array(4 * 1024 * 1024)
      await expect(run([process.execPath, '-e', 'process.exit(3)'], [], { input: unread, signal })).resolves.toMatchObject({ exitCode: 3 })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('ssh process end', () => {
  it.each([
    ['Host key verification failed.', 'EXEC_HOST_SSH_HOST_KEY_CHANGED'],
    ['WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nPermission denied (publickey)', 'EXEC_HOST_SSH_HOST_KEY_CHANGED'],
    ['Timeout, server box not responding.', 'EXEC_HOST_SSH_NETWORK_TIMEOUT'],
    ['Connection timed out during banner exchange', 'EXEC_HOST_SSH_NETWORK_TIMEOUT'],
    ['Connection refused', 'EXEC_HOST_SSH_CONNECTION_REFUSED'],
    ['Permission denied (publickey).', 'EXEC_HOST_SSH_AUTH_FAILED'],
    ['Connection reset by peer', 'EXEC_HOST_SSH_CONNECTION_FAILED'],
  ])('classifies an SSH failure: %s', async (diagnostic, code) => {
    const error = await describeEnd('box', Promise.resolve({ exitCode: 255, signal: null }), () => `${diagnostic}\nSECRET=password`)
    expect(error).toMatchObject({ code })
    expect(error.message).not.toContain('SECRET')
  })

  it('distinguishes daemon termination from the SSH client failing to authenticate', async () => {
    const error = await describeEnd('box', Promise.resolve({ exitCode: null, signal: 'SIGTERM' }), () => 'Permission denied')
    expect(error).toMatchObject({ code: 'EXEC_HOST_SSH_DAEMON_START_FAILED' })
    expect(error.message).toContain('SIGTERM')
  })

  it('preserves spawn errors only as the local cause', async () => {
    const cause = new Error('spawn ENOENT SECRET')
    const error = await describeEnd('box', Promise.reject(cause), () => '')
    expect(error).toMatchObject({ code: 'EXEC_HOST_SSH_DAEMON_START_FAILED', cause })
    expect(error.message).not.toContain('SECRET')
  })
})
