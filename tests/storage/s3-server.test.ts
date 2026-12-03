import { beforeAll, describe } from 'vitest'
import { s3TestServer } from '../support/s3-test-server.js'
import { describeS3StorageContract } from './s3-contract.js'

// The contract against a real S3 server, which tests/README.md explains how to start. Without one configured the
// suite is skipped, so `pnpm test` never needs Docker.
const server = s3TestServer(process.env)

describe.skipIf(!server)('S3Storage against a real S3 server', () => {
  if (!server) return

  beforeAll(() => server.prepareBucket())
  describeS3StorageContract('the S3Storage contract', () => server)
})
