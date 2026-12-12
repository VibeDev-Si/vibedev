// @vitest-environment jsdom
/** VibeDev fork: the Desktop window's device section, and the browser panel it stands in for only there. */
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi, type Mock } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSlotRenderer, StaticRemoteAccess } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel, type PropsRenderSlots, type StandardSourceBinding } from '@deepseek-ai/dsh-client-ui-slots/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as deviceHub from '@deepseek-ai/dsh-device-hub/client'
import { apply as gatewayApply, inject as gatewayInject } from '@deepseek-ai/dsh-api-gateway/client'
import { apply as resourcesApply, inject as resourcesInject } from '@deepseek-ai/dsh-client-resources/client'
import type { ConnectionGeneration, ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { deviceLocales } from '../src/client/device-locales.ts'
import * as desktopLocales from '../src/client/desktop-locales.ts'
import { zh } from '../src/client/locales.ts'
import { apply, inject } from '../src/client/index.ts'

vi.mock('@deepseek-ai/dsh-client-remote-connection/remote', async () => import('./remote-fixture.ts'))

afterEach(cleanup)

const devices = deviceLocales.zh
const directory = {
  hostId: 'host', currentDeviceId: 'desktop', pollIntervalMs: 60_000,
  devices: [
    { id: 'phone', kind: 'phone', model: 'Pixel 8', platform: 'android', secure: true, lastLoginAt: 1_701_000_000_000,
      states: [{ source: 'dsh/gateway', status: 'disconnected' }] },
    { id: 'desktop', kind: 'desktop', platform: 'windows', secure: false, lastLoginAt: 1_700_000_000_000,
      states: [{ source: 'dsh/gateway', status: 'live' }] },
  ],
}
const status = { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 60_000 }

function Root({ renderSlot }: PropsRenderSlots<'settings.section' | 'shell.overlay'>) {
  return <>
    {renderSlot('settings.section', { close: () => {} })}
    {renderSlot('shell.overlay', {})}
  </>
}

/**
 * Mount the plugin in a browser or Desktop window whose Host answers the directory, sign-out and panel reads.
 * @param surface - which window the Client runs in.
 * @param allowed - Remote actions the connection may call.
 * @returns the mounted context, slots, locale, plugin fiber and the Host calls it made.
 */
async function bench(surface: 'desktop' | 'browser', allowed: (action: string) => boolean = () => true) {
  if (surface === 'desktop') {
    vi.stubGlobal('dshDesktop', { protocolVersion: 1 })
    onTestFinished(() => { vi.unstubAllGlobals() })
  }
  const call = vi.fn<ConnectionHandle['rpc']['call']>(async (_channel, endpoint) => {
    if (endpoint === 'deviceHub/list') return { ok: true, value: directory }
    if (endpoint === 'deviceHub/requestLogout') {
      return { ok: true, value: { status: 'completed', deviceId: 'phone', issuers: [{ issuer: 'vibedev-remote-access', state: 'revoked' }] } }
    }
    if (endpoint === 'remoteConnection/pairingRequests') return { ok: true, value: { requests: [], pollIntervalMs: 60_000 } }
    if (endpoint === 'remoteConnection/loginUrl') return { ok: true, value: 'https://host.example/?token=private' }
    return { ok: true, value: status }
  })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry).await()
  ctx.provide('connection', {
    interactions: 'answer', isLoopback: true,
    openWebSocket: () => { throw new Error('This test uses in-process RPC') },
    generation: createSnapshotStore<ConnectionGeneration | undefined>({ id: 1, host: { home: '/home/test' } }),
    state: { getSnapshot: () => undefined, subscribe: () => () => {} },
    reconnect: () => {}, rpc: { call },
    registerGenerationSource: () => () => {},
    start: () => ({ stop: () => {} }),
  } satisfies ConnectionHandle)
  await ctx.plugin({ inject: [...gatewayInject], apply: gatewayApply }).await()
  await ctx.plugin(SlotRegistry).await()
  await ctx.plugin({ inject: [...resourcesInject], apply: resourcesApply }).await()
  new StaticRemoteAccess(ctx, allowed)
  const slots = ctx.get('slots') as SlotRegistry
  slots.install(createSlotRenderer())
  const absentSession = createSnapshotStore<StandardSourceBinding>({ key: undefined, hooks: {}, keyedHooks: {}, props: {} })
  slots.installScope('session', { current: absentSession, bindingSource: () => absentSession, renderArea: () => null })
  onTestFinished(slots.register({
    name: 'root', children: { 'settings.section': { kind: 'list', scope: 'root' }, 'shell.overlay': { kind: 'list', scope: 'root' } },
  }, Root))
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('zh')
  ctx.provide('locale', locale)
  slots.installLocale(locale)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  const hub = ctx.plugin(deviceHub)
  await act(async () => { await hub.await() })
  return { ctx, slots, locale, fiber, call }
}

const panelCalls = (call: Mock<ConnectionHandle['rpc']['call']>) =>
  call.mock.calls.filter(([, endpoint]) => endpoint.startsWith('remoteConnection/'))

describe('Desktop window', () => {
  it('lists devices alone under their own title and signs another device out from the desktop device', async () => {
    const { ctx, slots, fiber, call } = await bench('desktop')
    render(slots.renderSlot('root', {}))
    const section = await screen.findByRole('region', { name: devices.title })
    const [entry, ...others] = slots.entries('settings.section')
    expect(others).toEqual([])
    expect(entry?.options.id).toBe('remote-connection')
    expect(resolveSlotLabel(entry?.options.label)).toBe(desktopLocales.zh.title)
    expect(slots.entries('settings.remoteConnection.content')).toEqual([])
    expect(slots.spec('settings.remoteConnection.extensions')).toBeUndefined()
    expect(slots.entries('shell.overlay').map(overlay => overlay.options.id)).toEqual(['remote-connection-device-logout'])
    expect(ctx.get('remote.remoteConnection')).toBeDefined()

    const rows = await within(section).findAllByRole('listitem')
    expect(rows.map(row => document.getElementById(row.getAttribute('aria-labelledby')!)?.textContent))
      .toEqual([devices.kindOnPlatform.replace('{platform}', 'Windows').replace('{kind}', devices.desktop), 'Pixel 8'])
    expect(within(rows[0]!).getByText(devices.current)).toBeTruthy()
    expect(within(rows[0]!).queryByRole('button')).toBeNull()
    fireEvent.click(within(rows[1]!).getByRole('button', { name: `${devices.logout}：Pixel 8` }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: devices.logout }))
    await screen.findByText(devices['logout.completed'].replace('{name}', 'Pixel 8'))
    expect(call).toHaveBeenCalledWith('/api', 'deviceHub/requestLogout', { args: { deviceId: 'phone' } }, expect.any(AbortSignal))
    expect(screen.queryByRole('button', { name: zh.generate })).toBeNull()
    expect(screen.queryByRole('region', { name: zh['pairing.title'] })).toBeNull()
    expect(panelCalls(call)).toEqual([])

    await act(async () => { await fiber.dispose() })
    expect(slots.entries('settings.section')).toEqual([])
    expect(slots.entries('shell.overlay')).toEqual([])
    expect(screen.queryByRole('region', { name: devices.title })).toBeNull()
  })

  it('titles the section in every shipped language', async () => {
    const { slots, locale } = await bench('desktop')
    const entry = slots.entries('settings.section')[0]
    for (const language of ['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt'] as const) {
      if (language !== 'zh' && language !== 'en') onTestFinished(locale.addLanguage({ id: language, label: language, fallback: 'en' }))
      locale.setLocale(language)
      expect(resolveSlotLabel(entry?.options.label)).toBe(desktopLocales[language].title)
    }
  })

  it('registers nothing and reads nothing until the connection may read the directory', async () => {
    const { slots, call } = await bench('desktop', action => action !== 'deviceHub/list')
    expect(slots.entries('settings.section')).toEqual([])
    expect(slots.entries('shell.overlay')).toEqual([])
    expect(panelCalls(call)).toEqual([])
  })
})

describe('browser window', () => {
  it('keeps devices inside the Remote connection panel', async () => {
    const { slots, call } = await bench('browser')
    render(slots.renderSlot('root', {}))
    expect(await screen.findByRole('region', { name: devices.title })).toBeTruthy()
    expect(screen.getByRole('button', { name: zh.generate })).toBeTruthy()
    const [entry, ...others] = slots.entries('settings.section')
    expect(others).toEqual([])
    expect(entry?.options.id).toBe('remote-connection')
    expect(resolveSlotLabel(entry?.options.label)).toBe(zh.title)
    expect(slots.entries('settings.remoteConnection.extensions').map(extension => extension.options.id)).toEqual(['devices'])
    expect(slots.entries('shell.overlay').map(overlay => overlay.options.id)).toContain('remote-connection-device-logout')
    expect(panelCalls(call).length).toBeGreaterThan(0)
  })
})
