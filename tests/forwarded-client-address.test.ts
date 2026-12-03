import type { StandardSchemaV1 } from '@standard-schema/spec'
import { forwardedClientAddress } from '#forwarded-client-address.js'
import { InMemoryRateLimiter } from '#guards/in-memory-rate-limiter.js'
import { RateLimitGuard } from '#guards/rate-limit.js'
import { createFormRoute } from '#route.js'
import { describe, expect, it } from 'vitest'
import { makeRouteContext } from './support/harness.js'

/** The address the resolver reads from a request carrying these `X-Forwarded-For` values. */
function resolve(trustedProxies: number, ...forwardedFor: string[]) {
  const headers = new Headers()
  for (const value of forwardedFor) headers.append('X-Forwarded-For', value)
  return forwardedClientAddress({ trustedProxies })(makeRouteContext({ headers, clientAddress: '10.0.0.2' }))
}

describe('forwardedClientAddress', () => {
  it('uses the last entry with one trusted proxy, whatever the client put before it', () => {
    expect(resolve(1, '203.0.113.9, 192.0.2.1, 198.51.100.7')).toBe('198.51.100.7')
  })

  it('uses the second-to-last entry with two trusted proxies', () => {
    expect(resolve(2, '203.0.113.9, 198.51.100.7, 10.0.0.1')).toBe('198.51.100.7')
  })

  it('reads entries across repeated headers in order', () => {
    expect(resolve(1, '203.0.113.9', '198.51.100.7')).toBe('198.51.100.7')
  })

  it('ignores whitespace around entries', () => {
    expect(resolve(1, '203.0.113.9 ,   198.51.100.7  ')).toBe('198.51.100.7')
  })

  it('reads an IPv6 entry', () => {
    expect(resolve(1, '2001:db8::1')).toBe('2001:db8::1')
  })

  it('resolves no address without the header, rather than falling back to the connecting address', () => {
    expect(resolve(1)).toBeUndefined()
  })

  it('resolves no address when there are fewer entries than trusted proxies', () => {
    expect(resolve(2, '198.51.100.7')).toBeUndefined()
  })

  it.each(['unknown', '_hidden', '198.51.100.7:443', '[2001:db8::1]', '256.0.0.1', ''])(
    'resolves no address for the entry %j, which is not an IP address',
    (entry) => {
      expect(resolve(1, `203.0.113.9, ${entry}`)).toBeUndefined()
    }
  )

  it.each([0, -1, 1.5, Number.NaN])('refuses %s trusted proxies', (trustedProxies) => {
    expect(() => forwardedClientAddress({ trustedProxies })).toThrow(
      'forwardedClientAddress `trustedProxies` must be a finite positive integer.'
    )
  })

  it('refuses to construct without trustedProxies', () => {
    expect(() => forwardedClientAddress({} as { trustedProxies: number })).toThrow(
      'forwardedClientAddress needs `trustedProxies`'
    )
  })

  it('groups IPv6 clients by /64 when the resolver feeds RateLimitGuard', async () => {
    const schema: StandardSchemaV1<Record<string, unknown>, { name: string }> = {
      '~standard': { version: 1, vendor: 'test', validate: () => ({ value: { name: 'Ada' } }) }
    }
    const route = createFormRoute({
      schema,
      clientAddress: forwardedClientAddress({ trustedProxies: 1 }),
      guards: [new RateLimitGuard({ limiter: new InMemoryRateLimiter({ limit: 1, windowSeconds: 60 }) })],
      onError: () => {}
    })
    const submit = (forwardedFor: string) => {
      const body = new FormData()
      body.set('name', 'Ada')
      return route(makeRouteContext({ body, headers: { 'X-Forwarded-For': forwardedFor } }))
    }

    expect((await submit('203.0.113.9, 2001:db8:0:1::1')).status).toBe(200)
    expect((await submit('192.0.2.50, 2001:db8:0:1::ffff')).status).toBe(429)
    expect((await submit('2001:db8:0:2::1')).status).toBe(200)
  })
})
