/**
 * An S3 API request {@link S3Storage} made that the endpoint answered with a status the method doesn't expect. It
 * carries the storage `method`, the logical `key`, the HTTP `status` and, when the endpoint explains the failure,
 * S3's error `code` (`AccessDenied`, `SignatureDoesNotMatch`, `NoSuchBucket`), so an operator can tell a bad
 * credential from a missing bucket. The response body is never quoted: S3 echoes the access key id and the string
 * it signed in some of them.
 */
export class S3StorageError extends Error {
  // MARK: - Object Lifecycle

  constructor(
    readonly method: string,
    readonly key: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(`S3Storage.${method} failed for "${key}": HTTP ${status}${code === undefined ? '' : ` (${code})`}.`)
    this.name = 'S3StorageError'
  }
}
