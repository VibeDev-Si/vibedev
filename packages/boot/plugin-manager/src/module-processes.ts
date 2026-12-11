/**
 * VibeDev fork: stopping the processes that run from a profile's installed packages before pnpm rewrites them.
 *
 * With `nodeLinker: hoisted`, pnpm re-imports a package by deleting its directory and renaming a fresh copy into
 * place, and it may re-import a package the operation does not name. On Windows a running executable, and the working
 * directory of a running process, cannot be deleted: the deletion empties everything around them, the rename fails
 * with EPERM, and the package is left half deleted (dsh-film's Bun server, whose executable lives in
 * `node_modules/@oven/bun-windows-x64` and whose working directory is `node_modules/dsh-film/apps/toonflow`).
 *
 * Only descendants of this Host process whose executable lies inside the profile's `node_modules` are stopped, so a
 * process the Host did not start, or one that merely names the directory on its command line, is never touched.
 * POSIX deletes and renames around running files, so nothing is stopped there.
 */
import { execa } from 'execa'
import { join, posix, win32 } from 'node:path'

/** One process as the system lists it. */
export interface ProcessRow {
  pid: number
  parentPid: number
  /** Absent for processes whose image this user cannot read. */
  executablePath?: string
}

/** A stopped process: its id and the executable it ran. */
export interface ModuleProcess {
  pid: number
  executablePath: string
}

/** Injectable process operations, so every decision is testable without a real process tree. */
export interface ModuleProcessInternals {
  platform?: NodeJS.Platform
  /** The process whose descendants are considered; defaults to this process. */
  rootPid?: number
  /** Lists the system's processes. */
  list?: () => Promise<ProcessRow[]>
  /** Terminates one process together with its own descendants. */
  terminate?: (pid: number) => Promise<void>
  /** Whether a process is still running. */
  alive?: (pid: number) => boolean
  /** How long a terminated process may take to disappear. */
  waitMs?: number
}

/** How long a terminated process may take to disappear before the run goes ahead anyway. */
const STOP_WAIT_MS = 5_000
/** Poll cadence while waiting for a terminated process. */
const STOP_POLL_MS = 25
/** Bound on listing the system's processes. */
const LIST_TIMEOUT_MS = 15_000

/**
 * Whether `path` lies inside `dir`, compared case-insensitively on Windows.
 * @param dir The containing directory.
 * @param path The candidate path.
 * @param platform Decides the comparison.
 * @returns True for a path strictly inside the directory.
 */
export function isInside(dir: string, path: string, platform: NodeJS.Platform = process.platform): boolean {
  const paths = platform === 'win32' ? win32 : posix
  const fold = (value: string) => platform === 'win32' ? paths.resolve(value).toLowerCase() : paths.resolve(value)
  const rel = paths.relative(fold(dir), fold(path))
  return rel !== '' && !rel.startsWith('..') && !paths.isAbsolute(rel)
}

/**
 * The descendants of `rootPid` whose executable lies inside `modulesDir`; a selected process's own descendants are
 * stopped with it, so only the outermost one is listed.
 * @param rows The system's processes.
 * @param rootPid The Host process.
 * @param modulesDir The profile's `node_modules`.
 * @param platform Decides path comparison.
 * @returns The processes to stop, outermost first.
 */
export function moduleProcesses(
  rows: readonly ProcessRow[], rootPid: number, modulesDir: string, platform: NodeJS.Platform = process.platform,
): ModuleProcess[] {
  const children = new Map<number, ProcessRow[]>()
  for (const row of rows) {
    // A process listed as its own parent (the idle process) would loop the walk.
    if (row.pid === row.parentPid) continue
    const siblings = children.get(row.parentPid) ?? []
    siblings.push(row)
    children.set(row.parentPid, siblings)
  }
  const selected: ModuleProcess[] = []
  const seen = new Set<number>([rootPid])
  const queue = [...children.get(rootPid) ?? []]
  while (queue.length > 0) {
    const row = queue.shift() as ProcessRow
    if (seen.has(row.pid)) continue
    seen.add(row.pid)
    if (row.executablePath !== undefined && isInside(modulesDir, row.executablePath, platform)) {
      selected.push({ pid: row.pid, executablePath: row.executablePath })
      // Its descendants go with it.
      continue
    }
    queue.push(...children.get(row.pid) ?? [])
  }
  return selected
}

/** The system's processes through CIM, which reports each image path. */
async function listWindowsProcesses(): Promise<ProcessRow[]> {
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = await execa(shell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath | ConvertTo-Json -Compress',
  ], { reject: false, stdin: 'ignore', timeout: LIST_TIMEOUT_MS, windowsHide: true })
  if (result.exitCode !== 0) throw /* plain-error: Both callers print the message as a warning and let pnpm run anyway. */ new Error(`listing processes failed: ${result.stderr.trim() || result.shortMessage || String(result.exitCode)}`)
  const parsed: unknown = JSON.parse(result.stdout.trim() || '[]')
  const list = Array.isArray(parsed) ? parsed : [parsed]
  return list.flatMap((item) => {
    const { ProcessId, ParentProcessId, ExecutablePath } = (item ?? {}) as Record<string, unknown>
    if (typeof ProcessId !== 'number' || typeof ParentProcessId !== 'number') return []
    return [{ pid: ProcessId, parentPid: ParentProcessId, ...typeof ExecutablePath === 'string' && ExecutablePath !== '' ? { executablePath: ExecutablePath } : {} }]
  })
}

/** Terminate one process and its descendants; one that already exited is not an error. */
async function terminateWindowsTree(pid: number): Promise<void> {
  await execa('taskkill', ['/PID', String(pid), '/T', '/F'], { reject: false, stdin: 'ignore', windowsHide: true, timeout: LIST_TIMEOUT_MS })
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

/**
 * Stop the Host's descendants that run from `modulesDir`, waiting until each has exited so its files are released.
 * @param modulesDir The profile's `node_modules`.
 * @param internals Injectable process operations.
 * @returns The processes that were stopped; nothing outside Windows.
 */
export async function stopModuleProcesses(modulesDir: string, internals: ModuleProcessInternals = {}): Promise<ModuleProcess[]> {
  const platform = internals.platform ?? process.platform
  if (platform !== 'win32') return []
  const rows = await (internals.list ?? listWindowsProcesses)()
  const targets = moduleProcesses(rows, internals.rootPid ?? process.pid, modulesDir, platform)
  const terminate = internals.terminate ?? terminateWindowsTree
  const alive = internals.alive ?? processAlive
  for (const target of targets) await terminate(target.pid)
  const deadline = Date.now() + (internals.waitMs ?? STOP_WAIT_MS)
  while (targets.some(target => alive(target.pid)) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, STOP_POLL_MS))
  }
  return targets
}
