import type { ClientAddressResolver } from '#admission.js'
import { isIPAddress } from '#ip-address.js'
import { assertPositiveNumberOption } from '#numeric-options.js'

/** Options for {@link forwardedClientAddress}. */
export interface ForwardedClientAddressOptions {
  /**
   * How many reverse proxies of your own stand in front of the site, each appending to `X-Forwarded-For` the
   * address it received the request from: `1` for a single proxy such as Traefik, Caddy or nginx, `2` for a CDN in
   * front of one. Too low trusts an entry one of your proxies only passed along, which the client may have written;
   * too high reads past the client to an address it never had.
   */
  trustedProxies: number
}

/**
 * A {@link ClientAddressResolver} for a site behind reverse proxies of its own, reading `X-Forwarded-For` from the
 * right. Each trusted proxy appends the address it received the request from, so with `trustedProxies: n` the
 * client is the `n`th entry from the right. Every entry left of it is whatever the client sent, and reading one of
 * those (the first, say) would let a client pick a fresh rate-limit key for every request.
 *
 * It resolves no address when the header is absent, holds fewer entries than `trustedProxies`, or holds something
 * other than a bare IP address in the client's place. It never falls back to the connecting address, which a client
 * reaching the server directly could otherwise choose. Without an address, `RateLimitGuard` lets the request through
 * unthrottled and reports `rate-limit.no-client-key` (unless a custom `key` supplies its own dimension), and
 * Turnstile is asked without a `remoteip`. So the site must be reachable only through those proxies.
 *
 * @param options - How many trusted proxies stand in front of the site.
 * @returns The resolver, for the `clientAddress` option of `createFormRoute` and `createUploadRoute`.
 * @throws When `trustedProxies` is missing or isn't a positive integer.
 */
export function forwardedClientAddress(options: ForwardedClientAddressOptions): ClientAddressResolver {
  if (options.trustedProxies === undefined) {
    throw new Error(
      'forwardedClientAddress needs `trustedProxies`, the number of reverse proxies in front of the site.'
    )
  }

  assertPositiveNumberOption('forwardedClientAddress `trustedProxies`', options.trustedProxies, { integer: true })
  const { trustedProxies } = options

  return ({ request }) => {
    const forwardedFor = request.headers.get('x-forwarded-for')
    if (forwardedFor === null) return undefined

    const entries = forwardedFor.split(',')
    if (entries.length < trustedProxies) return undefined

    const address = entries[entries.length - trustedProxies]?.trim() ?? ''
    return isIPAddress(address) ? address : undefined
  }
}
