/**
 * Values the execution-host option exchanges with the Host, and the failures its Remote reports. The Host half
 * writes the selection of one Session; the browser half reads the execution hosts, browses their directories, and asks for
 * one.
 * @module
 */

/** One execution host a Session's tool calls can run on; the local machine is never listed. */
export interface ExecHostOptionHost {
  /** Execution host handle the option passes back to select the host. */
  readonly handle: string
  /** User-facing execution host name. */
  readonly displayName: string
  /** Starting directory of an application-managed host; omitted for the remote home. */
  readonly directory?: string
}

/** Local SSH profile. Only a path to the key is stored; never key material or a password. */
export interface SshHostDraft {
  readonly name: string
  readonly hostname: string
  readonly port: number
  readonly user: string
  readonly auth: 'key' | 'agent'
  readonly identityFile: string
  readonly directory: string
}

/** Settings can edit only application-owned profiles. OpenSSH aliases stay read-only. */
export interface SshHostRow {
  readonly handle: string
  readonly displayName: string
  readonly source: 'managed' | 'openssh'
  readonly draft: SshHostDraft | null
  readonly revision: string
}

/** User-actionable SSH failure categories. Raw subprocess diagnostics stay on the Host. */
export type SshHostIssue = 'denied' | 'invalid' | 'conflict' | 'storage' | 'missing' | 'key' | 'changed' | 'auth'
  | 'network' | 'timeout' | 'protocol' | 'dependency' | 'node' | 'daemon' | 'directory' | 'cancelled' | 'unknown'

/** Select an existing registration or verify an unsaved profile in an isolated registry. */
export type SshHostCheckTarget = { readonly kind: 'saved'; readonly handle: string; readonly revision?: string }
  | { readonly kind: 'draft'; readonly draft: SshHostDraft }

/** `verified` confirms directory listing and access, not the availability of every tool. */
export type SshHostCheck =
  | {
    readonly kind: 'verified'
    readonly directory: string
    readonly platform: string
    /** OS permission check only. The test never writes a file or changes session policy. */
    readonly writable: boolean
    /** Whether the daemon can enforce a read-only command sandbox. */
    readonly sandbox: boolean
    /** The daemon's executable check for its search program, or null if it didn't report one. */
    readonly search: boolean | null
    /** Only a successful no-op in the read-only sandbox counts as verified. */
    readonly bash: 'verified' | 'restricted' | 'unavailable' | 'unknown'
  }
  | { readonly kind: 'trust'; readonly hostname: string; readonly port: number; readonly keys: readonly { readonly type: string; readonly fingerprint: string }[] }
  | { readonly kind: 'failed'; readonly issue: SshHostIssue }

/** The execution host and directory one Session's tool calls run on. */
export interface ExecHostOptionSelection {
  /** Handle of {@link ExecHostOptionHost}. */
  readonly host: string
  /** Absolute directory on that execution host, which relative tool paths resolve against. */
  readonly cwd: string
}

/** One direct subdirectory of a listed directory, or one crumb of its ancestry. */
export interface ExecHostOptionDirectory {
  /** Basename inside the listed directory; a root crumb carries its full path. */
  readonly name: string
  /** Absolute directory path on the execution host. */
  readonly path: string
  /** Hidden by the execution host's platform convention, such as a dot-prefixed name on POSIX. */
  readonly hidden: boolean
}

/** One directory of one execution host, as the browser dialog lists it. */
export interface ExecHostOptionListing {
  /** Canonical absolute path of the listed directory. */
  readonly path: string
  /** Absolute root of that path in the execution host's own syntax, which roots the breadcrumb trail. */
  readonly root: string
  /** Canonical home directory of the execution host: inside it the browser collapses the breadcrumb trail to a Home crumb. */
  readonly home: string
  /** Ancestors from that root to the listed directory, inclusive; each is a jump target. */
  readonly crumbs: readonly ExecHostOptionDirectory[]
  /** Direct subdirectories, in name order. */
  readonly directories: readonly ExecHostOptionDirectory[]
  /** True when the execution host cut the listing at its bound, so further subdirectories exist but are not reported. */
  readonly truncated: boolean
}

/** What the option shows for one Session. */
export interface ExecHostOptionState {
  /** Execution hosts the Session's tool calls can run on, in registration order. */
  readonly hosts: readonly ExecHostOptionHost[]
  /** True when this Session runs remotely but this caller may not inspect or change its managed destination. */
  readonly restricted?: boolean
  /** The visible selection. A null selection means local only if restricted is not true. */
  readonly selection: ExecHostOptionSelection | null
}

/** Setup and connection failures for which the option can offer specific recovery instructions. */
export type ExecHostOptionUnavailableReason = 'unreachable' | 'nodeNotFound' | 'nodeUnsupported' | 'nodeBootstrapFailed' | 'sshDependencyMissing'
  | 'sshHostKeyUntrusted' | 'daemonIncompatible' | 'bootstrapFailed'
  | 'sshHostKeyChanged' | 'sshAuthFailed' | 'sshTimeout' | 'sshNetwork' | 'wireIncompatible'

/** Reasons the tool-exec-host service refuses a selection, each with its own recovery instructions. */
export type ExecHostOptionRefusedReason = 'sessionLocked' | 'invalidSelection' | 'aliasConflict'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A settings operation rejected without disclosing commands or key paths in diagnostics. */
    'sshManager/failed': { readonly issue: SshHostIssue }
    /** The handle names no execution host the Host has registered. */
    'execHostOption/unknown-host': { readonly handle: string }
    /**
     * The path is missing or is not a directory on the named execution host. `parent` is the directory above it in that
     * host's own path syntax, which the menu offers as its way up, or null at the host's root.
     */
    'execHostOption/not-a-directory': { readonly path: string; readonly parent: string | null }
    /**
     * The execution host or a required Host service is unavailable. `host` is null when no execution host is named.
     * `reason` identifies a known connection or setup failure so the Client can localize its recovery instructions.
     */
    'execHostOption/unavailable': { readonly host: string | null; readonly reason?: ExecHostOptionUnavailableReason }
    /**
     * The Host refused the selection. `host` is null for a return to the local machine. `reason` identifies the refusal
     * so the Client can localize its recovery instructions.
     */
    'execHostOption/refused': { readonly host: string | null; readonly reason: ExecHostOptionRefusedReason }
  }
}
