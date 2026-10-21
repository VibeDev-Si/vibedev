// The Desktop launch chain without Electron. This script runs detached, so it has no console, and starts the
// confinement runner the way dsh-subprocess-local starts processes (windowsHide, piped stdio). The `gui` runner is an
// executable of the GUI subsystem, which Windows starts without a console, as it does the Desktop app; the `console`
// runner is plain node.exe, which windowsHide starts with a console of its own.
// Input: one JSON argument
//   { runners: { gui: string[], console: string[] }, scenarios: Array<{ name, runner, args: string[], kill? }> }.
// A scenario with `kill` ends the runner once its stdout shows a `PIDS=` line (or after 30 s): `job` terminates a
// kill-on-close Job holding the runner, as dsh-subprocess-local does on a deadline (the runner is assigned right after
// it starts, before it can start its child); `terminate` calls TerminateProcess on the runner alone; `taskkill` ends
// its process tree, the dsh-subprocess-local fallback without a Job.
// Output: one JSON line, an array of { name, status, signal, killed, stdout, stderr } in scenario order.
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const { runners, scenarios } = JSON.parse(process.argv[2])

let jobApi
function win32() {
  if (jobApi !== undefined) return jobApi
  const koffi = createRequire(import.meta.url)('koffi')
  const kernel32 = koffi.load('kernel32.dll')
  const bind = (name, result, args) => kernel32.func('__stdcall', name, result, args)
  jobApi = {
    createJobObjectW: bind('CreateJobObjectW', 'void *', ['void *', 'void *']),
    setInformationJobObject: bind('SetInformationJobObject', 'int', ['void *', 'int', 'void *', 'uint32']),
    openProcess: bind('OpenProcess', 'void *', ['uint32', 'int', 'uint32']),
    assignProcessToJobObject: bind('AssignProcessToJobObject', 'int', ['void *', 'void *']),
    terminateJobObject: bind('TerminateJobObject', 'int', ['void *', 'uint32']),
    closeHandle: bind('CloseHandle', 'int', ['void *']),
  }
  return jobApi
}

/** A kill-on-close Job holding `pid`. */
function jobFor(pid) {
  const api = win32()
  const job = api.createJobObjectW(null, null)
  const limits = Buffer.alloc(144)
  limits.writeUInt32LE(0x2000, 16) // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags: KILL_ON_JOB_CLOSE
  const process = api.openProcess(0x0101, 0, pid) // PROCESS_SET_QUOTA | PROCESS_TERMINATE
  if (job === null || process === null || api.setInformationJobObject(job, 9, limits, limits.length) === 0
    || api.assignProcessToJobObject(job, process) === 0) throw new Error(`could not place runner ${pid} in a Job`)
  api.closeHandle(process)
  return job
}

function run({ name, runner, args, kill }) {
  return new Promise((resolve) => {
    const [executable, ...prefix] = runners[runner]
    const child = spawn(executable, [...prefix, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const job = kill === 'job' ? jobFor(child.pid) : undefined
    const stdout = []
    const stderr = []
    let killed = false
    const end = () => {
      if (killed) return
      killed = true
      if (kill === 'job') win32().terminateJobObject(job, 1)
      else if (kill === 'taskkill') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      else child.kill()
    }
    const timer = kill === undefined ? undefined : setTimeout(end, 30_000)
    child.stdout.on('data', (chunk) => {
      stdout.push(chunk)
      if (kill !== undefined && Buffer.concat(stdout).toString('utf8').includes('PIDS=')) end()
    })
    child.stderr.on('data', (chunk) => { stderr.push(chunk) })
    const settle = (status, signal) => {
      clearTimeout(timer)
      if (job !== undefined) win32().closeHandle(job)
      // A killed runner's descendants may still hold the pipes; the result is complete once the runner exited.
      if (kill !== undefined) {
        child.stdout.destroy()
        child.stderr.destroy()
      }
      resolve({
        name, status, signal, killed,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    }
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ name, status: null, signal: null, killed, stdout: '', stderr: `spawn error: ${error.message}` })
    })
    child.on(kill === undefined ? 'close' : 'exit', settle)
  })
}

const results = []
for (const scenario of scenarios) results.push(await run(scenario))
process.stdout.write(`${JSON.stringify(results)}\n`, () => process.exit(0))
