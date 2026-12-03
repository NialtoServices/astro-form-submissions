import type { Enricher, EnrichmentContext, EnrichmentResult } from '#enrichers/enricher.js'
import {
  checkedLink,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_TOTAL_BYTES,
  FileUploads,
  type FileLink
} from '#enrichers/file-uploads.js'
import { formError, type FormError } from '#errors.js'
import { ByteRangeReadError } from '#files/byte-range-read-error.js'
import { readerForStorage } from '#files/byte-range-reader.js'
import { FileRefusals } from '#files/file-refusals.js'
import { hasAnyExtension, hasExtension } from '#files/filename.js'
import type { FilePayload } from '#files/signing.js'
import { ALL_TYPES, extensionsFor, HEADER_BYTES, sniffWithReader, type FileMatcher } from '#files/sniff.js'
import { assertFileLimitOptions } from '#numeric-options.js'
import { OperationalError } from '#operational-error.js'
import type { FormSubmission, VerdictDetails } from '#pipeline.js'
import type { FileStorage, PeekedObject } from '#storage/storage.js'
import { assertValidSigningSecret } from '#tokens.js'
import { verifyUploadClaims } from '#uploads/upload-claims.js'
import type { PendingUpload } from '#uploads/upload-target.js'

/** The content-type an upload carries when its declared type wasn't one the form accepts. */
const OPAQUE_CONTENT_TYPE = 'application/octet-stream'

/** Options for constructing an {@link UploadedFiles} enricher. */
export interface UploadedFilesOptions<E extends FormSubmission = FormSubmission, K extends string = 'files'> {
  /** The storage the uploads landed in (e.g. an {@link R2Storage}). Must implement `peek` and `claim`. */
  storage: FileStorage

  /** The HMAC secret the {@link createUploadRoute} signed receipts with. */
  secret: string

  /** Form field carrying the receipts, one value per file. Default `upload`. */
  field?: string

  /**
   * The name of the file input the receipts came from, which every file refusal is reported against so the
   * script can mark it. Default `file`.
   */
  input?: string

  /** Whether the submission must carry a file. A submission with no receipts is refused with `fileRequired`. Default `false`. */
  required?: boolean

  /** The key the resolved `FileLink[]` is exposed under on `context.resources`. Default `files`. */
  attachTo?: K

  /** Maximum number of files per submission. Default {@link DEFAULT_MAX_FILES}. */
  maxFiles?: number

  /** Maximum size of a single file, in bytes. Default {@link DEFAULT_MAX_FILE_BYTES}. */
  maxFileBytes?: number

  /** Maximum combined size of all files, in bytes. Default {@link DEFAULT_MAX_TOTAL_BYTES}. */
  maxTotalBytes?: number

  /**
   * Permitted content-type matchers, checked against the stored bytes. Default {@link ALL_TYPES}. A matcher that
   * reads beyond the header (`inspect`) needs the storage to implement `readRange`, and never matches without it.
   */
  accept?: readonly FileMatcher[]

  /**
   * Turns a stored object into an absolute http(s) download URL (e.g. {@link signedLink}). Any other result
   * fails the submission with `file-link.invalid-url`, since the built-in emails would leave it out.
   */
  link: (stored: FilePayload, context: EnrichmentContext<E>) => Promise<string>
}

/**
 * The enricher for files uploaded straight to storage before the submission (see
 * {@link createUploadRoute}). The submission carries a signed receipt per file instead of its bytes; this
 * verifies each receipt, confirms the stored object exists at the admitted size, sniffs its leading bytes (and,
 * for a matcher that asks, further ranges of it) against `accept`, and exposes signed download links under
 * `context.resources[attachTo]` — with the same rollback as {@link FileUploads}: the objects are kept once a
 * resource-exposing delivery succeeds or may have landed, and deleted otherwise.
 *
 * Each receipt works once: the first submission to present it claims its object through the storage's
 * `claim`, and only claimed objects are ever deleted. A refused submission deletes the objects it claimed, so
 * a retry uploads afresh, while a receipt another submission already claimed is refused without touching an
 * object that submission may have delivered. Refusals: `uploadMissing` (an invalid, expired or already-used
 * receipt, a missing object, one whose size differs from its receipt, or one the storage failed to read while
 * checking its type), `tooManyFiles` / `fileTooLarge` / `filesTooLarge` (the limits, re-checked here), `fileType`
 * (the bytes match nothing accepted, or contradict the type the object was stored with), and `fileRequired`
 * (a required field with no receipts). The refusals about the files name the `input` and carry its limits as copy
 * placeholders.
 */
export class UploadedFiles<
  E extends FormSubmission = FormSubmission,
  const K extends string = 'files'
> implements Enricher<E, Record<K, FileLink[]>> {
  /** Errors this enricher rejects with, beside {@link FileUploads.errors}. Override the copy per-site via `errors[key]`. */
  static readonly errors = {
    uploadMissing: formError('uploadMissing', 400, "One of your files didn't finish uploading. Please try again.")
  }

  private readonly peek: (key: string, length: number) => Promise<PeekedObject | null>
  private readonly claim: (key: string) => Promise<boolean>

  // MARK: - Object Lifecycle

  /**
   * Creates an enricher for directly uploaded files.
   *
   * @param options - Storage, receipt secret, field, limits, accepted types, and the link resolver / attach key.
   */
  constructor(private readonly options: UploadedFilesOptions<E, K>) {
    assertValidSigningSecret(options.secret)
    assertFileLimitOptions('UploadedFiles', options)

    if (typeof options.storage.peek !== 'function') {
      throw new Error('UploadedFiles needs a storage that implements `peek` (R2Storage and S3Storage do).')
    }

    if (typeof options.storage.claim !== 'function') {
      throw new Error('UploadedFiles needs a storage that implements `claim` (R2Storage and S3Storage do).')
    }

    this.peek = options.storage.peek.bind(options.storage)
    this.claim = options.storage.claim.bind(options.storage)
  }

  // MARK: - Enricher API

  async enrich(submission: E, context: EnrichmentContext<E>): Promise<EnrichmentResult<Record<K, FileLink[]>>> {
    const field = this.options.field ?? 'upload'
    const attachTo = this.options.attachTo ?? 'files'
    const refusals = this.refusals()

    const receipts = [
      ...new Set(
        context.data.getAll(field).filter((entry): entry is string => typeof entry === 'string' && entry !== '')
      )
    ]
    if (receipts.length === 0) {
      return this.options.required ? { reject: refusals.fileRequired(), code: 'uploaded-files.required' } : {}
    }

    // Each receipt costs an HMAC verification, so a sender could otherwise make one request verify as many as
    // the body holds. Nothing is claimed yet, so this refusal has nothing to delete.
    const maxFiles = this.options.maxFiles ?? DEFAULT_MAX_FILES
    if (receipts.length > maxFiles) {
      return {
        reject: refusals.tooManyFiles(),
        code: 'uploaded-files.too-many',
        details: { count: receipts.length, limit: maxFiles }
      }
    }

    const verified = await Promise.all(
      receipts.map((receipt) => verifyUploadClaims('receipt', receipt, this.options.secret))
    )

    // Duplicate receipts name one object; it is linked once.
    const uploads = new Map<string, PendingUpload>()
    for (const upload of verified) {
      if (upload && !uploads.has(upload.objectKey)) uploads.set(upload.objectKey, upload)
    }

    // A receipt stays valid for its whole lifetime, so an object belongs only to the submission that claims
    // it first; deleting one claimed elsewhere could break a link an earlier submission already delivered.
    const keys = [...uploads.keys()]
    const claims = await Promise.allSettled(keys.map(async (key) => this.claim(key)))
    const claimedKeys = keys.filter((_key, index) => {
      const claim = claims[index]
      return claim?.status === 'fulfilled' && claim.value
    })
    const refuse = async (error: FormError, code: string, details?: VerdictDetails) => {
      await this.delete(claimedKeys, context)
      return { reject: error, code, details }
    }

    const failedClaim = claims.find((claim) => claim.status === 'rejected')
    if (failedClaim) {
      context.report?.(failedClaim.reason)
      return refuse(FileUploads.errors.uploadFailed, 'uploaded-files.verify-failed')
    }

    const usedReceipts = keys.length - claimedKeys.length
    if (usedReceipts > 0) {
      return refuse(UploadedFiles.errors.uploadMissing, 'uploaded-files.receipt-used', { count: usedReceipts })
    }

    const invalidReceipts = verified.filter((upload) => upload === null).length
    if (invalidReceipts > 0) {
      return refuse(UploadedFiles.errors.uploadMissing, 'uploaded-files.receipt-invalid', { count: invalidReceipts })
    }

    const limitRefusal = this.limitRefusal([...uploads.values()], refusals)
    if (limitRefusal) return refuse(limitRefusal.error, limitRefusal.code, limitRefusal.details)

    try {
      const links: FileLink[] = []
      for (const upload of uploads.values()) {
        const object = await this.peek(upload.objectKey, HEADER_BYTES)
        if (!object) return refuse(UploadedFiles.errors.uploadMissing, 'uploaded-files.object-missing')
        if (object.size !== upload.size) {
          return refuse(UploadedFiles.errors.uploadMissing, 'uploaded-files.size-mismatch', {
            declared: upload.size,
            stored: object.size
          })
        }

        const accept = this.options.accept ?? ALL_TYPES
        let contentType: string | null
        try {
          contentType = await sniffWithReader(
            object.header,
            readerForStorage(this.options.storage, upload.objectKey, object.size),
            accept
          )
        } catch (error) {
          if (!(error instanceof ByteRangeReadError)) throw error

          context.report?.(
            new OperationalError(
              'uploaded-files.read-failed',
              `Failed to read uploaded object ${upload.objectKey} while checking its type.`,
              { details: { key: upload.objectKey }, cause: error.cause }
            )
          )
          return refuse(UploadedFiles.errors.uploadMissing, 'uploaded-files.read-failed')
        }

        const storedType = object.contentType ?? OPAQUE_CONTENT_TYPE
        if (!contentType || (storedType !== OPAQUE_CONTENT_TYPE && storedType !== contentType)) {
          return refuse(refusals.fileType(), 'uploaded-files.type-not-accepted')
        }

        // An opaque upload was named before its bytes were known and its stored name can't change now, so
        // one whose extension contradicts its bytes would be saved by a recipient as something it isn't.
        const extensions = extensionsFor(contentType, accept)
        if (
          storedType === OPAQUE_CONTENT_TYPE &&
          extensions &&
          hasAnyExtension(upload.filename) &&
          !hasExtension(upload.filename, extensions)
        ) {
          return refuse(refusals.fileType(), 'uploaded-files.extension-mismatch')
        }

        const url = checkedLink(
          await this.options.link({ objectKey: upload.objectKey, filename: upload.filename, contentType }, context)
        )
        links.push({ name: upload.filename, url, size: upload.size, key: upload.objectKey })
      }

      // A computed-key object widens to `{ [x: string]: FileLink[] }`, so the assertion is the one
      // spot TS can't express the `Record<K, …>` literal; the key is config-owned, never user input.
      const provide = { [attachTo]: links } as Record<K, FileLink[]>
      return { provide, rollback: () => this.delete(claimedKeys, context) }
    } catch (error) {
      // Clean up and fail closed. No rollback is returned: the objects are already gone, so the route
      // must not delete them a second time.
      context.report?.(error)
      return refuse(FileUploads.errors.uploadFailed, 'uploaded-files.verify-failed')
    }
  }

  // MARK: - Validation

  private refusals(): FileRefusals {
    return new FileRefusals({
      field: this.options.input ?? 'file',
      maxFiles: this.options.maxFiles ?? DEFAULT_MAX_FILES,
      maxFileBytes: this.options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      maxTotalBytes: this.options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
      accept: this.options.accept ?? ALL_TYPES
    })
  }

  private limitRefusal(
    uploads: PendingUpload[],
    refusals: FileRefusals
  ): { error: FormError; code: string; details: VerdictDetails } | undefined {
    const maxFiles = this.options.maxFiles ?? DEFAULT_MAX_FILES
    const maxFileBytes = this.options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    const maxTotalBytes = this.options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES

    if (uploads.length > maxFiles) {
      return {
        error: refusals.tooManyFiles(),
        code: 'uploaded-files.too-many',
        details: { count: uploads.length, limit: maxFiles }
      }
    }

    let totalBytes = 0
    for (const upload of uploads) {
      if (upload.size > maxFileBytes) {
        return {
          error: refusals.fileTooLarge(),
          code: 'uploaded-files.too-large',
          details: { size: upload.size, limit: maxFileBytes }
        }
      }

      totalBytes += upload.size
      if (totalBytes > maxTotalBytes) {
        return {
          error: refusals.filesTooLarge(),
          code: 'uploaded-files.total-too-large',
          details: { total: totalBytes, limit: maxTotalBytes }
        }
      }
    }

    return undefined
  }

  // MARK: - Storage

  private async delete(keys: string[], context: EnrichmentContext<E>): Promise<void> {
    const results = await Promise.allSettled(keys.map((key) => this.options.storage.delete(key)))
    const failed = keys.filter((_key, index) => results[index]?.status === 'rejected')
    if (failed.length > 0) {
      // Report the keys we couldn't delete so an operator can reconcile them — the objects may
      // hold personal files, and a silent failure would leave no trail.
      context.report?.(
        new OperationalError(
          'storage.delete-failed',
          `Failed to delete ${failed.length} uploaded object(s): ${failed.join(', ')}.`,
          { details: { keys: failed } }
        )
      )
    }
  }
}
