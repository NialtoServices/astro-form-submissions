import { signHeaders } from '#uploads/sigv4.js'
import { beforeAll, describe } from 'vitest'
import { describeS3StorageContract } from './s3-contract.js'

// The contract against a real S3 server, which tests/README.md explains how to start. Without one configured the
// suite is skipped, so `pnpm test` never needs Docker.
const ENDPOINT = process.env.S3_TEST_ENDPOINT

// A named bucket is used as it is, since a credential scoped to one bucket's objects can't create one; otherwise the
// suite creates its own.
const EXISTING_BUCKET = process.env.S3_TEST_BUCKET
const BUCKET = EXISTING_BUCKET ?? 'astro-form-submissions-test'

describe.skipIf(!ENDPOINT)('S3Storage against a real S3 server', () => {
  const options = (prefix: string) => ({
    endpoint: ENDPOINT ?? '',
    region: process.env.S3_TEST_REGION ?? 'us-east-1',
    bucket: BUCKET,
    accessKeyId: process.env.S3_TEST_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.S3_TEST_SECRET_ACCESS_KEY ?? '',
    prefix
  })

  beforeAll(async () => {
    if (EXISTING_BUCKET) return

    const { endpoint, region, accessKeyId, secretAccessKey } = options('')
    const url = new URL(`/${BUCKET}`, endpoint)
    const headers = await signHeaders({ method: 'PUT', url, accessKeyId, secretAccessKey, region, service: 's3' })
    const response = await fetch(url, { method: 'PUT', headers })

    // A bucket left by an earlier run answers 409, which is as good as a fresh one.
    if (!response.ok && response.status !== 409) {
      throw new Error(`Creating the test bucket failed: HTTP ${response.status}: ${await response.text()}`)
    }
  })

  describeS3StorageContract('the S3Storage contract', () => ({ options }))
})
