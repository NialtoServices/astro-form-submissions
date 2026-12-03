// How objects are laid out in a bucket, shared by every adapter that reads or writes one, so a site can switch
// adapter with uploads in flight and one lifecycle rule still covers everything.

/** The suffix of the empty object that records a claim on the object beside it (see {@link FileStorage.claim}). */
export const CLAIM_MARKER_SUFFIX = '.claimed'

/**
 * The filename a presigned upload stored, percent-encoded because S3 metadata headers must be ASCII.
 * Malformed encoding yields `undefined`, so the download falls back to a generic name.
 */
export function decodedFilename(encoded: string | undefined): string | undefined {
  if (encoded === undefined) return undefined

  try {
    return decodeURIComponent(encoded)
  } catch {
    return undefined
  }
}
