/**
 * Destination detection before a Node executable is chosen, and installer commands for downloading and installing Node there.
 * Each shell has one static installer body; an operation reaches it only as argument strings, so standard input stays
 * free for executable bytes.
 */
import { posix as posixPath, win32 as windowsPath, type PlatformPath } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { Range } from 'semver'
import { connectionFailure, SshExecHostError } from '../errors.ts'
import { powershellCommand, powershellLiteral, shellQuote, type SshCommandResult } from '../openssh.ts'
import { POSIX_NODE_CACHE, POSIX_NODE_INSTALLER } from './node-installer-posix.ts'
import { WINDOWS_NODE_INSTALLER } from './node-installer-windows.ts'

/** Runs one command over a trusted SSH connection with optional binary input. */
export type RuntimeCommandRunner = (
  command: string, input: string | Uint8Array | undefined, signal: AbortSignal,
) => Promise<SshCommandResult>

/** Destination platform, Node process architecture, Node distribution suffix, and the Node already on its `PATH`. */
export interface RuntimeTarget {
  readonly platform: 'darwin' | 'linux' | 'win32' | 'posix'
  readonly arch: string
  readonly distribution: string
  /**
   * Absolute path of the `node` the destination's shell starts from `PATH`, and the version it reports. Absent when
   * none runs there or the probe did not look.
   */
  readonly node?: { readonly path: string; readonly version: string }
  /** Present only when this probe checked the named managed cache. An empty path means a miss. */
  readonly cache?: { readonly key: string; readonly path: string; readonly daemon?: SshCommandResult }
}

/** The managed cache lookup one POSIX probe adds when the destination's `PATH` supplies no usable Node. */
export interface ManagedCacheLookup {
  /** Pinned archive cache keys by Node distribution. */
  readonly keys: ReadonlyMap<string, string>
  /** Node engine range of the daemon; a `PATH` Node inside it ends the probe before the cache is read. */
  readonly engine: string
  /** Read-only daemon probe a verified cached Node runs from standard input; undefined leaves it to a separate command. */
  readonly daemonProbe: string | undefined
}

const posixWithoutUname = 'DSH_POSIX_UNAME_UNAVAILABLE'
const posixProbe = `system=$(uname -s) && machine=$(uname -m) || { printf '%s\\n' '${posixWithoutUname}'; exit 1; }
printf '%s\\n' "$system" "$machine"
libc=''
if [ "$system" = Linux ]; then
  if command -v ldd >/dev/null 2>&1; then
    case "$(LC_ALL=C ldd --version 2>&1)" in *musl*) libc=-musl ;; esac
  else
    for loader in /lib/ld-musl-*.so.1; do
      if [ -f "$loader" ]; then libc=-musl; break; fi
    done
  fi
  if [ -n "$libc" ]; then printf '%s\\n' musl; fi
fi`
const windowsProbe = '[Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()'
// Each lookup adds the line `node <version> <path>` for the node on PATH after the target's own lines, so whatever that
// node prints cannot displace them, and adds nothing when none is there or it does not run. The POSIX probe runs in a
// subshell, so a shell without uname still reports its Node before exiting with the probe's status.
const posixNodeLookup = `(
${posixProbe}
)
code=$?
if node=$(command -v node 2>/dev/null) && version=$("$node" -p process.versions.node 2>/dev/null); then
  printf 'node %s %s\\n' "$version" "$node"
fi`
// Console writes keep the two lines in order and a path outside ASCII in UTF-8. The explicit status keeps a failing
// node.exe from failing the probe.
const windowsNodeLookup = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::WriteLine(${windowsProbe})
$node = (Get-Command -Name node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Path
if ($node) {
  $version = & $node -p process.versions.node
  if ($LASTEXITCODE -eq 0) { [Console]::WriteLine("node $version $node") }
}
exit 0`
const nodeLine = /^node (\S+) (.+)$/

/** A probe's lines, and the Node its lookup line reports when that line is well formed and its path is absolute there. */
function readProbe(stdout: string, paths: PlatformPath): { lines: string[]; found: Pick<RuntimeTarget, 'node'> } {
  const lines = stdout.trim().split(/\r?\n/)
  const [, version, path] = lines.map(line => nodeLine.exec(line)).find(match => match !== null) ?? []
  return { lines, found: version !== undefined && path !== undefined && paths.isAbsolute(path) ? { node: { path, version } } : {} }
}

const cacheMarker = 'DSH_NODE_CACHE '
const daemonMarker = 'DSH_DAEMON_PROBE'

/**
 * A program that exits 0 when the version of the Node running it lies in `engine`. The destination's shell has no
 * semver; the host repeats the check with it before choosing a Node, so a wrong answer costs one SSH command.
 */
function engineCheck(engine: string): string {
  const ranges = new Range(engine).set.map(range => range.map(
    ({ operator, semver }) => [operator, semver.major, semver.minor, semver.patch],
  ))
  return `const own = process.versions.node.split('.').map(Number);
const holds = ([operator, ...bound]) => {
  const at = bound.findIndex((part, index) => part !== own[index]);
  const order = at < 0 ? 0 : own[at] - bound[at];
  return { '': order === 0, '<': order < 0, '<=': order <= 0, '>': order > 0, '>=': order >= 0 }[operator];
};
process.exit(${JSON.stringify(ranges)}.some((range) => range.every(holds)) ? 0 : 1);`
}

// The selected key is a local constant. Only a verified regular executable can read the daemon probe from stdin, so the
// lookup on PATH reads none of it. No daemon code or user request runs until the separate launch has rechecked the
// approved daemon digest. The lookup ran the target probe in a subshell; its silent repetition sets the variables here.
function probeWithCache({ keys, engine, daemonProbe }: ManagedCacheLookup): string {
  const cases = Array.from(keys, ([target, key]) => `${shellQuote(target)}) key=${shellQuote(key)} ;;`)
  const check = ['sh', '-c', POSIX_NODE_CACHE, 'dsh-node-cache'].map(shellQuote).join(' ')
  let launch = ''
  if (daemonProbe !== undefined) launch = `
printf '%s\\n' '${daemonMarker}'
command -v "$node" >/dev/null 2>&1 || { printf '%s\\n' 'DSH_NODE_NOT_FOUND' >&2; exit 127; }
exec "$node" --input-type=commonjs -`
  return `{
${posixNodeLookup}
if [ "$code" -ne 0 ] || "$node" -e ${shellQuote(engineCheck(engine))} >/dev/null 2>&1; then exit "$code"; fi
} </dev/null
{
${posixProbe}
} >/dev/null
case "$system" in Linux) os=linux ;; Darwin) os=darwin ;; *) exit 0 ;; esac
case "$machine" in x86_64) machine=x64 ;; aarch64) machine=arm64 ;; esac
case "$os-$machine$libc" in
${cases.join('\n')}
*) exit 0 ;;
esac
printf '${cacheMarker}%s\\n' "$key"
node=$(${check} "$key" '') || exit 1
[ -n "$node" ] || exit 0
case "$node" in *'\n'*|*"$(printf '\\r')"*) exit 1 ;; esac
printf '%s\\n' "$node"${launch}`
}

/**
 * Detect the SSH destination target and, unless the caller names its own Node executable, the Node on its `PATH`.
 * A target without a managed Node build is admitted only with a configured Node or a Node on `PATH`, either of which
 * needs the shell family alone. With a cache lookup, a POSIX destination whose `PATH` supplies no Node in the engine
 * range also reports its verified managed Node, which can inspect the daemon in the same session.
 * @param run - runner using the verified connection's SSH options.
 * @param signal - bounds both probes and propagates cancellation.
 * @param nodeConfigured - the caller starts a configured Node executable, so the probe does not look for one on `PATH`.
 * @param cache - managed cache lookup for a POSIX destination without a configured Node; omitted for a separate lookup.
 * @returns the destination platform, reported CPU architecture if known, distribution suffix (empty for a target
 * without a managed Node build), and the Node found on `PATH`.
 * @throws SshExecHostError when SSH fails or the target cannot be determined.
 */
export async function probeRuntimeTarget(
  run: RuntimeCommandRunner, signal: AbortSignal, nodeConfigured = false, cache?: ManagedCacheLookup,
): Promise<RuntimeTarget> {
  const probe = async (command: string, input?: string): Promise<SshCommandResult> => {
    signal.throwIfAborted()
    const result = await run(command, input, signal)
    signal.throwIfAborted()
    if (result.exitCode === 255 || result.exitCode === null) {
      const stage = result.stdout.includes(daemonMarker) ? 'daemon probe' : 'runtime detection'
      throw connectionFailure(stage, result.stderr)
    }
    return result
  }
  let script = nodeConfigured ? posixProbe : `${posixNodeLookup}\nexit $code`
  if (cache !== undefined) script = probeWithCache(cache)
  const posix = await probe(script, cache?.daemonProbe)
  const { lines, found } = readProbe(posix.stdout, posixPath)
  const [system, machine, libc] = lines
  const startsNode = nodeConfigured || found.node !== undefined
  if (posix.exitCode === 1 && system === posixWithoutUname) {
    if (startsNode) return { platform: 'posix', arch: '', distribution: '', ...found }
    throw new SshExecHostError('EXEC_HOST_SSH_NODE_UNSUPPORTED', 'Cannot detect a managed Node target without uname. Install uname or configure a supported Node executable.')
  }
  const marker = cache === undefined ? -1 : lines.findIndex(line => line.startsWith(cacheMarker))
  const probed = marker >= 0 && cache?.daemonProbe !== undefined && lines[marker + 2] === daemonMarker
  const cacheFailure = () => new SshExecHostError('EXEC_HOST_SSH_NODE_BOOTSTRAP_FAILED', 'Cannot verify the cached Node runtime. Check its permissions and SHA-256 tools.')
  if (marker >= 0 && !probed && posix.exitCode !== 0) throw cacheFailure()
  if ((posix.exitCode === 0 || probed) && !/^(?:MINGW|MSYS|CYGWIN)/.test(posix.stdout)) {
    const managed = (platform: 'linux' | 'darwin', arch: string, distribution: string): RuntimeTarget => {
      const target = { platform, arch, distribution, ...found }
      if (cache === undefined || marker < 0) return target
      const key = cache.keys.get(distribution)
      const path = lines[marker + 1] ?? ''
      if (key === undefined || lines[marker] !== cacheMarker + key || (!probed && lines.length > marker + 2)
        || (!probed && cache.daemonProbe !== undefined && path !== '')
        || (path !== '' && !path.endsWith(`/.cache/dsh/daemon/node/${key}/node`))) throw cacheFailure()
      if (probed) {
        if (path === '') throw cacheFailure()
        const daemon = { ...posix, stdout: lines.slice(marker + 3).join('\n') }
        return { ...target, cache: { key, path, daemon } }
      }
      return { ...target, cache: { key, path } }
    }
    let arch = machine
    if (arch === 'x86_64') arch = 'x64'
    if (arch === 'aarch64') arch = 'arm64'
    if (system === 'Darwin' && (arch === 'x64' || arch === 'arm64')) return managed('darwin', arch, `darwin-${arch}`)
    if (system === 'Linux') {
      const suffix = libc === 'musl' ? '-musl' : ''
      switch (arch) {
        case 'x64': case 'arm64': case 'riscv64': case 's390x': return managed('linux', arch, `linux-${arch}${suffix}`)
        case 'ppc64le': return managed('linux', 'ppc64', `linux-ppc64le${suffix}`)
        case 'armv7l': return managed('linux', 'arm', `linux-armv7l${suffix}`)
        default: break
      }
    }
    if (startsNode && system && machine) return { platform: 'posix', arch: machine, distribution: '', ...found }
    throw new SshExecHostError('EXEC_HOST_SSH_NODE_UNSUPPORTED', `No managed Node target for ${system || 'unknown OS'} ${machine ?? 'unknown architecture'}. Configure a supported Node executable.`)
  }
  const windows = await probe(powershellCommand(nodeConfigured ? windowsProbe : windowsNodeLookup))
  const { lines: [arch], found: windowsFound } = readProbe(windows.stdout, windowsPath)
  if (windows.exitCode === 0) {
    if (arch === 'x64' || arch === 'arm64') return { platform: 'win32', arch, distribution: `win-${arch}`, ...windowsFound }
    if ((nodeConfigured || windowsFound.node !== undefined) && arch) return { platform: 'win32', arch, distribution: '', ...windowsFound }
  }
  throw new SshExecHostError('EXEC_HOST_SSH_NODE_UNSUPPORTED', 'Cannot detect a supported Node target with uname or Windows PowerShell. Configure a supported Node executable.')
}

type RuntimeFetch = { readonly url: string; readonly timeoutSeconds: number }

/** One bounded request before a Node runtime is available on the destination. */
export type RuntimeOperation =
  | { readonly kind: 'cached'; readonly key: string; readonly digest?: string }
  | (RuntimeFetch & { readonly kind: 'probeSource' })
  | (RuntimeFetch & { readonly kind: 'manifest' })
  | {
    readonly kind: 'install'
    readonly key: string
    readonly version: string
    readonly digest: string
    readonly maxBytes: number
    /** Exact tar member on POSIX; absent when the payload is the executable. */
    readonly archiveMember?: string
    readonly acquisition: (RuntimeFetch & { readonly kind: 'download'; readonly idleMs: number }) | { readonly kind: 'upload' }
  }

const manifestLimit = 64 * 1024

/**
 * Positional installer arguments; an empty string stands for an absent value. A download's idle limit is in whole
 * seconds because curl's low-speed timer takes seconds.
 */
function installerArguments(target: RuntimeTarget, operation: RuntimeOperation): string[] {
  if (operation.kind === 'probeSource') return ['probe', operation.url, String(operation.timeoutSeconds)]
  if (operation.kind === 'manifest') return ['manifest', operation.url, String(operation.timeoutSeconds), String(manifestLimit)]
  if (operation.kind === 'cached') return ['cached', operation.key, operation.digest ?? '']
  const { acquisition } = operation
  const download = acquisition.kind === 'download'
    ? [acquisition.url, String(acquisition.timeoutSeconds), String(Math.max(1, Math.floor(acquisition.idleMs / 1000)))]
    : ['', '', '']
  return [
    'install', operation.key, operation.version, operation.digest, String(operation.maxBytes), operation.archiveMember ?? '',
    `${target.platform}/${target.arch}`, ...download,
  ]
}



/**
 * Build a pre-Node command for the destination's shell. Cache files live in the trusted SSH user's home.
 * Cache reuse requires the supplied executable digest when available; a receipt alone, as for an archive-backed
 * executable, detects accidental corruption and does not establish trust independently of that home directory.
 * @param target - detected destination platform.
 * @param operation - cache lookup, HTTPS probe, checksum request or checked install.
 * @returns SSH command whose stdout is empty, one absolute executable path, or manifest bytes.
 * @throws SshExecHostError when the Windows command exceeds the length that cmd.exe accepts.
 */
export function runtimeCommand(target: RuntimeTarget, operation: RuntimeOperation): string {
  const args = installerArguments(target, operation)
  if (target.platform !== 'win32') return ['sh', '-c', POSIX_NODE_INSTALLER, 'dsh-node-installer', ...args].map(shellQuote).join(' ')
  // The command carries the installer deflated: in plain text it exceeds the cmd.exe line once encoded for -EncodedCommand.
  // Deflating per command keeps module evaluation free of zlib, which browser-worker deployments of this module lack.
  const installer = deflateRawSync(WINDOWS_NODE_INSTALLER, { level: 9 }).toString('base64')
  const command = powershellCommand(`$a = @(${args.map(powershellLiteral).join(', ')})
$z = [IO.Compression.DeflateStream]::new([IO.MemoryStream]::new([Convert]::FromBase64String('${installer}')), [IO.Compression.CompressionMode]::Decompress)
. ([ScriptBlock]::Create([IO.StreamReader]::new($z).ReadToEnd()))`)
  // Windows OpenSSH can route the command through cmd.exe, whose command line holds at most 8191 characters, with an
  // additional command prefix.
  if (command.length > 8000) {
    throw new SshExecHostError('EXEC_HOST_SSH_NODE_BOOTSTRAP_FAILED', 'Windows SSH cannot run this Node bootstrap command. Configure a shorter Node runtime source URL or use a local Node runtime file.')
  }
  return command
}
