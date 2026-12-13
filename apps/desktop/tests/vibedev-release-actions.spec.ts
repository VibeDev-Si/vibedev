/**
 * VibeDev fork: `.github/workflows/vibedev-release.yml` holds the signing certificate, notarization credentials and the
 * release write token, so every action it runs is pinned to a full commit SHA, with the release tag as a comment.
 * `vibedev-linux-verify.yml` runs the same Linux steps and pins the same actions.
 */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it.each(['vibedev-release.yml', 'vibedev-linux-verify.yml'])('pins every action of %s to a commit SHA', (file) => {
  const workflow = readFileSync(new URL(`../../../.github/workflows/${file}`, import.meta.url), 'utf8')
  const uses = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/gmu)].map(match => ({ action: match[1]!, comment: match[2]!.trim() }))
  expect(uses.length).toBeGreaterThan(0)
  for (const { action, comment } of uses) {
    expect(action, action).toMatch(/^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/u)
    expect(comment, action).toMatch(/^# v\d+(?:\.\d+){0,2}$/u)
  }
})
