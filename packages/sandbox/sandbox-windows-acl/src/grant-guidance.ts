/**
 * The report of a write grant Windows refused with access denied (`AclGrantDeniedError`): what failed, why, and the
 * fixes in the order to offer them. The confinement runner prints it after its `windows-acl-run:` signature, and
 * `@deepseek-ai/dsh-sandbox-local` raises it as the message of its `SANDBOX_GRANT_DENIED` error.
 * @module @deepseek-ai/dsh-sandbox-windows-acl/grant-guidance
 */

import { ACL_DIAGNOSIS_SKILL } from './acl-skill.ts'

/** The directory whose grant Windows refused, and the directory a fix addresses. */
export type AclGrantTarget =
  /** The workspace root; a fix addresses the same directory. */
  | { readonly kind: 'workspace'; readonly path: string }
  /** A private temp directory, removed after the failure; a fix addresses the temp root that holds it. */
  | { readonly kind: 'temp'; readonly path: string; readonly root: string }

/**
 * Word the report of a refused grant for the model, which explains it to the user. It is one line, because the
 * confinement runner reports a failure as a single stderr line.
 * @param target - the refused directory and the directory a fix addresses.
 * @returns the report.
 */
export function aclGrantDeniedGuidance(target: AclGrantTarget): string {
  const workspace = target.kind === 'workspace'
  const repair = workspace ? target.path : target.root
  return [
    `The sandbox could not prepare write access to ${workspace ? 'the workspace folder' : 'its private temporary folder'} ${target.path},`,
    'so the command did not run and nothing was changed: Windows denied the permission change (access denied).',
    'To confine writes, the sandbox adds its write permission and a low-integrity label to the folder, and changing the label requires',
    'the right to change the folder\'s owner (WRITE_OWNER), which users normally hold inside their user profile folder and wherever they',
    'have Full Control, but not in a folder created directly under a drive root such as C:\\, where they get Modify only.',
    'Retrying fails the same way until the folder\'s permissions change. Offer the user these fixes, in this order:',
    workspace
      ? '(1) open the project from a folder under the user profile;'
      : '(1) set the TEMP and TMP environment variables to a folder under the user profile, then restart the app;',
    `(2) grant the user Full Control of ${repair} by running icacls "${repair}" /grant "%USERNAME%:(OI)(CI)F" /T in Command Prompt,`,
    'elevated when an administrator or an installer created the folder;',
    `(3) with the user's approval, load the ${ACL_DIAGNOSIS_SKILL} skill and run its script once outside the sandbox,`,
    'by passing sandbox_permissions "danger-full-access" and a justification on that one pwsh or bash call;',
    '(4) switch the session to full access, which removes sandbox protection for every later command.',
  ].join(' ')
}
