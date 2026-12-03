// RFC 2047 encoded words in an S3 metadata header. S3 metadata travels in HTTP headers, which carry ASCII only, so a
// store sends a non-ASCII value back with its non-ASCII runs encoded: R2 answers a stored `Kitchen – before.pdf` with
// `Kitchen =?utf-8?Q?=E2=80=93?= before.pdf`, and AWS documents the same encoding. Only UTF-8 words are decoded.

/** One encoded word: `=?charset?encoding?text?=`. */
const ENCODED_WORD = /=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g

/** The bytes of one encoded word's text, or `undefined` when it is malformed. */
function wordBytes(encoding: string, text: string): number[] | undefined {
  if (encoding.toUpperCase() === 'B') {
    try {
      return Array.from(atob(text), (character) => character.charCodeAt(0))
    } catch {
      return undefined
    }
  }

  const bytes: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (character === '_') {
      bytes.push(0x20)
    } else if (character === '=') {
      const byte = text.slice(index + 1, index + 3)
      if (!/^[0-9A-Fa-f]{2}$/.test(byte)) return undefined

      bytes.push(parseInt(byte, 16))
      index += 2
    } else {
      bytes.push(text.charCodeAt(index))
    }
  }
  return bytes
}

/**
 * Decodes a metadata header value that may hold RFC 2047 encoded words.
 *
 * @param value - The header value as received.
 * @returns The decoded value, or `undefined` when it isn't printable ASCII, holds a word in a charset other than
 * UTF-8 or a malformed one, or decodes to bytes that aren't UTF-8, so a caller never shows a garbled value.
 */
export function decodeEncodedWords(value: string): string | undefined {
  if (!/^[\x20-\x7e]+$/.test(value)) return undefined

  // Whitespace between adjacent encoded words is folding, not content; a character's bytes may span the two words.
  const unfolded = value.replace(/(\?=)\s+(?==\?)/g, '$1')
  const bytes: number[] = []
  let position = 0
  for (const match of unfolded.matchAll(ENCODED_WORD)) {
    const [word, charset = '', encoding = '', text = ''] = match
    if (charset.toLowerCase() !== 'utf-8') return undefined

    const decoded = wordBytes(encoding, text)
    if (!decoded) return undefined

    for (const character of unfolded.slice(position, match.index)) bytes.push(character.charCodeAt(0))
    bytes.push(...decoded)
    position = match.index + word.length
  }
  for (const character of unfolded.slice(position)) bytes.push(character.charCodeAt(0))

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes))
  } catch {
    return undefined
  }
}
