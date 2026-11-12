/** The `webRuntime` compatibility plugin gives plugins written before dsh-v0.2.1-alpha.2 the service they inject. */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply, inject, name } from '../src/index.ts'
import { provideWebRuntime, resolveLanTrust, type WebRuntimeSources, type WebRuntimeValues } from '../src/web-runtime.ts'

const interfaces = {
  loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  ethernet: [{ address: '192.168.1.20', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }],
}

/** A plugin context holding the two services and recording what is provided. */
function sources(startup: { trustedHosts?: readonly string[] } | undefined) {
  const provided: Record<string, WebRuntimeValues> = {}
  const server = { host: '127.0.0.1' }
  function get(name: 'webServer'): typeof server
  function get(name: 'webStartup'): typeof startup
  function get(name: 'webServer' | 'webStartup') { return name === 'webServer' ? server : startup }
  const context: WebRuntimeSources = {
    get,
    provide: (key, value) => { provided[key] = value },
  }
  return { context, provided }
}

describe('webRuntime compatibility', () => {
  it('waits for the web server and the startup values', () => {
    expect(name).toBe('vibedev-web-runtime')
    expect(inject).toEqual(['webServer', 'webStartup'])
  })

  it('trusts only the explicit hosts on a loopback bind, as dsh-v0.2.1-alpha.1 did', () => {
    expect(resolveLanTrust('127.0.0.1', ['app.internal'], interfaces)).toEqual({ lanAddresses: [], trustedHosts: ['app.internal'] })
  })

  it('adds the LAN IPv4 addresses first when the server listens on every interface', () => {
    expect(resolveLanTrust('0.0.0.0', ['app.internal'], interfaces)).toEqual({
      lanAddresses: ['192.168.1.20'], trustedHosts: ['192.168.1.20', 'app.internal'],
    })
  })

  it('provides webRuntime from the bound web server and the --trusted-host values', () => {
    const { context, provided } = sources({ trustedHosts: ['tv.local:3180'] })
    provideWebRuntime(context)
    expect(provided.webRuntime).toEqual({ lanAddresses: [], trustedHosts: ['tv.local:3180'] })
    const withoutFlags = sources({})
    provideWebRuntime(withoutFlags.context)
    expect(withoutFlags.provided.webRuntime).toEqual({ lanAddresses: [], trustedHosts: [] })
  })

  it('reads both services from a real plugin context', () => {
    const ctx = new Context()
    ctx.provide('webServer', { host: '127.0.0.1' })
    ctx.provide('webStartup', { trustedHosts: ['tv.local:3180'] })
    apply(ctx)
    expect(ctx.get('webRuntime')).toEqual({ lanAddresses: [], trustedHosts: ['tv.local:3180'] })
  })
})
