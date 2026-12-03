import { ObjectExistsError } from '#storage/object-exists-error.js'
import { S3Storage } from '#storage/s3.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import cvDocxURL from '../fixtures/files/cv.docx?inline'
import { MemoryBucket } from '../support/memory-bucket.js'
import { MemoryS3Endpoint } from '../support/memory-s3-endpoint.js'

const CREDENTIAL = { accessKeyId: 'S3ACCESSKEY', secretAccessKey: 's3-secret-access-key' }
const encoder = new TextEncoder()

/** The bytes of a fixture inlined by the bundler as a `data:` URL. */
function inlinedBytes(dataURL: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(dataURL.slice(dataURL.indexOf(',') + 1)), (character) => character.charCodeAt(0))
}

let bucket: MemoryBucket

function storage() {
  return new S3Storage({
    endpoint: 'https://s3.example',
    region: 'auto',
    bucket: 'files-example',
    prefix: 'uploads/',
    ...CREDENTIAL
  })
}

describe('S3Storage on the Workers runtime', () => {
  beforeEach(() => {
    bucket = new MemoryBucket()
    const endpoint = new MemoryS3Endpoint(bucket, { bucketName: 'files-example', region: 'auto', ...CREDENTIAL })
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => endpoint.handle(new Request(input, init)))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stores, peeks, claims, reads and deletes an object', async () => {
    const files = storage()

    await files.put('abc', new File(['%PDF-1.7 quote'], 'quote.pdf'), {
      contentType: 'application/pdf',
      filename: 'Kitchen – before.pdf'
    })

    expect(await files.peek('abc', 8)).toEqual({
      size: 14,
      contentType: 'application/pdf',
      header: encoder.encode('%PDF-1.7')
    })
    expect(await files.claim('abc')).toBe(true)
    expect(await files.claim('abc')).toBe(false)
    const object = await files.get('abc')
    expect(await new Response(object?.body).text()).toBe('%PDF-1.7 quote')
    expect(object?.filename).toBe('Kitchen – before.pdf')
    await files.delete('abc')
    expect(await files.get('abc')).toBeNull()
  })

  it('streams a known-length body through FixedLengthStream, refusing one of the wrong length', async () => {
    const files = storage()
    const bytes = encoder.encode('streamed bytes')
    const options = { contentType: 'video/mp4', filename: 'clip.mp4', size: bytes.length }

    await files.putStream('key-1', new Response(bytes).body!, options)
    const short = files.putStream('key-2', new Response(bytes).body!, { ...options, size: bytes.length + 1 })
    const long = files.putStream('key-3', new Response(bytes).body!, { ...options, size: bytes.length - 1 })
    const again = files.putStream('key-1', new Response(bytes).body!, options)

    expect(bucket.objects.get('uploads/key-1')?.bytes).toEqual(bytes)
    await expect(short).rejects.toThrow()
    await expect(long).rejects.toThrow()
    await expect(again).rejects.toBeInstanceOf(ObjectExistsError)
    expect(bucket.fileKeys()).toEqual(['uploads/key-1'])
  })

  it("reads the ranges a Word document's check needs", async () => {
    const files = storage()
    const cv = inlinedBytes(cvDocxURL)
    await files.put('cv', new File([cv], 'cv.docx'), { contentType: 'application/octet-stream', filename: 'cv.docx' })

    expect(await files.readRange('cv', cv.length - 22, 22)).toEqual(cv.slice(-22))
  })
})
