/**
 * The Desktop condition the console-holding runner suites never reach: the confinement runner runs in an executable
 * of the GUI subsystem (the app's own, as Node), so it starts without a console. A copy of node.exe whose PE header
 * names the GUI subsystem reproduces that without Electron. A detached parent, which has no console either, starts it
 * the way dsh-subprocess-local does (windowsHide, piped stdio).
 *
 * Where kernel32 exports AllocConsoleWithOptions (build 26100 and later) this exercises the windowless console the
 * runner creates; on earlier builds, the restricted process creating its own console. The test logs which one ran, and
 * the runner's hint for a process that ends with STATUS_DLL_INIT_FAILED names it. Self-skips off Windows, without pwsh,
 * and when Windows refuses to start the modified copy.
 */

import { spawn, spawnSync } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ENCODING_PREAMBLE, resolvePwshPath } from '@deepseek-ai/dsh-pwsh-local'
import type { RunnerConsole } from '../src/console.ts'
import { win32Sync } from '../src/ffi.ts'
import { childExitHint } from '../src/runner-failure.ts'
import { STATUS_DLL_INIT_FAILED } from '../src/win32-abi.ts'

const isWin32 = process.platform === 'win32'
const runnerEntry = fileURLToPath(new URL('../src/runner.ts', import.meta.url))
const parentFixture = fileURLToPath(new URL('./fixtures/console-less-parent.mjs', import.meta.url))
const processTree = fileURLToPath(new URL('./fixtures/process-tree.cjs', import.meta.url))
/** `exit` takes the signed view of 0xC0000142. */
const EXIT_DLL_INIT_FAILED = 'exit -1073741502'

function pwshAvailable(): boolean {
  return spawnSync(resolvePwshPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$true'], { encoding: 'utf8' }).status === 0
}

/**
 * Copy node.exe and mark the copy as a GUI-subsystem executable (IMAGE_SUBSYSTEM_WINDOWS_GUI), which Windows starts
 * without a console.
 */
function guiSubsystemNode(directory: string): string {
  const target = join(directory, 'node-gui.exe')
  copyFileSync(process.execPath, target)
  const descriptor = openSync(target, 'r+')
  try {
    const header = Buffer.alloc(4096)
    readSync(descriptor, header, 0, header.length, 0)
    const peOffset = header.readUInt32LE(0x3C)
    if (header.toString('latin1', peOffset, peOffset + 4) !== 'PE\0\0') throw new Error('node.exe has no PE signature')
    // The optional header follows the 4-byte signature and the 20-byte file header; Subsystem is at offset 68 in it.
    const subsystemOffset = peOffset + 24 + 68
    if (header.readUInt16LE(subsystemOffset) !== 3) throw new Error('node.exe is not a console-subsystem executable')
    const gui = Buffer.alloc(2)
    gui.writeUInt16LE(2, 0)
    writeSync(descriptor, gui, 0, 2, subsystemOffset)
  } finally {
    closeSync(descriptor)
  }
  return target
}

interface Scenario {
  name: string
  /** `gui` starts without a console; `console` is plain node.exe, which windowsHide starts with a console of its own. */
  runner: 'gui' | 'console'
  args: string[]
  /**
   * End the runner once the confined tree printed its `PIDS=` line: terminate a Job holding the runner, call
   * TerminateProcess on the runner alone, or kill its process tree with taskkill.
   */
  kill?: 'job' | 'terminate' | 'taskkill'
}

interface ScenarioResult {
  name: string
  status: number | null
  signal: string | null
  killed: boolean
  stdout: string
  stderr: string
}

/** Run the scenarios through the detached parent and return their results. */
function runDetached(runners: Record<Scenario['runner'], readonly string[]>, scenarios: readonly Scenario[]): Promise<ScenarioResult[]> {
  return new Promise((resolve, reject) => {
    const parent = spawn(process.execPath, [parentFixture, JSON.stringify({ runners, scenarios })], {
      detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    parent.stdout.on('data', (chunk: Buffer) => { stdout.push(chunk) })
    parent.stderr.on('data', (chunk: Buffer) => { stderr.push(chunk) })
    parent.on('error', reject)
    parent.on('close', (status) => {
      const text = Buffer.concat(stdout).toString('utf8').trim()
      if (status !== 0) reject(new Error(`detached parent exited ${String(status)}: ${Buffer.concat(stderr).toString('utf8')}`))
      else resolve(JSON.parse(text) as ScenarioResult[])
    })
  })
}

/** Whether a process id still names a running process; a process this test may not open still exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The process ids a confined tree printed, waited on until all exited or 10 s passed. */
async function survivors(result: ScenarioResult | undefined): Promise<number[]> {
  const pids = (/PIDS=([\d,]+)/u.exec(result?.stdout ?? '')?.[1] ?? '').split(',').map(Number)
  expect(pids, `stdout: ${result?.stdout}\nstderr: ${result?.stderr}`).toHaveLength(4)
  const deadline = Date.now() + 10_000
  while (pids.some(alive) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
  return pids.filter(alive)
}

describe.skipIf(!isWin32 || !pwshAvailable())('confinement runner started without a console (the Desktop condition)', () => {
  let base!: string
  let workspace!: string
  let outside!: string
  let tempRoot!: string
  let runners!: Record<Scenario['runner'], string[]>
  /** Why the GUI-subsystem copy cannot run here, if it cannot. */
  let blocked: string | undefined
  /** The console the restricted process gets from a runner without one on this Windows release. */
  let branch!: Extract<RunnerConsole, 'allocated' | 'none'>

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'dsh-acl-consoleless-'))
    workspace = join(base, 'workspace')
    outside = join(base, 'outside')
    mkdirSync(workspace)
    mkdirSync(outside)
    tempRoot = mkdtempSync(join(tmpdir(), 'dsh-acl-consoleless-temp-'))
    const guiNode = guiSubsystemNode(base)
    // Application control may refuse the modified, no longer validly signed copy.
    const started = spawnSync(guiNode, ['-e', 'process.exit(42)'], { windowsHide: true, timeout: 60_000 })
    if (started.status !== 42) blocked = `the GUI-subsystem node copy did not run (status ${String(started.status)}, ${String(started.error)})`
    runners = { gui: [guiNode, '--import', 'tsx/esm', runnerEntry], console: [process.execPath, '--import', 'tsx/esm', runnerEntry] }
    branch = win32Sync().allocConsoleWithOptions === undefined ? 'none' : 'allocated'
    console.log(blocked ?? `console-less runner: Windows ${release()}; the restricted process gets ${branch === 'allocated'
      ? 'the windowless console the runner created with AllocConsoleWithOptions'
      : 'a console of its own (no AllocConsoleWithOptions on this release)'}`)
  }, 120_000)

  afterAll(() => {
    rmSync(base, { recursive: true, force: true })
    rmSync(tempRoot, { recursive: true, force: true })
  })

  const confined = (mode: 'read-only' | 'workspace-write', argv: readonly string[]): string[] => [
    '--workspace', workspace, '--temp', tempRoot, '--mode', mode, '--', ...argv,
  ]
  const pwsh = (mode: 'read-only' | 'workspace-write', script: string): string[] =>
    confined(mode, [resolvePwshPath(), '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `${ENCODING_PREAMBLE}${script}`])
  const cmd = (mode: 'read-only' | 'workspace-write', script: string): string[] => confined(mode, ['cmd.exe', '/d', '/c', script])

  it('runs both modes with output on the pipes, grandchildren, mirrored exit codes, the hint, the write boundary and tree kills', async (context) => {
    if (blocked !== undefined) context.skip(blocked)
    const node = process.execPath
    const probe = [
      `try { Set-Content -LiteralPath '${outside}\\escape.txt' -Value x -ErrorAction Stop; 'OUTSIDE: written' } catch { 'OUTSIDE: denied' };`,
      "'TEXT: 中文输出';",
      'cmd /c echo GRANDCHILD-CMD;',
      `'GRANDCHILD-NODE: ' + (& '${node}' -p 40+2);`,
    ].join(' ')
    const results = await runDetached(runners, [
      {
        name: 'workspace-write',
        runner: 'gui',
        args: pwsh('workspace-write', [
          `Set-Content -LiteralPath '${workspace}\\inside.txt' -Value ok; 'INSIDE: ' + (Test-Path -LiteralPath '${workspace}\\inside.txt');`,
          probe,
          "[Console]::Error.WriteLine('STDERR-LINE');",
          'exit 7',
        ].join(' ')),
      },
      {
        name: 'read-only',
        runner: 'gui',
        args: pwsh('read-only', [
          "'LANG: ' + $ExecutionContext.SessionState.LanguageMode;",
          `try { Set-Content -LiteralPath '${workspace}\\read-only.txt' -Value x -ErrorAction Stop; 'INSIDE: written' } catch { 'INSIDE: denied' };`,
          probe,
          'exit 3',
        ].join(' ')),
      },
      // A process that ends with STATUS_DLL_INIT_FAILED keeps that exit code and gets the runner's hint.
      { name: 'workspace-write 0xC0000142', runner: 'gui', args: cmd('workspace-write', EXIT_DLL_INIT_FAILED) },
      { name: 'read-only 0xC0000142', runner: 'gui', args: cmd('read-only', EXIT_DLL_INIT_FAILED) },
      { name: 'read-only 0xC0000142 with a console', runner: 'console', args: cmd('read-only', EXIT_DLL_INIT_FAILED) },
      { name: 'read-only exit 5', runner: 'gui', args: cmd('read-only', 'exit 5') },
      // A deadline as dsh-subprocess-local enforces it: terminating the Job that holds the runner.
      { name: 'workspace-write job', runner: 'gui', args: confined('workspace-write', [node, processTree]), kill: 'job' },
      { name: 'read-only job', runner: 'gui', args: confined('read-only', [node, processTree]), kill: 'job' },
      // TerminateProcess on the runner alone: its kill-on-close Job ends the confined tree.
      { name: 'workspace-write terminate', runner: 'gui', args: confined('workspace-write', [node, processTree]), kill: 'terminate' },
      { name: 'read-only terminate', runner: 'gui', args: confined('read-only', [node, processTree]), kill: 'terminate' },
      // The dsh-subprocess-local fallback without a Job: a process-tree kill, here through the product shell.
      { name: 'workspace-write taskkill', runner: 'gui', args: pwsh('workspace-write', `& '${node}' '${processTree}'`), kill: 'taskkill' },
      { name: 'read-only taskkill', runner: 'gui', args: pwsh('read-only', `& '${node}' '${processTree}'`), kill: 'taskkill' },
    ])
    const [workspaceWrite, readOnly, writeInitFailed, readInitFailed, consoleInitFailed, mirrored, ...killed] = results
    console.log(`console-less runner results: ${JSON.stringify(results.map(({ name, status, killed: wasKilled, stdout, stderr }) => ({
      name, status, killed: wasKilled, text: /TEXT: (.*)/u.exec(stdout)?.[1]?.trim(), stderr: stderr.slice(0, 160),
    })))}`)

    expect(workspaceWrite?.status, `stderr: ${workspaceWrite?.stderr}`).toBe(7)
    expect(workspaceWrite?.stdout).toContain('INSIDE: True')
    expect(workspaceWrite?.stdout).toContain('OUTSIDE: denied')
    expect(workspaceWrite?.stdout).toContain('TEXT: 中文输出')
    expect(workspaceWrite?.stdout).toContain('GRANDCHILD-CMD')
    expect(workspaceWrite?.stdout).toContain('GRANDCHILD-NODE: 42')
    expect(workspaceWrite?.stderr.trim()).toBe('STDERR-LINE')
    expect(readFileSync(join(workspace, 'inside.txt'), 'utf8').trim()).toBe('ok')

    expect(readOnly?.status, `stderr: ${readOnly?.stderr}`).toBe(3)
    expect(readOnly?.stdout).toContain('LANG: ConstrainedLanguage')
    expect(readOnly?.stdout).toContain('INSIDE: denied')
    expect(readOnly?.stdout).toContain('OUTSIDE: denied')
    expect(readOnly?.stdout).toContain('GRANDCHILD-CMD')
    expect(readOnly?.stdout).toContain('GRANDCHILD-NODE: 42')
    // The encoding preamble stays silent in ConstrainedLanguage, and nothing else reaches stderr.
    expect(readOnly?.stderr).toBe('')
    expect(existsSync(join(workspace, 'read-only.txt'))).toBe(false)
    expect(existsSync(join(outside, 'escape.txt'))).toBe(false)

    const hint = (console: RunnerConsole) => `${childExitHint(STATUS_DLL_INIT_FAILED, { console, windowsRelease: release() })}\n`
    for (const result of [writeInitFailed, readInitFailed]) {
      expect(result?.status, result?.name).toBe(STATUS_DLL_INIT_FAILED)
      expect(result?.stdout, result?.name).toBe('')
      expect(result?.stderr, result?.name).toBe(hint(branch))
    }
    expect(consoleInitFailed?.status).toBe(STATUS_DLL_INIT_FAILED)
    expect(consoleInitFailed?.stderr).toBe(hint('inherited'))
    expect(mirrored?.status).toBe(5)
    expect(mirrored?.stderr).toBe('')

    expect(killed).toHaveLength(6)
    for (const result of killed) {
      expect(result.killed, result.name).toBe(true)
      expect(await survivors(result), result.name).toEqual([])
    }
  }, 240_000)
})
