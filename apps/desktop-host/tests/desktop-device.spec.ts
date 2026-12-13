/** VibeDev fork: the Desktop window's Peer as this profile's desktop device in Device Hub. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import type { PeerScope } from '@deepseek-ai/dsh-client-connection'
import DeviceHub from '@deepseek-ai/dsh-device-hub'
import type { DeviceId } from '@deepseek-ai/dsh-device-hub/types'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'
import { expect, it, onTestFinished, vi } from 'vitest'
import { DESKTOP_DEVICE_ISSUER, desktopDeviceId, desktopPlatform, installDesktopDevice } from '../src/desktop-device.ts'

const secret = 'A'.repeat(43)
const loginAt = Date.UTC(2026, 11, 12, 8)
const hubConfig = { maxDevices: 8, pollIntervalMs: 500 }
const uuid8 = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

function profileDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibedev-desktop-device-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

/** A Host with Connection, the Desktop credential provider and, unless declined, Device Hub. */
async function desktopHost(withHub = true) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(Connection).await()
  const hub = withHub ? ctx.plugin(DeviceHub, hubConfig) : undefined
  await hub?.await()
  const authentication = ctx.plugin(DesktopAuthentication, { readSecret: () => secret })
  await authentication.await()
  const admission = ctx.connection.authentication.authenticate({ headers: { cookie: `dsh-desktop-session=${secret}` } })
  if ('rejection' in admission) throw new Error('The Desktop provider did not admit its credential')
  /** Device Hub as the given Peer calls it over the Gateway. */
  const as = (peer: PeerScope) => ctx.extend({ invocation: {
    service: 'deviceHub', request: { namespace: 'deviceHub', method: 'list', args: {} }, peer, signal: peer.signal,
    uplink() { throw new Error('Device Hub has no uplink') },
  } }).deviceHub
  return { ctx, hub, authentication, window: admission.peer, as }
}

it('binds the Desktop window as the current desktop device, so it can sign other devices out', async () => {
  const { ctx, window, as } = await desktopHost()
  const phone = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const phoneId = 'phone-device' as DeviceId
  ctx.deviceHub.bind(phone, { id: phoneId, kind: 'phone', platform: 'ios', secure: true })
  // Without the binding the window has no device: no "This device" row and no sign-out.
  expect(as(window).list(window.signal).currentDeviceId).toBeNull()
  await expect(as(window).requestLogout(phoneId, window.signal)).rejects.toMatchObject({ code: 'device-hub/device-required' })

  const dir = profileDir()
  const id = installDesktopDevice(ctx, window, dir, loginAt)
  expect(id).toBe(desktopDeviceId(dir))
  await vi.waitFor(() => { expect(as(window).list(window.signal).currentDeviceId).toBe(id) })
  const list = as(window).list(window.signal)
  expect(list.hostId).not.toBe(id)
  expect(list.devices).toContainEqual({
    id, kind: 'desktop', platform: desktopPlatform(), secure: false, lastLoginAt: loginAt,
    attributes: { 'vibedev/local-desktop': true },
    states: [{ source: 'dsh/admission', status: 'preparing' }],
  })
  expect(list.devices.map(device => device.id)).toContain(phoneId)
  expect(as(phone).list(phone.signal).currentDeviceId).toBe(phoneId)

  // The window now passes Device Hub's identified-device check; nothing here issued the phone's sign-in.
  await expect(as(window).requestLogout(phoneId, window.signal)).resolves.toEqual({ status: 'rejected', reason: 'no-known-issuer' })
  await expect(as(window).requestLogout(id, window.signal)).rejects.toMatchObject({ code: 'device-hub/current-device' })
  // Another device that tries to sign the window out learns that this device does not support it.
  await expect(as(phone).requestLogout(id, phone.signal)).resolves.toEqual({ status: 'rejected', reason: 'unsupported' })
  expect(ctx.deviceHub.get(id)?.states).toEqual([{ source: 'dsh/admission', status: 'preparing' }])
})

it('goes online with the window presence stream and leaves the directory with the Desktop Peer', async () => {
  const { ctx, authentication, window, as } = await desktopHost()
  const id = installDesktopDevice(ctx, window, profileDir(), loginAt)
  await vi.waitFor(() => { expect(ctx.deviceHub.lookup(window)?.id).toBe(id) })
  const tab = new AbortController()
  const presence = as(window).presence(tab.signal)[Symbol.asyncIterator]()
  expect(await presence.next()).toEqual({ done: false, value: { hostId: ctx.deviceHub.hostId, recognition: null } })
  expect(ctx.deviceHub.get(id)?.states).toEqual([{ source: 'dsh/gateway', status: 'live' }])
  tab.abort()
  expect((await presence.next()).done).toBe(true)
  expect(ctx.deviceHub.get(id)?.states).toEqual([{ source: 'dsh/gateway', status: 'disconnected' }])
  await authentication.dispose()
  expect(window.signal.aborted).toBe(true)
  expect(ctx.deviceHub.lookup(window)).toBeUndefined()
})

it('registers the window again with the same ID and sign-in time whenever Device Hub mounts', async () => {
  const { ctx, window, as } = await desktopHost(false)
  const id = installDesktopDevice(ctx, window, profileDir(), loginAt)
  const first = ctx.plugin(DeviceHub, hubConfig)
  await first.await()
  await vi.waitFor(() => { expect(as(window).list(window.signal).currentDeviceId).toBe(id) })
  const phone = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  ctx.deviceHub.bind(phone, { id: 'phone-device' as DeviceId, kind: 'phone', secure: true })
  await first.dispose()
  const second = ctx.plugin(DeviceHub, hubConfig)
  await second.await()
  await vi.waitFor(() => { expect(as(window).list(window.signal).currentDeviceId).toBe(id) })
  expect(ctx.deviceHub.get(id)).toMatchObject({ id, kind: 'desktop', lastLoginAt: loginAt })
  ctx.deviceHub.bind(phone, { id: 'phone-device' as DeviceId, kind: 'phone', secure: true })
  await expect(as(phone).requestLogout(id, phone.signal)).resolves.toEqual({ status: 'rejected', reason: 'unsupported' })
})

it('binds no Desktop Peer that already ended, while its issuer still claims the device ID', async () => {
  const { ctx, authentication, window, as } = await desktopHost(false)
  await authentication.dispose()
  const id = installDesktopDevice(ctx, window, profileDir(), loginAt)
  await ctx.plugin(DeviceHub, hubConfig).await()
  const phone = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  ctx.deviceHub.bind(phone, { id: 'phone-device' as DeviceId, kind: 'phone', secure: true })
  // The issuer still claims the window's ID, so the answer stays specific without a row.
  await vi.waitFor(async () => {
    await expect(as(phone).requestLogout(id, phone.signal)).resolves.toEqual({ status: 'rejected', reason: 'unsupported' })
  })
  expect(ctx.deviceHub.get(id)).toBeUndefined()
  // The claim is the window's own issuer registration.
  expect(() => ctx.deviceHub.registerLogoutProvider(DESKTOP_DEVICE_ISSUER, {
    mode: 'none', ownsDevice: () => false, revokeDevice: () => ({ state: 'failed' }), onLogoutFailed: () => {},
  })).toThrow(expect.objectContaining({ code: 'DEVICE_HUB_DUPLICATE' }))
})

it('leaves a binding another provider made for the Desktop Peer in place', async () => {
  const { ctx, window, as } = await desktopHost()
  const elsewhere = 'bound-elsewhere' as DeviceId
  ctx.deviceHub.bind(window, { id: elsewhere, kind: 'desktop', secure: false })
  const id = installDesktopDevice(ctx, window, profileDir(), loginAt)
  const phone = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  ctx.deviceHub.bind(phone, { id: 'phone-device' as DeviceId, kind: 'phone', secure: true })
  await vi.waitFor(async () => {
    await expect(as(phone).requestLogout(id, phone.signal)).resolves.toEqual({ status: 'rejected', reason: 'unsupported' })
  })
  expect(as(window).list(window.signal).currentDeviceId).toBe(elsewhere)
  expect(ctx.deviceHub.get(id)).toBeUndefined()
})

it('derives one UUID per profile directory without storing anything', () => {
  const dir = profileDir()
  const id = desktopDeviceId(dir)
  expect(id).toMatch(uuid8)
  expect(desktopDeviceId(dir)).toBe(id)
  expect(desktopDeviceId(dir + sep)).toBe(id)
  expect(desktopDeviceId(profileDir())).not.toBe(id)
  if (process.platform === 'win32') expect(desktopDeviceId(dir.toUpperCase())).toBe(id)
  const missing = join(dir, 'missing')
  expect(desktopDeviceId(missing)).toMatch(uuid8)
  expect(desktopDeviceId(missing)).toBe(desktopDeviceId(missing))
  expect(desktopDeviceId(missing)).not.toBe(id)
})

it('names the platform the way the device list does', () => {
  expect(desktopPlatform('win32')).toBe('windows')
  expect(desktopPlatform('darwin')).toBe('macos')
  expect(desktopPlatform('linux')).toBe('linux')
  expect(desktopPlatform('freebsd')).toBe('freebsd')
})
