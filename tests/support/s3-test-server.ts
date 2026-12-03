import type { S3StorageOptions } from '#storage/s3.js'
import { signHeaders } from '#uploads/sigv4.js'

/** The `S3_TEST_*` variables naming a real S3 server, which tests/README.md explains how to start. */
export interface S3TestServerSettings {
  S3_TEST_ENDPOINT?: string
  S3_TEST_ACCESS_KEY_ID?: string
  S3_TEST_SECRET_ACCESS_KEY?: string
  S3_TEST_REGION?: string
  S3_TEST_BUCKET?: string
}

/** A real S3 server for the `S3Storage` contract. */
export interface S3TestServer {
  /** Options reaching the server's test bucket, with the given key prefix. */
  options(prefix: string): S3StorageOptions

  /** Creates the test bucket, unless the settings name an existing one. */
  prepareBucket(): Promise<void>
}

/**
 * The server the settings name, or `undefined` without an endpoint, so a suite can skip rather than fail where no
 * server runs.
 */
export function s3TestServer(settings: S3TestServerSettings): S3TestServer | undefined {
  const endpoint = settings.S3_TEST_ENDPOINT
  if (!endpoint) return undefined

  // A named bucket is used as it is, since a credential scoped to one bucket's objects can't create one; otherwise
  // the suite creates its own.
  const existingBucket = settings.S3_TEST_BUCKET
  const bucket = existingBucket ?? 'astro-form-submissions-test'
  const credential = {
    region: settings.S3_TEST_REGION ?? 'us-east-1',
    accessKeyId: settings.S3_TEST_ACCESS_KEY_ID ?? '',
    secretAccessKey: settings.S3_TEST_SECRET_ACCESS_KEY ?? ''
  }

  return {
    options: (prefix) => ({ endpoint, bucket, prefix, ...credential }),
    async prepareBucket() {
      if (existingBucket) return

      const url = new URL(`/${bucket}`, endpoint)
      const headers = await signHeaders({ method: 'PUT', url, service: 's3', ...credential })
      const response = await fetch(url, { method: 'PUT', headers })

      // A bucket left by an earlier run answers 409, which is as good as a fresh one.
      if (!response.ok && response.status !== 409) {
        throw new Error(`Creating the test bucket failed: HTTP ${response.status}: ${await response.text()}`)
      }
    }
  }
}
