/**
 * VibeDev: the owner's other machines in the Windows and macOS captions.
 * Shared between the main process (machines.ts: one isolated WebContentsView per opened machine, the portal
 * session, the machine list) and the application preload (preload-machines.ts: the tabs). The preload only shows a
 * snapshot and asks for a switch; every decision and every network call stays in the main process.
 *
 * IPC (channel names in ipc.ts, DESKTOP_IPC), all from the primary product window's top frame only:
 * - machinesState    invoke  () => MachinesSnapshot
 * - machinesChanged  send    main -> page: MachinesSnapshot, after every change
 * - machinesOpen     invoke  (id: string | null) => void; null shows this computer (本机); an unknown or offline id
 *                    is ignored
 * - machinesReconnect invoke (id: string) => void; retry the current remote machine only, never this computer
 * - machinesConnect  invoke  () => void; only while session is 'off': asks the owner, then switches remote access
 *                    on and logs in (the main process shows the question; no password page ever opens)
 * - machinesMenu     invoke  (anchorX) => void; macOS builds the menu from main's own list, never renderer labels
 * - machinesAction   invoke  (action, active) => void; macOS toolbar buttons target only the page still in front
 */

/** Native view inset in logical points, shared with the unzoomed macOS caption. */
export const MAC_MACHINE_CAPTION_HEIGHT = 50

/** One of the owner's other machines, as the Edge lists it (names and presence only). */
export interface MachineTab {
  /** Host id: the DNS label of `<id>.h.vibedev.studio`. */
  readonly id: string
  /** Display name. A cloud host shows as 云端 in the caption, with this name as its tooltip. */
  readonly name: string
  readonly kind: 'cloud' | 'computer'
  readonly online: boolean
  /** Epoch milliseconds of the last presence of an offline computer, when the Edge knows it. */
  readonly lastSeen?: number
}

/** Everything the caption shows; the main process sends a new one on every change. */
export interface MachinesSnapshot {
  /** Whether the caption shows machine tabs at all: the local remote-access plugin is installed and signed in. */
  readonly available: boolean
  /** The owner's other machines, cloud hosts first, then computers. This computer is never listed (it is 本机). */
  readonly machines: readonly MachineTab[]
  /** The machine in front: the id of one of `machines`, or null for this computer (本机). */
  readonly active: string | null
  /** Result of the user's reload action, separate from portal sign-in and list polling. */
  readonly reconnect?: 'loading' | 'offline' | 'failed'
  /**
   * The machines' portal session:
   * - 'ready': signed in; `machines` is current;
   * - 'connecting': the device login runs (this computer vouches for its owner through its own tunnel), or remote
   *   access is on and its tunnel is still (re)connecting;
   * - 'off': remote access to this computer is switched off, so no device login is possible: the caption offers to
   *   connect (machinesConnect), which switches it on once the owner confirms;
   * - 'error': the Edge did not answer, or the device login failed; `machines` is the last list it gave.
   */
  readonly session: 'ready' | 'connecting' | 'off' | 'error'
}

/** The caption's state before the first answer, and whenever remote access is not signed in. */
export const NO_MACHINES: MachinesSnapshot = Object.freeze({ available: false, machines: Object.freeze([]), active: null, session: 'ready' })

/** A host id the caption may ask for: one DNS label. */
export const MACHINE_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
