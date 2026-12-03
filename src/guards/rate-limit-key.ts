import { parseIPv6 } from '#ip-address.js'

/**
 * The rate-limit key for a client address: an IPv6 address is reduced to its /64 network, and an
 * IPv4-mapped IPv6 address to its IPv4 address. A host normally controls a whole /64 and can send from
 * any address in it, so keying on the full address would give it a fresh bucket per request. IPv4
 * addresses, and anything that doesn't parse, are returned unchanged.
 *
 * The default key of {@link RateLimitGuard}; use it in a custom `key` to keep the same grouping.
 *
 * @param address - The client address, as `GuardContext.clientAddress` reports it.
 * @returns The key to throttle the client under.
 */
export function rateLimitKeyForAddress(address: string): string {
  if (!address.includes(':')) return address

  // A zone index (`fe80::1%eth0`) names an interface, not part of the address.
  const groups = parseIPv6(address.replace(/%.*$/, ''))
  if (!groups) return address

  const isIPv4Mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff
  if (isIPv4Mapped) {
    const [high = 0, low = 0] = groups.slice(6)
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
  }

  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`
}
