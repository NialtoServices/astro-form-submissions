/** Parses an IPv6 address into its eight 16-bit groups, or `null` when it isn't one. */
export function parseIPv6(address: string): number[] | null {
  let text = address.toLowerCase()

  // A trailing dotted quad (`::ffff:192.0.2.1`) stands for the last two groups.
  const dottedQuad = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (dottedQuad) {
    const octets = dottedQuad.slice(1).map(Number)
    if (octets.some((octet) => octet > 255)) return null

    const [first = 0, second = 0, third = 0, fourth = 0] = octets
    const high = ((first << 8) | second).toString(16)
    const low = ((third << 8) | fourth).toString(16)
    text = `${text.slice(0, dottedQuad.index)}${high}:${low}`
  }

  const halves = text.split('::')
  if (halves.length > 2) return null

  const toGroups = (half: string | undefined) => (half ? half.split(':') : [])
  const head = toGroups(halves[0])
  const tail = toGroups(halves[1])
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null

  const groups = [...head, ...Array<string>(halves.length === 1 ? 0 : missing).fill('0'), ...tail]
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null

  return groups.map((group) => parseInt(group, 16))
}

/** Whether a string is an IPv4 address in dotted-quad form. */
function isIPv4(address: string): boolean {
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  return octets !== null && octets.slice(1).every((octet) => Number(octet) <= 255)
}

/**
 * Whether a string is a bare IP address: IPv4 in dotted-quad form, or IPv6 with an optional zone index. An address
 * with a port, in brackets or with anything around it is not.
 *
 * @param address - The string to check.
 * @returns `true` for an IP address.
 */
export function isIPAddress(address: string): boolean {
  return isIPv4(address) || parseIPv6(address.replace(/%[^%]+$/, '')) !== null
}
