/**
 * Destination detection before Node is available, and installer commands for downloading and installing Node there.
 * Each shell has one static installer body; an operation reaches it only as argument strings, so standard input stays
 * free for executable bytes.
 */
import { deflateRawSync } from 'node:zlib'
import { connectionFailure, SshExecHostError } from '../errors.ts'
import { powershellCommand, powershellLiteral, shellQuote, type SshCommandResult } from '../openssh.ts'
import { POSIX_NODE_CACHE, POSIX_NODE_INSTALLER } from './node-installer-posix.ts'
import { WINDOWS_NODE_INSTALLER } from './node-installer-windows.ts'

/** Runs one command over a trusted SSH connection with optional binary input. */
export type RuntimeCommandRunner = (
  command: string, input: string | Uint8Array | undefined, signal: AbortSignal,
) => Promise<SshCommandResult>

/** Destination platform, Node process architecture, and Node distribution suffix. */
export interface RuntimeTarget {
  readonly platform: 'darwin' | 'linux' | 'win32' | 'posix'
  readonly arch: string
  readonly distribution: string
  /** Present only when this probe checked the named cache. An empty path means a miss. */
  readonly cache?: { readonly key: string; readonly path: string; readonly daemon?: SshCommandResult }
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

const cacheMarker = 'DSH_NODE_CACHE '
const daemonMarker = 'DSH_DAEMON_PROBE'

// The selected key is a local constant. Only a verified regular executable can read the daemon probe from stdin.
// No daemon code or user request runs until the separate launch has rechecked the approved daemon digest.
function probeWithCache(keys: ReadonlyMap<string, string>, probeDaemon: boolean): string {
  const cases = Array.from(keys, ([target, key]) => `${shellQuote(target)}) key=${shellQuote(key)} ;;`)
  const check = ['sh', '-c', POSIX_NODE_CACHE, 'dsh-node-cache'].map(shellQuote).join(' ')
  let launch = ''
  if (probeDaemon) launch = `
printf '%s\\n' '${daemonMarker}'
command -v "$node" >/dev/null 2>&1 || { printf '%s\\n' 'DSH_NODE_NOT_FOUND' >&2; exit 127; }
exec "$node" --input-type=commonjs -`
  return `${posixProbe}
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
 * Detect the SSH destination target without requiring a preinstalled Node. On a managed POSIX cache hit,
 * the verified executable can also inspect the daemon in this same session.
 * @param run - runner using the verified connection's SSH options.
 * @param signal - bounds both probes and propagates cancellation.
 * @param allowUnmanaged - admit other Unix or Windows targets when the caller only needs the shell family.
 * @param keys - optional pinned POSIX archive cache keys by distribution; omitted for a separate runtime lookup.
 * @param daemonInput - read-only daemon probe source for a compatible managed runtime; omitted to probe separately.
 * @returns the destination platform, reported CPU architecture if known, and distribution suffix (empty for an unmanaged target).
 * @throws SshExecHostError when SSH fails or the target cannot be determined.
 */
export async function probeRuntimeTarget(
  run: RuntimeCommandRunner, signal: AbortSignal, allowUnmanaged = false, keys?: ReadonlyMap<string, string>,
  daemonInput?: string,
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
  let posix: SshCommandResult
  if (keys === undefined) posix = await probe(posixProbe)
  else posix = await probe(probeWithCache(keys, daemonInput !== undefined), daemonInput)
  if (posix.exitCode === 1 && posix.stdout.trim() === posixWithoutUname) {
    if (allowUnmanaged) return { platform: 'posix', arch: '', distribution: '' }
    throw new SshExecHostError('EXEC_HOST_SSH_NODE_UNSUPPORTED', 'Cannot detect a managed Node target without uname. Install uname or configure a supported Node executable.')
  }
  const lines = posix.stdout.trimEnd().split(/\r?\n/)
  const marker = lines[2] === 'musl' ? 3 : 2
  const checked = keys !== undefined && lines[marker]?.startsWith(cacheMarker) === true
  const probed = checked && daemonInput !== undefined && lines[marker + 2] === daemonMarker
  const cacheFailure = () => new SshExecHostError('EXEC_HOST_SSH_NODE_BOOTSTRAP_FAILED', 'Cannot verify the cached Node runtime. Check its permissions and SHA-256 tools.')
  if (checked && !probed && posix.exitCode !== 0) throw cacheFailure()
  if ((posix.exitCode === 0 || probed) && !/^(?:MINGW|MSYS|CYGWIN)/.test(posix.stdout)) {
    const [system, machine, libc] = lines
    const managed = (platform: 'linux' | 'darwin', arch: string, distribution: string): RuntimeTarget => {
      if (!checked) return { platform, arch, distribution }
      const key = keys.get(distribution)
      const path = lines[marker + 1] ?? ''
      if (key === undefined || lines[marker] !== cacheMarker + key || (!probed && lines.length > marker + 2)
        || (!probed && daemonInput !== undefined && path !== '')
        || (path !== '' && !path.endsWith(`/.cache/dsh/daemon/node/${key}/node`))) throw cacheFailure()
      if (probed) {
        if (path === '') throw cacheFailure()
        const daemon = { ...posix, stdout: lines.slice(marker + 3).join('\n') }
        return { platform, arch, distribution, cache: { key, path, daemon } }
      }
      return { platform, arch, distribution, cache: { key, path } }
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
    if (allowUnmanaged && system && machine) return { platform: 'posix', arch: machine, distribution: '' }
    throw new SshExecHostError('EXEC_HOST_SSH_NODE_UNSUPPORTED', `No managed Node target for ${system || 'unknown OS'} ${machine ?? 'unknown architecture'}. Configure a supported Node executable.`)
  }
  const windows = await probe(powershellCommand('[Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()'))
  const arch = windows.stdout.trim()
  if (windows.exitCode === 0) {
    if (arch === 'x64' || arch === 'arm64') return { platform: 'win32', arch, distribution: `win-${arch}` }
    if (allowUnmanaged && arch) return { platform: 'win32', arch, distribution: '' }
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
