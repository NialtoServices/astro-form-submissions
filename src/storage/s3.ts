import { attachmentDisposition } from '#content-disposition.js'
import { decodeEncodedWords } from '#storage/encoded-words.js'
import { ObjectExistsError } from '#storage/object-exists-error.js'
import { CLAIM_MARKER_SUFFIX, decodedFilename } from '#storage/object-layout.js'
import { S3StorageError } from '#storage/s3-storage-error.js'
import type { FileStorage, PeekedObject, PutOptions, StoredObject, StreamPutOptions } from '#storage/storage.js'
import { encodeRFC3986, signHeaders } from '#uploads/sigv4.js'

/** Options for constructing an {@link S3Storage}. */
export interface S3StorageOptions {
  /**
   * The S3 API endpoint, without the bucket: objects are addressed path-style, as
   * `<endpoint>/<bucket>/<prefix><key>`. For R2, `https://<account-id>.r2.cloudflarestorage.com` (a bucket under a
   * jurisdiction uses its own, e.g. `https://<account-id>.eu.r2.cloudflarestorage.com`).
   */
  endpoint: string | URL

  /** The signing region: `auto` for R2, the bucket's region (e.g. `eu-west-2`) for AWS S3. */
  region: string

  /** The bucket name. */
  bucket: string

  /** The credential's access key id. For R2, an API token scoped to Object Read & Write on this bucket. */
  accessKeyId: string

  /** That credential's secret access key. */
  secretAccessKey: string

  /**
   * Key prefix applied to every stored object (e.g. `uploads/`), matching any {@link R2Storage} or
   * `R2PresignedUploadTarget` on the same bucket, so one lifecycle rule covers them all. Changing it invalidates
   * links to existing objects.
   */
  prefix?: string
}

/** The object facts a `HEAD` reports. */
interface ObjectHead {
  size: number
  contentType?: string
}

/** The request {@link S3Storage.send} signs and makes. */
interface S3Request {
  method: 'DELETE' | 'GET' | 'HEAD' | 'PUT'
  headers?: Record<string, string>
  body?: BodyInit
}

/** A byte count from a header, or `undefined` when the header is absent or isn't one. */
function byteCount(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || !/^\d+$/.test(value)) return undefined

  const count = Number(value)
  return Number.isSafeInteger(count) ? count : undefined
}

/**
 * Reads the bytes at `[offset, offset + length)` of a response body and cancels the rest, so a body larger than
 * the slice is never read in full.
 */
async function readSlice(response: Response, offset: number, length: number): Promise<Uint8Array> {
  const slice = new Uint8Array(length)
  let filled = 0
  let position = 0
  const reader = response.body?.getReader()
  if (!reader) return slice.subarray(0, 0)

  while (filled < length) {
    const { done, value } = await reader.read()
    if (done) break

    const start = Math.max(offset - position, 0)
    const end = Math.min(value.length, offset + length - position)
    if (start < end) {
      slice.set(value.subarray(start, end), filled)
      filled += end - start
    }
    position += value.length
  }

  discard(reader)
  return slice.subarray(0, filled)
}

/**
 * Drops a stream unread, so the connection carrying it is freed. Nothing waits on the cancellation, which some
 * `fetch` implementations never settle for a body they produced themselves.
 */
function discard(stream: ReadableStream | ReadableStreamDefaultReader | null | undefined): void {
  stream?.cancel().catch(() => {})
}

/**
 * A {@link FileStorage} backed by any S3-compatible bucket (Cloudflare R2, AWS S3, MinIO), reached over the S3
 * API with Signature Version 4 header-signed `fetch` requests on Web Crypto. It needs no runtime beyond the web
 * platform, so it serves a site that runs **outside a Cloudflare Worker** (on Node, say), where no bucket binding
 * exists, and runs on Workers too.
 *
 * It lays out objects exactly as {@link R2Storage} and `R2PresignedUploadTarget` do: the same prefixed keys, the
 * same claim markers, an `attachment` disposition and the percent-encoded filename. So adapters can share a bucket,
 * and a site can switch between them with uploads in flight. A non-ASCII filename `R2Storage` stored through the
 * binding comes back over the S3 API RFC 2047-encoded, and is decoded here.
 *
 * The store must refuse a `PUT` carrying `If-None-Match: *` over an existing object, as R2, AWS S3 and current
 * MinIO do: upload receipts and grants are single-use only because of it. A store that overwrites instead lets one
 * receipt serve any number of submissions, silently. `tests/storage/s3-server.test.ts` checks a store for it.
 */
export class S3Storage implements FileStorage {
  private readonly endpoint: URL

  // MARK: - Object Lifecycle

  /**
   * Creates an S3-backed storage.
   *
   * @param options - The endpoint, region, bucket, credential and optional key prefix.
   * @throws When a required option is empty, or the endpoint isn't an http(s) URL or carries a path, query or
   *   fragment.
   */
  constructor(private readonly options: S3StorageOptions) {
    for (const key of ['region', 'bucket', 'accessKeyId', 'secretAccessKey'] as const) {
      if (typeof options[key] !== 'string' || options[key] === '') {
        throw new Error(`S3Storage needs a non-empty \`${key}\`.`)
      }
    }

    const endpoint = URL.parse(options.endpoint)
    if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol)) {
      throw new Error('S3Storage needs an http(s) `endpoint`.')
    }

    // Every request's path is the bucket and key alone, so anything else in the endpoint would be silently dropped.
    if (endpoint.pathname !== '/' || endpoint.search !== '' || endpoint.hash !== '') {
      throw new Error(
        'S3Storage needs an `endpoint` without a path, query or fragment: the bucket goes in `bucket`, and keys under `prefix`.'
      )
    }

    this.endpoint = endpoint
  }

  // MARK: - FileStorage API

  async put(key: string, file: File, options: PutOptions): Promise<void> {
    const response = await this.send(key, { method: 'PUT', headers: this.metadataHeaders(options), body: file })
    await this.expectSuccess('put', key, response)
    discard(response.body)
  }

  async get(key: string): Promise<StoredObject | null> {
    const response = await this.send(key, { method: 'GET' })
    if (response.status === 404) {
      discard(response.body)
      return null
    }

    await this.expectSuccess('get', key, response)

    const filename = response.headers.get('x-amz-meta-filename')
    return {
      body: response.body ?? new ReadableStream({ start: (controller) => controller.close() }),
      contentType: response.headers.get('content-type') ?? undefined,
      filename:
        (filename === null ? undefined : decodeEncodedWords(filename)) ??
        decodedFilename(response.headers.get('x-amz-meta-filename-uri') ?? undefined)
    }
  }

  async delete(key: string): Promise<void> {
    const response = await this.send(key, { method: 'DELETE' })
    if (response.status === 404) {
      discard(response.body)
      return
    }

    await this.expectSuccess('delete', key, response)
    discard(response.body)
  }

  async putStream(key: string, body: ReadableStream, options: StreamPutOptions): Promise<void> {
    // Once a submission has claimed a key, its object may since have been deleted (a refusal, a rollback, an
    // erasure request), and a grant still within its lifetime must not write a fresh one there.
    if (await this.head('putStream', key, `${key}${CLAIM_MARKER_SUFFIX}`)) {
      discard(body)
      throw new ObjectExistsError(key)
    }

    // Workers only sends a stream of known length; FixedLengthStream declares it and errors the request if the bytes
    // run short or long. It exists only in the Workers runtime, and Node's fetch holds the body to Content-Length.
    const FixedLength = (globalThis as { FixedLengthStream?: new (length: number) => TransformStream })
      .FixedLengthStream
    const value = FixedLength ? body.pipeThrough(new FixedLength(options.size)) : body

    // A grant stays valid for its whole lifetime while the bytes are type-checked only on submission, so an
    // object that could be rewritten later would reach the recipient unchecked.
    const response = await this.send(key, {
      method: 'PUT',
      headers: { ...this.metadataHeaders(options), 'Content-Length': String(options.size), 'If-None-Match': '*' },
      body: value
    })
    if (response.status === 412 || response.status === 409) {
      discard(response.body)
      throw new ObjectExistsError(key)
    }

    await this.expectSuccess('putStream', key, response)
    discard(response.body)
  }

  async claim(key: string): Promise<boolean> {
    // The marker sits beside the object under the same prefix, so the lifecycle rule removes both. A 409 is S3
    // reporting a conditional write racing this one, which this claim must not count as won.
    const response = await this.send(`${key}${CLAIM_MARKER_SUFFIX}`, {
      method: 'PUT',
      headers: { 'If-None-Match': '*' },
      body: ''
    })
    if (response.status === 412 || response.status === 409) {
      discard(response.body)
      return false
    }

    await this.expectSuccess('claim', key, response)
    discard(response.body)
    return true
  }

  async peek(key: string, length: number): Promise<PeekedObject | null> {
    const response = length > 0 ? await this.ranged(key, 0, length) : undefined
    if (!response) {
      const head = await this.head('peek', key)
      return head && { ...head, header: new Uint8Array() }
    }

    if (response.status === 404) {
      discard(response.body)
      return null
    }

    await this.expectSuccess('peek', key, response)

    // A 206 carries the whole object's size after the slash of its Content-Range; a 200 means the range was
    // ignored, and its Content-Length is the whole object's.
    const size = byteCount(
      response.status === 206
        ? response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1]
        : response.headers.get('content-length')
    )
    if (size === undefined) {
      discard(response.body)
      throw new Error(`S3Storage.peek could not tell the size of "${key}" from the response.`)
    }

    return {
      size,
      contentType: response.headers.get('content-type') ?? undefined,
      header: await readSlice(response, 0, length)
    }
  }

  async readRange(key: string, offset: number, length: number): Promise<Uint8Array | null> {
    const response = length > 0 ? await this.ranged(key, offset, length) : undefined
    if (!response) {
      const head = await this.head('readRange', key)
      return head ? new Uint8Array() : null
    }

    if (response.status === 404) {
      discard(response.body)
      return null
    }

    await this.expectSuccess('readRange', key, response)
    return readSlice(response, response.status === 206 ? 0 : offset, length)
  }

  // MARK: - Requests

  /**
   * A ranged GET of `[offset, offset + length)`, or `undefined` when the endpoint answers 416: an empty object,
   * or a range starting past the end, which only a `HEAD` can tell from an absent one.
   */
  private async ranged(key: string, offset: number, length: number): Promise<Response | undefined> {
    const response = await this.send(key, {
      method: 'GET',
      headers: { Range: `bytes=${offset}-${offset + length - 1}` }
    })
    if (response.status !== 416) return response

    discard(response.body)
    return undefined
  }

  /**
   * The object's size and stored type, or `null` when it does not exist.
   *
   * @param method - The public method asking, which a failure names.
   * @param key - The caller's key, which a failure names.
   * @param objectKey - The object to read, when it isn't `key` itself (a claim marker, say).
   */
  private async head(method: string, key: string, objectKey = key): Promise<ObjectHead | null> {
    const response = await this.send(objectKey, { method: 'HEAD' })
    if (response.status === 404) return null

    await this.expectSuccess(method, key, response)

    const size = byteCount(response.headers.get('content-length'))
    if (size === undefined)
      throw new Error(`S3Storage.${method} could not tell the size of "${key}" from the response.`)

    return { size, contentType: response.headers.get('content-type') ?? undefined }
  }

  private async send(key: string, request: S3Request): Promise<Response> {
    // Each segment goes out in the canonical form SigV4 signs, so a server reading a `+` in a key as a space, or
    // signing the path exactly as received, still agrees with the signature.
    const url = new URL(this.endpoint)
    url.pathname = ['', this.options.bucket, ...`${this.options.prefix ?? ''}${key}`.split('/')]
      .map(encodeRFC3986)
      .join('/')

    const headers = await signHeaders({
      method: request.method,
      url,
      headers: request.headers,
      accessKeyId: this.options.accessKeyId,
      secretAccessKey: this.options.secretAccessKey,
      region: this.options.region,
      service: 's3'
    })

    // A stream body must be sent half-duplex, which the DOM typings don't yet declare.
    const streaming = request.body instanceof ReadableStream ? { duplex: 'half' } : {}
    return fetch(url, { method: request.method, headers, body: request.body, ...streaming } as RequestInit)
  }

  /** Throws an {@link S3StorageError} unless the response is a success, whose body is left for the caller. */
  private async expectSuccess(method: string, key: string, response: Response): Promise<void> {
    if (response.ok) return

    const body = response.body ? await response.text() : ''
    const code = body.match(/<Code>([A-Za-z]+)<\/Code>/)?.[1]
    throw new S3StorageError(method, key, response.status, code)
  }

  // MARK: - Metadata

  private metadataHeaders(options: PutOptions): Record<string, string> {
    return {
      'Content-Type': options.contentType,

      // Stored on the object so a directly-served bucket still downloads rather than renders; the toolkit's
      // download route rebuilds this header from the filename anyway.
      'Content-Disposition': attachmentDisposition(options.filename),

      // S3 metadata headers must be ASCII, so the filename travels percent-encoded, as a presigned upload stores it.
      'x-amz-meta-filename-uri': encodeURIComponent(options.filename)
    }
  }
}
