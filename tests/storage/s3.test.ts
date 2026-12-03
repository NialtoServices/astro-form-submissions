import { attachmentDisposition } from '#content-disposition.js'
import { R2Storage } from '#storage/r2.js'
import { S3Storage, type S3StorageOptions } from '#storage/s3.js'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MemoryBucket } from '../support/memory-bucket.js'
import { MemoryS3Endpoint } from '../support/memory-s3-endpoint.js'
import { describeS3StorageContract } from './s3-contract.js'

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

describeS3StorageContract('S3Storage against the in-memory endpoint', () => ({
  options: (prefix) => ({ endpoint: ENDPOINT, region: 'us-east-1', bucket: 'files-example', prefix, ...CREDENTIAL })
}))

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

  it('sends each key segment encoded exactly as SigV4 signs it', async () => {
    const paths: string[] = []
    server.use(
      http.get(`${ENDPOINT}/*`, ({ request }) => {
        paths.push(new URL(request.url).pathname)
        return new HttpResponse(null, { status: 404 })
      })
    )

    await storage({ prefix: "Q4+ (Ada's)!*/" }).get('a b')

    expect(paths).toEqual(['/files-example/Q4%2B%20%28Ada%27s%29%21%2A/a%20b'])
  })

  it('reads the filename R2Storage stores', async () => {
    await new R2Storage({ bucket, prefix: 'uploads/' }).put('abc', pdf('%PDF'), {
      contentType: 'application/pdf',
      filename: 'quote.pdf'
    })

    expect((await storage().get('abc'))?.filename).toBe('quote.pdf')
  })

  it('reads the non-ASCII filename R2Storage stores, which comes back RFC 2047-encoded', async () => {
    await new R2Storage({ bucket, prefix: 'uploads/' }).put('abc', pdf('%PDF'), {
      contentType: 'application/pdf',
      filename: 'Kitchen – before.pdf'
    })

    expect((await storage().get('abc'))?.filename).toBe('Kitchen – before.pdf')
  })

  it('falls back to no filename when the encoded one is malformed', async () => {
    bucket.objects.set('uploads/abc', {
      bytes: new Uint8Array([1]),
      httpMetadata: { contentType: 'image/jpeg' },
      customMetadata: { 'filename-uri': '%E2%80' }
    })

    expect((await storage().get('abc'))?.filename).toBeUndefined()
  })

  it.each([
    ['a whole-value B-encoded word', '=?UTF-8?B?S2l0Y2hlbiDigJMgYmVmb3JlLnBkZg==?=', 'Kitchen – before.pdf'],
    ['adjacent words split mid-character', '=?utf-8?Q?Caf=C3?= =?utf-8?Q?=A9_menu.pdf?=', 'Café menu.pdf'],
    ['a word in another charset', '=?iso-8859-1?Q?Caf=E9.pdf?=', undefined],
    ['a word whose bytes are not UTF-8', 'Report =?utf-8?Q?=FF?=.pdf', undefined]
  ])('decodes a filename sent as %s, or gives none rather than a garbled one', async (_case, value, expected) => {
    bucket.objects.set('uploads/abc', {
      bytes: new Uint8Array([1]),
      httpMetadata: { contentType: 'application/pdf' },
      customMetadata: { filename: value }
    })

    expect((await storage().get('abc'))?.filename).toBe(expected)
  })

  it('treats a conflicting conditional write as a lost claim', async () => {
    server.use(
      http.put(`${ENDPOINT}/files-example/uploads/key-9.claimed`, () => new HttpResponse(null, { status: 409 }))
    )

    expect(await storage().claim('key-9')).toBe(false)
  })

  it('returns the right bytes from a store that ignores Range', async () => {
    bucket.seedPresignedUpload('uploads/k', encoder.encode('0123456789'), 'text/plain', 'digits.txt')
    endpoint.ignoresRanges = true
    const files = storage()

    expect(await files.peek('k', 4)).toEqual({ size: 10, contentType: 'text/plain', header: encoder.encode('0123') })
    expect(await files.readRange('k', 2, 3)).toEqual(encoder.encode('234'))
  })

  it('refuses to guess the size of an object a store reports without a length', async () => {
    bucket.seedPresignedUpload('uploads/k', encoder.encode('0123456789'), 'text/plain', 'digits.txt')
    bucket.seedPresignedUpload('uploads/empty', new Uint8Array(), 'text/plain', 'empty.txt')
    endpoint.ignoresRanges = true
    endpoint.omitsContentLength = true
    const files = storage()

    await expect(files.peek('k', 4)).rejects.toThrow('could not tell the size of "k"')
    await expect(files.peek('empty', 0)).rejects.toThrow('could not tell the size of "empty"')
  })

  it('reads a successful response without a body as an empty object', async () => {
    server.use(http.get(`${ENDPOINT}/*`, () => new HttpResponse(null, { status: 200 })))

    const object = await storage().get('abc')

    expect(await new Response(object?.body).arrayBuffer()).toEqual(new ArrayBuffer(0))
  }, 1000)

  it('throws on a server error rather than reporting the object absent', async () => {
    server.use(http.get(`${ENDPOINT}/*`, () => new HttpResponse(null, { status: 500 })))

    await expect(storage().peek('abc', 8)).rejects.toThrow(/HTTP 500/)
  })

  it("names the caller's key when checking a stream's claim fails", async () => {
    server.use(http.head(`${ENDPOINT}/*`, () => new HttpResponse(null, { status: 500 })))

    const failure = storage().putStream('abc', new Response('bytes').body!, {
      contentType: 'text/plain',
      filename: 'a.txt',
      size: 5
    })

    await expect(failure).rejects.toMatchObject({ method: 'putStream', key: 'abc', status: 500 })
  })

  it.each(['region', 'bucket', 'accessKeyId', 'secretAccessKey'] as const)(
    'refuses construction without a %s',
    (name) => {
      expect(() => storage({ [name]: '' })).toThrow(`S3Storage needs a non-empty \`${name}\`.`)
    }
  )

  it.each(['https://s3.example/files-example', 'https://s3.example/?x-id=PutObject', 'https://s3.example/#objects'])(
    'refuses construction with the endpoint %s, which carries more than an origin',
    (value) => {
      expect(() => storage({ endpoint: value })).toThrow(
        'S3Storage needs an `endpoint` without a path, query or fragment'
      )
    }
  )

  it('accepts an endpoint with a trailing slash', () => {
    expect(() => storage({ endpoint: `${ENDPOINT}/` })).not.toThrow()
  })

  it.each(['ftp://s3.example', 'not a URL'])('refuses construction with the endpoint %s', (value) => {
    expect(() => storage({ endpoint: value })).toThrow('S3Storage needs an http(s) `endpoint`.')
  })
})
