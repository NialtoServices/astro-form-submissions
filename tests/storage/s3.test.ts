import { attachmentDisposition } from '#content-disposition.js'
import { ObjectExistsError } from '#storage/object-exists-error.js'
import { R2Storage } from '#storage/r2.js'
import { S3StorageError } from '#storage/s3-storage-error.js'
import { S3Storage, type S3StorageOptions } from '#storage/s3.js'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MemoryBucket } from '../support/memory-bucket.js'
import { MemoryS3Endpoint } from '../support/memory-s3-endpoint.js'

const ENDPOINT = 'https://s3.example'
const CREDENTIAL = { accessKeyId: 'S3ACCESSKEY', secretAccessKey: 's3-secret-access-key' }

let bucket: MemoryBucket
let endpoint: MemoryS3Endpoint

const server = setupServer(http.all(`${ENDPOINT}/*`, ({ request }) => endpoint.handle(request)))

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => {
  bucket = new MemoryBucket()
  endpoint = new MemoryS3Endpoint(bucket, { bucketName: 'files-example', region: 'us-east-1', ...CREDENTIAL })
})
afterEach(() => server.resetHandlers())

function storage(overrides: Partial<S3StorageOptions> = {}) {
  return new S3Storage({
    endpoint: ENDPOINT,
    region: 'us-east-1',
    bucket: 'files-example',
    prefix: 'uploads/',
    ...CREDENTIAL,
    ...overrides
  })
}

const encoder = new TextEncoder()
const pdf = (text: string) => new File([encoder.encode(text)], 'quote.pdf', { type: 'application/pdf' })

async function bytesOf(body: ReadableStream | undefined) {
  return new Uint8Array(await new Response(body).arrayBuffer())
}

describe('S3Storage', () => {
  it('stores a file under the prefixed key with an attachment disposition and its filename', async () => {
    await storage().put('abc', pdf('%PDF-1.7 quote'), {
      contentType: 'application/pdf',
      filename: 'Kitchen – before.pdf'
    })

    const stored = bucket.objects.get('uploads/abc')
    expect(stored?.bytes).toEqual(encoder.encode('%PDF-1.7 quote'))
    expect(stored?.httpMetadata).toEqual({
      contentType: 'application/pdf',
      contentDisposition: attachmentDisposition('Kitchen – before.pdf')
    })
    expect(stored?.customMetadata['filename-uri']).toBe(encodeURIComponent('Kitchen – before.pdf'))
  })

  it('reads a stored object back with its type and filename, and null for an absent key', async () => {
    const files = storage()
    await files.put('abc', pdf('%PDF-1.7 quote'), { contentType: 'application/pdf', filename: 'Kitchen – before.pdf' })

    const object = await files.get('abc')

    expect(await bytesOf(object?.body)).toEqual(encoder.encode('%PDF-1.7 quote'))
    expect(object?.contentType).toBe('application/pdf')
    expect(object?.filename).toBe('Kitchen – before.pdf')
    expect(await files.get('missing')).toBeNull()
  })

  it('reads the filename R2Storage stores', async () => {
    await new R2Storage({ bucket, prefix: 'uploads/' }).put('abc', pdf('%PDF'), {
      contentType: 'application/pdf',
      filename: 'quote.pdf'
    })

    expect((await storage().get('abc'))?.filename).toBe('quote.pdf')
  })

  it('downloads an object R2Storage stored under a non-ASCII name with no filename rather than a garbled one', async () => {
    await new R2Storage({ bucket, prefix: 'uploads/' }).put('abc', pdf('%PDF'), {
      contentType: 'application/pdf',
      filename: 'Kitchen – before.pdf'
    })

    expect((await storage().get('abc'))?.filename).toBeUndefined()
  })

  it('falls back to no filename when the encoded one is malformed', async () => {
    bucket.objects.set('uploads/abc', {
      bytes: new Uint8Array([1]),
      httpMetadata: { contentType: 'image/jpeg' },
      customMetadata: { 'filename-uri': '%E2%80' }
    })

    expect((await storage().get('abc'))?.filename).toBeUndefined()
  })

  it('deletes by the prefixed key, and deleting an absent key succeeds', async () => {
    const files = storage()
    await files.put('abc', pdf('%PDF'), { contentType: 'application/pdf', filename: 'quote.pdf' })

    await files.delete('abc')
    await files.delete('missing')

    expect(bucket.objects.has('uploads/abc')).toBe(false)
  })

  it('claims a key once, with an empty marker beside the object under the same prefix', async () => {
    const files = storage()

    expect(await files.claim('key-5')).toBe(true)
    expect(await files.claim('key-5')).toBe(false)
    expect(await files.claim('key-6')).toBe(true)
    expect(bucket.objects.get('uploads/key-5.claimed')?.bytes).toEqual(new Uint8Array())
  })

  it('grants exactly one of two simultaneous claims', async () => {
    const files = storage()

    const claims = await Promise.all([files.claim('key-8'), files.claim('key-8')])

    expect(claims.sort()).toEqual([false, true])
  })

  it('treats a conflicting conditional write as a lost claim', async () => {
    server.use(
      http.put(`${ENDPOINT}/files-example/uploads/key-9.claimed`, () => new HttpResponse(null, { status: 409 }))
    )

    expect(await storage().claim('key-9')).toBe(false)
  })

  it('peeks the leading bytes, total size and stored type', async () => {
    bucket.seedPresignedUpload('uploads/key-3', encoder.encode('%PDF-1.7 and the rest'), 'application/pdf', 'a.pdf')
    const files = storage()

    expect(await files.peek('key-3', 8)).toEqual({
      size: 21,
      contentType: 'application/pdf',
      header: encoder.encode('%PDF-1.7')
    })
    expect(await files.peek('missing', 8)).toBeNull()
  })

  it('peeks an empty object as size 0 with an empty header', async () => {
    bucket.seedPresignedUpload('uploads/empty', new Uint8Array(), 'application/pdf', 'empty.pdf')

    expect(await storage().peek('empty', 8)).toEqual({
      size: 0,
      contentType: 'application/pdf',
      header: new Uint8Array()
    })
  })

  it('reads a range, fewer bytes when the object ends first, and nothing past the end', async () => {
    bucket.seedPresignedUpload('uploads/k', encoder.encode('0123456789'), 'text/plain', 'digits.txt')
    const files = storage()

    expect(await files.readRange('k', 2, 3)).toEqual(encoder.encode('234'))
    expect(await files.readRange('k', 8, 5)).toEqual(encoder.encode('89'))
    expect(await files.readRange('k', 10, 4)).toEqual(new Uint8Array())
    expect(await files.readRange('missing', 0, 4)).toBeNull()
  })

  it('returns the right bytes from a store that ignores Range', async () => {
    bucket.seedPresignedUpload('uploads/k', encoder.encode('0123456789'), 'text/plain', 'digits.txt')
    endpoint.ignoresRanges = true
    const files = storage()

    expect(await files.peek('k', 4)).toEqual({ size: 10, contentType: 'text/plain', header: encoder.encode('0123') })
    expect(await files.readRange('k', 2, 3)).toEqual(encoder.encode('234'))
  })

  it('round-trips a prefix with spaces, plus signs and accents', async () => {
    const files = storage({ prefix: 'uploads/2026 Q4+ é/' })

    await files.put('abc', pdf('%PDF-1.7 quote'), { contentType: 'application/pdf', filename: 'quote.pdf' })

    expect((await files.peek('abc', 4))?.header).toEqual(encoder.encode('%PDF'))
    expect(await files.claim('abc')).toBe(true)
    expect((await files.get('abc'))?.filename).toBe('quote.pdf')
    await files.delete('abc')
    expect(bucket.fileKeys()).toEqual([])
  })

  it('streams a known-length body with the same download metadata as a file', async () => {
    const files = storage()
    const bytes = encoder.encode('streamed bytes')

    await files.putStream('key-2', new Response(bytes).body!, {
      contentType: 'video/mp4',
      filename: 'clip.mp4',
      size: bytes.length
    })

    expect(bucket.objects.get('uploads/key-2')?.bytes).toEqual(bytes)
    const object = await files.get('key-2')
    expect(object?.contentType).toBe('video/mp4')
    expect(object?.filename).toBe('clip.mp4')
  })

  it('refuses to stream over an object already stored under the key, keeping the original bytes', async () => {
    const files = storage()
    const original = encoder.encode('%PDF-1.7 original')
    const swapped = encoder.encode('MZ executable bytes')
    const options = { contentType: 'application/pdf', filename: 'quote.pdf', size: original.length }

    await files.putStream('key-4', new Response(original).body!, options)
    const second = files.putStream('key-4', new Response(swapped).body!, { ...options, size: swapped.length })

    await expect(second).rejects.toBeInstanceOf(ObjectExistsError)
    await expect(second).rejects.toMatchObject({ key: 'key-4' })
    expect(bucket.objects.get('uploads/key-4')?.bytes).toEqual(original)
  })

  it('refuses to stream to a claimed key, even once its object has been deleted', async () => {
    const files = storage()
    const bytes = encoder.encode('%PDF-1.7 quote')
    const options = { contentType: 'application/pdf', filename: 'quote.pdf', size: bytes.length }
    await files.putStream('key-7', new Response(bytes).body!, options)
    await files.claim('key-7')
    await files.delete('key-7')

    await expect(files.putStream('key-7', new Response(bytes).body!, options)).rejects.toBeInstanceOf(ObjectExistsError)
    expect(bucket.fileKeys()).toEqual([])
  })

  it('refuses a stream shorter than its declared size', async () => {
    const bytes = encoder.encode('%PDF-1.7 quote')

    await expect(
      storage().putStream('key-10', new Response(bytes).body!, {
        contentType: 'application/pdf',
        filename: 'quote.pdf',
        size: bytes.length + 1
      })
    ).rejects.toThrow()
    expect(bucket.fileKeys()).toEqual([])
  })

  it('refuses with an error naming the method and S3 code, never the credential', async () => {
    const failure = await storage({ secretAccessKey: 'a-rotated-secret' })
      .get('abc')
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(S3StorageError)
    expect(failure).toMatchObject({ method: 'get', key: 'abc', status: 403, code: 'SignatureDoesNotMatch' })
    const message = (failure as Error).message
    expect(message).toMatch(/S3Storage\.get failed for "abc": HTTP 403 \(SignatureDoesNotMatch\)/)
    expect(message).not.toContain(CREDENTIAL.accessKeyId)
    expect(message).not.toContain(CREDENTIAL.secretAccessKey)
    expect(message).not.toContain('a-rotated-secret')
  })

  it('throws on a server error rather than reporting the object absent', async () => {
    server.use(http.get(`${ENDPOINT}/*`, () => new HttpResponse(null, { status: 500 })))

    await expect(storage().peek('abc', 8)).rejects.toThrow(/HTTP 500/)
  })

  it.each(['region', 'bucket', 'accessKeyId', 'secretAccessKey'] as const)(
    'refuses construction without a %s',
    (name) => {
      expect(() => storage({ [name]: '' })).toThrow(`S3Storage needs a non-empty \`${name}\`.`)
    }
  )

  it.each(['ftp://s3.example', 'not a URL'])('refuses construction with the endpoint %s', (value) => {
    expect(() => storage({ endpoint: value })).toThrow('S3Storage needs an http(s) `endpoint`.')
  })
})
