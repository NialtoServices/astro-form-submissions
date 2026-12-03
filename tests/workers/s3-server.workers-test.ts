import { env } from 'cloudflare:workers'
import { beforeAll, describe } from 'vitest'
import { describeS3StorageContract } from '../storage/s3-contract.js'
import { s3TestServer } from '../support/s3-test-server.js'

// The contract against a real S3 server from inside workerd, whose own fetch sends the requests: the streamed PUT
// through FixedLengthStream, and every signed header, go out over the network as a deployed Worker sends them.
// vitest.workers.config.ts passes the `S3_TEST_*` variables in; without them the suite is skipped.
const server = s3TestServer(env)

describe.skipIf(!server)('S3Storage on the Workers runtime against a real S3 server', () => {
  if (!server) return

  beforeAll(() => server.prepareBucket())
  describeS3StorageContract('the S3Storage contract', () => server)
})
