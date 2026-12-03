import { AwsV4Signer } from 'aws4fetch'
import type { MemoryBucket } from './memory-bucket.js'

/** The credential and bucket a {@link MemoryS3Endpoint} answers for. */
interface MemoryS3EndpointOptions {
  bucketName: string
  accessKeyId: string
  secretAccessKey: string
  region: string
}

/** An S3 error response, shaped as S3 sends it, with whatever extra elements the error carries. */
function s3Error(status: number, code: string, extra: Record<string, string> = {}): Response {
  const elements = Object.entries({ Code: code, Message: `${code}.`, ...extra })
    .map(([name, value]) => `<${name}>${value}</${name}>`)
    .join('')
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Error>${elements}</Error>`, {
    status,
    headers: { 'Content-Type': 'application/xml' }
  })
}

/**
 * A metadata value as R2 sends it back over the S3 API: each run of non-ASCII characters as an RFC 2047 encoded word
 * in UTF-8 Q-encoding, the ASCII around it unchanged (`Kitchen =?utf-8?Q?=E2=80=93?= before.pdf`, as R2 answered on
 * 2026-12-03).
 */
function asHeaderValue(value: string): string {
  return value.replace(/[^\x00-\x7f]+/gu, (run) => {
    const bytes = Array.from(
      new TextEncoder().encode(run),
      (byte) => `=${byte.toString(16).toUpperCase().padStart(2, '0')}`
    )
    return `=?utf-8?Q?${bytes.join('')}?=`
  })
}

/**
 * An in-memory S3 endpoint over a {@link MemoryBucket}, so objects written through the S3 API, through a presigned
 * URL and through an R2 binding all land in one store. It behaves as S3 does where `S3Storage` relies on it: it
 * checks every request's Signature Version 4 signature (header or query form) by re-signing it with aws4fetch,
 * honours `If-None-Match: *` and `Range`, answers 416 for a range starting at or past the end, and treats deleting
 * an absent key as success. Route it with msw, or call {@link handle} from a stubbed `fetch`.
 */
export class MemoryS3Endpoint {
  /** When set, GETs answer 200 with the whole object whatever `Range` asks, as a store or proxy that drops it would. */
  ignoresRanges = false

  /** When set, GETs and HEADs leave out `Content-Length`, as a proxy that re-chunks or compresses a body may. */
  omitsContentLength = false

  constructor(
    readonly bucket: MemoryBucket,
    private readonly options: MemoryS3EndpointOptions
  ) {}

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const [, bucketName, ...keySegments] = url.pathname.split('/')
    if (bucketName !== this.options.bucketName) return s3Error(404, 'NoSuchBucket')

    const signatureError = await this.signatureError(request)
    if (signatureError) return signatureError

    const key = decodeURIComponent(keySegments.join('/'))
    switch (request.method) {
      case 'PUT':
        return this.put(key, request)
      case 'GET':
      case 'HEAD':
        return this.read(key, request)
      case 'DELETE':
        this.bucket.objects.delete(key)
        return new Response(null, { status: 204 })
      default:
        return s3Error(405, 'MethodNotAllowed')
    }
  }

  // MARK: - Operations

  private async put(key: string, request: Request): Promise<Response> {
    const bytes = new Uint8Array(await request.arrayBuffer())
    const declaredLength = request.headers.get('content-length')
    if (declaredLength !== null && Number(declaredLength) !== bytes.length) return s3Error(400, 'IncompleteBody')

    if (request.headers.get('if-none-match') === '*' && this.bucket.objects.has(key)) {
      return s3Error(412, 'PreconditionFailed')
    }

    const customMetadata: Record<string, string> = {}
    for (const [name, value] of request.headers) {
      if (name.startsWith('x-amz-meta-')) customMetadata[name.slice('x-amz-meta-'.length)] = value
    }

    const contentType = request.headers.get('content-type')
    const contentDisposition = request.headers.get('content-disposition')
    this.bucket.objects.set(key, {
      bytes,
      httpMetadata: {
        ...(contentType === null ? {} : { contentType }),
        ...(contentDisposition === null ? {} : { contentDisposition })
      },
      customMetadata
    })
    return new Response(null, { status: 200, headers: { ETag: `"${crypto.randomUUID()}"` } })
  }

  private read(key: string, request: Request): Response {
    const object = this.bucket.objects.get(key)
    if (!object) return request.method === 'HEAD' ? new Response(null, { status: 404 }) : s3Error(404, 'NoSuchKey')

    const headers = new Headers()
    if (object.httpMetadata.contentType) headers.set('Content-Type', object.httpMetadata.contentType)
    if (object.httpMetadata.contentDisposition) {
      headers.set('Content-Disposition', object.httpMetadata.contentDisposition)
    }
    for (const [name, value] of Object.entries(object.customMetadata)) {
      headers.set(`x-amz-meta-${name}`, asHeaderValue(value))
    }

    const size = object.bytes.length
    const range = request.headers.get('range')?.match(/^bytes=(\d+)-(\d*)$/)
    let bytes = object.bytes
    let status = 200
    if (range && !this.ignoresRanges) {
      const start = Number(range[1])
      if (start >= size) {
        headers.set('Content-Range', `bytes */${size}`)
        return s3Error(416, 'InvalidRange')
      }

      const end = Math.min(range[2] === '' ? size - 1 : Number(range[2]), size - 1)
      bytes = object.bytes.slice(start, end + 1)
      status = 206
      headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
    }

    if (!this.omitsContentLength) headers.set('Content-Length', String(bytes.length))
    return new Response(request.method === 'HEAD' ? null : bytes, { status, headers })
  }

  // MARK: - Signatures

  /** The 403 S3 answers a request whose signature doesn't verify, or `undefined` when it does. */
  private async signatureError(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url)
    const authorization = request.headers.get('authorization')
    const presigned = url.searchParams.get('X-Amz-Signature')

    const credential = authorization
      ? authorization.match(/Credential=([^,\s]+)/)?.[1]
      : url.searchParams.get('X-Amz-Credential')
    const signedHeaders = authorization
      ? authorization.match(/SignedHeaders=([^,\s]+)/)?.[1]
      : url.searchParams.get('X-Amz-SignedHeaders')
    const signature = authorization ? authorization.match(/Signature=([0-9a-f]+)/)?.[1] : presigned
    const datetime = authorization ? request.headers.get('x-amz-date') : url.searchParams.get('X-Amz-Date')
    const refusal = s3Error(403, 'SignatureDoesNotMatch', {
      AWSAccessKeyId: credential?.split('/')[0] ?? '',
      StringToSign: 'AWS4-HMAC-SHA256'
    })
    if (!credential || !signedHeaders || !signature || !datetime) return refusal

    const [accessKeyId, , region, service] = credential.split('/')
    if (accessKeyId !== this.options.accessKeyId || region !== this.options.region || service !== 's3') return refusal

    const headers = new Headers()
    for (const name of signedHeaders.split(';')) {
      if (name === 'host') continue

      const value = request.headers.get(name)
      if (value === null) return refusal

      headers.set(name, value)
    }

    const unsignedURL = new URL(url)
    unsignedURL.searchParams.delete('X-Amz-Signature')
    const reference = await new AwsV4Signer({
      method: request.method,
      url: unsignedURL.toString(),
      headers,
      accessKeyId: this.options.accessKeyId,
      secretAccessKey: this.options.secretAccessKey,
      region: this.options.region,
      service: 's3',
      datetime,
      signQuery: !authorization,
      allHeaders: true
    }).sign()

    const expected = authorization
      ? reference.headers.get('authorization')?.match(/Signature=([0-9a-f]+)/)?.[1]
      : reference.url.searchParams.get('X-Amz-Signature')
    return expected === signature ? undefined : refusal
  }
}
