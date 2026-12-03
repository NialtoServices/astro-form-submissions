import { attachmentDisposition } from '#content-disposition.js'
import { ObjectExistsError } from '#storage/object-exists-error.js'
import { S3StorageError } from '#storage/s3-storage-error.js'
import { S3Storage, type S3StorageOptions } from '#storage/s3.js'
import { presignURL } from '#uploads/sigv4.js'
import { describe, expect, it } from 'vitest'

/** Where a run of the contract sends its requests. */
export interface S3ContractBackend {
  /** Options reaching the backend's bucket, with the given key prefix. */
  options(prefix: string): S3StorageOptions
}

const encoder = new TextEncoder()
const pdf = (text: string) => new File([encoder.encode(text)], 'quote.pdf', { type: 'application/pdf' })

async function bytesOf(body: ReadableStream | undefined) {
  return new Uint8Array(await new Response(body).arrayBuffer())
}

/**
 * The behaviour `S3Storage` promises, observed only through its own methods and the S3 API, so the same tests run
 * against the in-memory endpoint and against a real S3 server. The second run is what keeps the first honest: the
 * in-memory endpoint encodes beliefs about S3 that only a real implementation can confirm. Each test works under a
 * prefix of its own, so runs against a shared bucket never collide.
 */
export function describeS3StorageContract(name: string, backend: () => S3ContractBackend) {
  describe(name, () => {
    const prefixed = (prefix = '') => `contract/${crypto.randomUUID()}/${prefix}`
    const storage = (overrides: Partial<S3StorageOptions> = {}) =>
      new S3Storage({ ...backend().options(prefixed()), ...overrides })

    it('reads a stored file back with its type and filename, and null for an absent key', async () => {
      const files = storage()
      await files.put('abc', pdf('%PDF-1.7 quote'), {
        contentType: 'application/pdf',
        filename: 'Kitchen – before.pdf'
      })

      const object = await files.get('abc')

      expect(await bytesOf(object?.body)).toEqual(encoder.encode('%PDF-1.7 quote'))
      expect(object?.contentType).toBe('application/pdf')
      expect(object?.filename).toBe('Kitchen – before.pdf')
      expect(await files.get('missing')).toBeNull()
    })

    it('deletes an object, and deleting an absent key succeeds', async () => {
      const files = storage()
      await files.put('abc', pdf('%PDF'), { contentType: 'application/pdf', filename: 'quote.pdf' })

      await files.delete('abc')
      await files.delete('missing')

      expect(await files.get('abc')).toBeNull()
    })

    it('claims a key once, with an empty marker beside the object', async () => {
      const files = storage()

      expect(await files.claim('key-5')).toBe(true)
      expect(await files.claim('key-5')).toBe(false)
      expect(await files.claim('key-6')).toBe(true)
      expect(await bytesOf((await files.get('key-5.claimed'))?.body)).toEqual(new Uint8Array())
    })

    it('grants exactly one of two simultaneous claims', async () => {
      const files = storage()

      const claims = await Promise.all([files.claim('key-8'), files.claim('key-8')])

      expect(claims.sort()).toEqual([false, true])
    })

    it('peeks the leading bytes, total size and stored type', async () => {
      const files = storage()
      await files.put('key-3', pdf('%PDF-1.7 and the rest'), { contentType: 'application/pdf', filename: 'a.pdf' })

      expect(await files.peek('key-3', 8)).toEqual({
        size: 21,
        contentType: 'application/pdf',
        header: encoder.encode('%PDF-1.7')
      })
      expect(await files.peek('missing', 8)).toBeNull()
    })

    it('peeks an empty object as size 0 with an empty header', async () => {
      const files = storage()
      await files.put('empty', new File([], 'empty.pdf'), { contentType: 'application/pdf', filename: 'empty.pdf' })

      expect(await files.peek('empty', 8)).toEqual({
        size: 0,
        contentType: 'application/pdf',
        header: new Uint8Array()
      })
    })

    it('reads a range, fewer bytes when the object ends first, and nothing past the end', async () => {
      const files = storage()
      await files.put('k', new File(['0123456789'], 'digits.txt'), {
        contentType: 'text/plain',
        filename: 'digits.txt'
      })

      expect(await files.readRange('k', 2, 3)).toEqual(encoder.encode('234'))
      expect(await files.readRange('k', 8, 5)).toEqual(encoder.encode('89'))
      expect(await files.readRange('k', 10, 4)).toEqual(new Uint8Array())
      expect(await files.readRange('missing', 0, 4)).toBeNull()
    })

    it("round-trips a prefix with spaces, plus signs, accents and RFC 3986's reserved !'()*", async () => {
      const files = new S3Storage(backend().options(prefixed("2026 Q4+ é (Ada's)!*/")))

      await files.put('abc', pdf('%PDF-1.7 quote'), { contentType: 'application/pdf', filename: 'quote.pdf' })

      expect((await files.peek('abc', 4))?.header).toEqual(encoder.encode('%PDF'))
      expect(await files.claim('abc')).toBe(true)
      expect((await files.get('abc'))?.filename).toBe('quote.pdf')
      await files.delete('abc')
      expect(await files.get('abc')).toBeNull()
    })

    it('reads back an object stored through a presigned PUT', async () => {
      const options = backend().options(prefixed())
      const files = new S3Storage(options)
      const bytes = encoder.encode('%PDF-1.7 presigned')
      const filename = 'Kitchen – before.pdf'
      const headers = {
        'Content-Disposition': attachmentDisposition(filename),
        'Content-Type': 'application/pdf',
        'If-None-Match': '*',
        'x-amz-meta-filename-uri': encodeURIComponent(filename)
      }
      const objectURL = new URL(options.endpoint)
      objectURL.pathname = `/${options.bucket}/${options.prefix}presigned`
      const url = await presignURL({
        method: 'PUT',
        url: objectURL,
        headers: { ...headers, 'Content-Length': String(bytes.length) },
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        region: options.region,
        service: 's3',
        expiresInSeconds: 60
      })

      const upload = await fetch(url, {
        method: 'PUT',
        headers: { ...headers, 'Content-Length': String(bytes.length) },
        body: bytes
      })

      expect(upload.status).toBe(200)
      expect(await files.peek('presigned', 4)).toEqual({
        size: bytes.length,
        contentType: 'application/pdf',
        header: encoder.encode('%PDF')
      })
      expect((await files.get('presigned'))?.filename).toBe(filename)
    })

    it('streams a known-length body with the same download metadata as a file', async () => {
      const files = storage()
      const bytes = encoder.encode('streamed bytes')

      await files.putStream('key-2', new Response(bytes).body!, {
        contentType: 'video/mp4',
        filename: 'clip.mp4',
        size: bytes.length
      })

      const object = await files.get('key-2')
      expect(await bytesOf(object?.body)).toEqual(bytes)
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
      expect(await bytesOf((await files.get('key-4'))?.body)).toEqual(original)
    })

    it('refuses to stream to a claimed key, even once its object has been deleted', async () => {
      const files = storage()
      const bytes = encoder.encode('%PDF-1.7 quote')
      const options = { contentType: 'application/pdf', filename: 'quote.pdf', size: bytes.length }
      await files.putStream('key-7', new Response(bytes).body!, options)
      await files.claim('key-7')
      await files.delete('key-7')

      await expect(files.putStream('key-7', new Response(bytes).body!, options)).rejects.toBeInstanceOf(
        ObjectExistsError
      )
      expect(await files.get('key-7')).toBeNull()
    })

    it('refuses a stream shorter than its declared size', async () => {
      const files = storage()
      const bytes = encoder.encode('%PDF-1.7 quote')

      await expect(
        files.putStream('key-10', new Response(bytes).body!, {
          contentType: 'application/pdf',
          filename: 'quote.pdf',
          size: bytes.length + 1
        })
      ).rejects.toThrow()
      expect(await files.get('key-10')).toBeNull()
    })

    it('refuses a stream longer than its declared size', async () => {
      const files = storage()
      const bytes = encoder.encode('%PDF-1.7 quote')

      await expect(
        files.putStream('key-11', new Response(bytes).body!, {
          contentType: 'application/pdf',
          filename: 'quote.pdf',
          size: bytes.length - 1
        })
      ).rejects.toThrow()
      expect(await files.get('key-11')).toBeNull()
    })

    it('refuses with an error naming the method and S3 code, never the credential', async () => {
      const options = backend().options(prefixed())

      const failure = await new S3Storage({ ...options, secretAccessKey: 'a-rotated-secret' })
        .get('abc')
        .catch((error: unknown) => error)

      expect(failure).toBeInstanceOf(S3StorageError)
      expect(failure).toMatchObject({ method: 'get', key: 'abc', status: 403, code: 'SignatureDoesNotMatch' })
      const message = (failure as Error).message
      expect(message).toMatch(/S3Storage\.get failed for "abc": HTTP 403 \(SignatureDoesNotMatch\)/)
      expect(message).not.toContain(options.accessKeyId)
      expect(message).not.toContain(options.secretAccessKey)
      expect(message).not.toContain('a-rotated-secret')
    })
  })
}
