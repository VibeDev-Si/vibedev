/**
 * The model-facing report of a write grant Windows refused, pinned verbatim for both targets: the workspace root, and
 * a private temp directory whose fix addresses its temp root. Pure string tests; they run on every platform.
 */

import { describe, expect, it } from 'vitest'

import { ACL_DIAGNOSIS_SKILL } from '../src/acl-skill.ts'
import { aclGrantDeniedGuidance } from '../src/grant-guidance.ts'

/** Every sentence after the target-specific fixes is the same for both targets. */
const WHY = 'Windows denied the permission change (access denied). To confine writes, the sandbox adds its write permission '
  + 'and a low-integrity label to the folder, and changing the label requires the right to change the folder\'s owner '
  + '(WRITE_OWNER), which users normally hold inside their user profile folder and wherever they have Full Control, but '
  + 'not in a folder created directly under a drive root such as C:\\, where they get Modify only. Retrying fails the '
  + 'same way until the folder\'s permissions change. Offer the user these fixes, in this order:'
const LATER = '(3) with the user\'s approval, load the diagnose-windows-sandbox-acl skill and run its script once outside '
  + 'the sandbox, by passing sandbox_permissions "danger-full-access" and a justification on that one pwsh or bash call; '
  + '(4) switch the session to full access, which removes sandbox protection for every later command.'

describe('aclGrantDeniedGuidance', () => {
  it('names the workspace folder, why the grant needs WRITE_OWNER, and the four fixes in order', () => {
    expect(aclGrantDeniedGuidance({ kind: 'workspace', path: 'C:\\proj' })).toBe(
      'The sandbox could not prepare write access to the workspace folder C:\\proj, so the command did not run and '
      + `nothing was changed: ${WHY} (1) open the project from a folder under the user profile; (2) grant the user Full `
      + 'Control of C:\\proj by running icacls "C:\\proj" /grant "%USERNAME%:(OI)(CI)F" /T in Command Prompt, elevated '
      + `when an administrator or an installer created the folder; ${LATER}`,
    )
  })

  it('names a private temp directory but directs the fixes at the temp root that holds it', () => {
    expect(aclGrantDeniedGuidance({ kind: 'temp', path: 'C:\\Temp\\dsh-AbC123', root: 'C:\\Temp' })).toBe(
      'The sandbox could not prepare write access to its private temporary folder C:\\Temp\\dsh-AbC123, so the command '
      + `did not run and nothing was changed: ${WHY} (1) set the TEMP and TMP environment variables to a folder under the `
      + 'user profile, then restart the app; (2) grant the user Full Control of C:\\Temp by running icacls "C:\\Temp" '
      + '/grant "%USERNAME%:(OI)(CI)F" /T in Command Prompt, elevated when an administrator or an installer created the '
      + `folder; ${LATER}`,
    )
  })

  it('stays on one line, which the runner reports as one windows-acl-run stderr line, and names the bundled skill', () => {
    const report = aclGrantDeniedGuidance({ kind: 'workspace', path: 'C:\\proj' })
    expect(report).not.toMatch(/[\r\n]/u)
    expect(report).toContain(`load the ${ACL_DIAGNOSIS_SKILL} skill`)
  })
})
