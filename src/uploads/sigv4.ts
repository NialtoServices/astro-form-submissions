// AWS Signature Version 4, on Web Crypto (no dependency), for the S3-compatible API R2 exposes. Two forms share one
// canonical request: a presigned URL (`presignURL`), which hands a browser a URL to PUT to, and header signing
// (`signHeaders`), with which `S3Storage` calls the S3 API itself. References, in the Amazon S3 API documentation:
// "Authenticating Requests: Using Query Parameters (AWS Signature Version 4)" and "Signature Calculations for the
// Authorization Header: Transferring Payload in a Single Chunk".

const encoder = new TextEncoder()

/** Options for {@link presignURL}. */
interface PresignURLOptions {
  /** The HTTP method the URL authorises (e.g. `PUT`). */
  method: string

  /** The object's URL. Its own query parameters, if any, are signed too. */
  url: URL

  /**
   * Headers the request must carry with exactly these values, beyond `host` (which is always signed).
   * Names are matched case-insensitively.
   */
  headers?: Record<string, string>

  /** The access key id of the credential. */
  accessKeyId: string

  /** The secret access key of the credential. */
  secretAccessKey: string

  /** The signing region; R2 uses `auto`. */
  region: string

  /** The signing service; `s3` for the S3-compatible API. */
  service: string

  /** How long the URL stays valid, in seconds (1 to 604800). */
  expiresInSeconds: number

  /** The signing instant. Default now. */
  date?: Date
}

/** Options for {@link signHeaders}. */
interface SignHeadersOptions {
  /** The HTTP method of the request (e.g. `GET`). */
  method: string

  /** The request's URL. Its own query parameters, if any, are signed too. */
  url: URL

  /**
   * Headers the request carries, all of which are signed beside `host`. An `x-amz-content-sha256` among them is
   * the payload hash; without one the payload is unsigned (`UNSIGNED-PAYLOAD`).
   */
  headers?: Record<string, string>

  /** The access key id of the credential. */
  accessKeyId: string

  /** The secret access key of the credential. */
  secretAccessKey: string

  /** The signing region; R2 uses `auto`. */
  region: string

  /** The signing service; `s3` for the S3-compatible API. */
  service: string

  /** The signing instant. Default now. */
  date?: Date
}

/** What both signing forms need of a request to sign it. */
interface CanonicalRequestOptions {
  method: string
  url: URL

  /** The headers to sign, `host` included, keyed by lower-case name. */
  headers: Map<string, string>
  payloadHash: string
  amzDate: string
  credentialScope: string
  secretAccessKey: string
  region: string
  service: string
}

/**
 * Percent-encodes per RFC 3986, as SigV4 requires: `encodeURIComponent` leaves `!'()*` unescaped, which
 * the canonical form does not.
 */
export function encodeRFC3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
}

async function hmac(key: ArrayBuffer | Uint8Array<ArrayBuffer>, value: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(value))
}

/** The `YYYYMMDDTHHMMSSZ` timestamp SigV4 signs with. */
function amzDateOf(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

/** The headers to sign, keyed by lower-case name, with values trimmed and inner whitespace collapsed. */
function canonicalHeaderMap(url: URL, headers: Record<string, string>): Map<string, string> {
  const canonical = new Map<string, string>([['host', url.host]])
  for (const [name, value] of Object.entries(headers)) {
    canonical.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '))
  }
  return canonical
}

function signedHeaderNames(headers: Map<string, string>): string {
  return [...headers.keys()].sort().join(';')
}

/** Signs the canonical form of a request, returning the hex signature and the canonical query it signed. */
async function signCanonicalRequest(
  options: CanonicalRequestOptions
): Promise<{ signature: string; canonicalQuery: string }> {
  const { url, headers, amzDate, credentialScope } = options
  const headerNames = [...headers.keys()].sort()
  const canonicalHeaders = headerNames.map((name) => `${name}:${headers.get(name)}\n`).join('')

  const canonicalQuery = [...url.searchParams]
    .map(([key, value]) => [encodeRFC3986(key), encodeRFC3986(value)] as const)
    .sort(([keyA, valueA], [keyB, valueB]) => (keyA === keyB ? (valueA < valueB ? -1 : 1) : keyA < keyB ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join('&')

  // S3 signs the path exactly as sent: each segment encoded once, slashes kept.
  const canonicalURI = url.pathname
    .split('/')
    .map((segment) => encodeRFC3986(decodeURIComponent(segment)))
    .join('/')

  const canonicalRequest = [
    options.method,
    canonicalURI,
    canonicalQuery,
    canonicalHeaders,
    headerNames.join(';'),
    options.payloadHash
  ].join('\n')

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, await sha256Hex(canonicalRequest)].join('\n')

  const dateKey = await hmac(encoder.encode(`AWS4${options.secretAccessKey}`), amzDate.slice(0, 8))
  const regionKey = await hmac(dateKey, options.region)
  const serviceKey = await hmac(regionKey, options.service)
  const signingKey = await hmac(serviceKey, 'aws4_request')
  return { signature: hex(await hmac(signingKey, stringToSign)), canonicalQuery }
}

/**
 * Presigns a request as a URL carrying its own authentication. The payload is unsigned
 * (`UNSIGNED-PAYLOAD`), so the URL authorises any body; constrain what may be stored through the signed
 * headers (`content-length` bounds its size) and by checking the stored object afterwards.
 *
 * @param options - The request to authorise and the credential to sign it with.
 * @returns The presigned URL.
 */
export async function presignURL(options: PresignURLOptions): Promise<URL> {
  const { accessKeyId, region, service, expiresInSeconds } = options
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > 604_800) {
    throw new Error('A presigned URL must expire within 1 to 604800 seconds.')
  }

  const amzDate = amzDateOf(options.date ?? new Date())
  const credentialScope = `${amzDate.slice(0, 8)}/${region}/${service}/aws4_request`
  const headers = canonicalHeaderMap(options.url, options.headers ?? {})

  const url = new URL(options.url)
  url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256')
  url.searchParams.set('X-Amz-Credential', `${accessKeyId}/${credentialScope}`)
  url.searchParams.set('X-Amz-Date', amzDate)
  url.searchParams.set('X-Amz-Expires', String(expiresInSeconds))
  url.searchParams.set('X-Amz-SignedHeaders', signedHeaderNames(headers))

  const { signature, canonicalQuery } = await signCanonicalRequest({
    ...options,
    url,
    headers,
    payloadHash: 'UNSIGNED-PAYLOAD',
    amzDate,
    credentialScope
  })

  // The URL's own serialisation of the query is not the canonical form, but the server re-derives the
  // canonical form from the parameters, so only the signature itself must be appended verbatim.
  url.search = `${canonicalQuery}&X-Amz-Signature=${signature}`
  return url
}

/**
 * Signs a request in its headers: returns the given headers plus `x-amz-date`, `x-amz-content-sha256` and the
 * `authorization` that authenticates them. Every given header is signed, so a proxy can't alter or drop one (an
 * `If-None-Match`, a `Range`) without the server refusing the request.
 *
 * @param options - The request to sign and the credential to sign it with.
 * @returns The headers to send the request with.
 */
export async function signHeaders(options: SignHeadersOptions): Promise<Headers> {
  const { accessKeyId, region, service } = options
  const amzDate = amzDateOf(options.date ?? new Date())
  const credentialScope = `${amzDate.slice(0, 8)}/${region}/${service}/aws4_request`

  const headers = canonicalHeaderMap(options.url, options.headers ?? {})
  const payloadHash = headers.get('x-amz-content-sha256') ?? 'UNSIGNED-PAYLOAD'
  headers.set('x-amz-content-sha256', payloadHash)
  headers.set('x-amz-date', amzDate)

  const { signature } = await signCanonicalRequest({ ...options, headers, payloadHash, amzDate, credentialScope })

  const signed = new Headers(options.headers)
  signed.set('x-amz-content-sha256', payloadHash)
  signed.set('x-amz-date', amzDate)
  signed.set(
    'authorization',
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaderNames(headers)}, ` +
      `Signature=${signature}`
  )
  return signed
}
