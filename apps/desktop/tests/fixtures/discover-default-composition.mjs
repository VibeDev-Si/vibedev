/**
 * Boot one Desktop profile through the built `@deepseek-ai/dsh/profile-boot` launcher as the Desktop Host does,
 * report what Discover and the presets compose, and stop. Requests to other hosts than this machine are refused,
 * so only the local index server the test runs is reached.
 * Usage: node discover-default-composition.mjs <profile directory> <repository> <second index URL>
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [profileDir, repository, secondIndex] = process.argv.slice(2)
const installAnchor = join(repository, 'apps/cli/package.json')
/** `FiberState.ACTIVE` of `@deepseek-ai/cordis`, a `const enum` that does not exist at runtime. */
const ACTIVE = 2
const nativeFetch = globalThis.fetch
const refused = new Set()
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return nativeFetch(input, init)
  refused.add(url.origin)
  return Promise.resolve(new Response('offline test', { status: 503 }))
}

const app = await import(pathToFileURL(join(repository, 'packages/boot/app-boot/lib/index.js')).href)
const { runProfile } = await import(pathToFileURL(join(repository, 'apps/cli/lib/profile-boot.js')).href)
const profile = app.loadProfileDirectory('dsh', profileDir, installAnchor)
const { ctx, shutdown } = await runProfile({
  environment: app.loadLayeredEnv('dsh'),
  profile: 'desktop',
  resolvedProfile: {
    profile, installAnchor,
    installationPlugins: [
      '@vibedev-si/dsh-cc', '@vibedev-si/dsh-vibedev', '@vibedev-si/dsh-vibedev-messages', '@vibedev-si/dsh-vibedev-remote-access',
      '@vibedev-si/dsh-vibedev-super',
    ],
  },
  patchFiles: [],
  args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
})
try {
  const ids = ['plugin-market', 'ui-plugin-market']
  const count = rows => Object.fromEntries(ids.map(id => [id, rows.filter(row => row.id === id).length]))
  const market = ctx.get('pluginMarket')
  if (market === undefined) throw new Error('the pluginMarket service is not mounted')
  const modules = ['@deepseek-ai/dsh-plugin-market', '@deepseek-ai/dsh-client-ui-plugin-market']
  const listed = (await ctx.pluginManager.listPlugins())
    .filter(entry => modules.includes(entry.moduleName))
    .map(entry => ({
      moduleName: entry.moduleName, patchId: entry.patchId, readOnlyReason: entry.readOnlyReason,
      enabled: entry.enabled, fiberPhase: entry.fiberPhase,
    }))
    .sort((left, right) => left.moduleName.localeCompare(right.moduleName))
  const indexes = market.listIndexes()
  const page = await market.search(indexes[0]?.url, { sort: { kind: 'index' }, offset: 0, limit: 10 })
  // Settings writes the source list into the profile patch; it refuses an entry it cannot address as one row.
  await market.setIndexes([...indexes.map(index => index.url), secondIndex])
  const saved = market.listIndexes().map(index => index.url)
  // Every preset the profile declares; a preset that failed to activate is reported instead of mounted.
  const presetTools = {}
  const brokenPresets = {}
  for (const { id, broken } of await ctx.agentPresets.list()) {
    if (broken !== undefined) {
      brokenPresets[id] = broken
      continue
    }
    const handle = await ctx.agents.create({
      sessionId: `discover-default-${id}-${randomUUID()}`,
      setup: scoped => ctx.agentPresets.mount(scoped, id).then(() => undefined),
    })
    try {
      presetTools[id] = {
        registered: ctx.tools.schemas(handle.agent).map(tool => tool.name).sort(),
        requested: (await ctx.systemPrompt.assemble({ scope: handle.agent })).tools.map(tool => tool.name).sort(),
      }
    } finally {
      await handle.dispose()
    }
  }
  const proof = {
    loaderEntries: count([...ctx.loader.entries()].map(entry => entry.options)),
    composedRows: count(app.composeEntries([app.readProfilePatches('dsh', ctx.profileContext)])),
    activeEntries: [...ctx.loader.entries()].filter(entry => ids.includes(entry.options.id) && entry.fiber?.state === ACTIVE)
      .map(entry => entry.options.id).sort(),
    indexes,
    index: { title: page.title, plugins: page.entries.map(entry => entry.name), total: page.total },
    listed,
    saved,
    savedPatch: (await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8')).includes(secondIndex),
    presetTools,
    brokenPresets,
    refused: [...refused].sort(),
  }
  process.stdout.write(`DISCOVER_PROOF ${JSON.stringify(proof)}\n`)
} finally {
  await shutdown.shutdown(0)
}
