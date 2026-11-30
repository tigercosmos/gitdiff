/**
 * Result of classifying a blob from `git show`.
 * - `text`: UTF-8 decodable, no NULs in the sniff window.
 * - `binary`: contains NUL bytes in the first ~8KB.
 * - `nonUtf8`: no NULs but UTF-8 strict decode failed (likely UTF-16/latin-1).
 */
export type BlobKind = 'text' | 'binary' | 'nonUtf8';

const SNIFF_BYTES = 8 * 1024;

/** True when the first ~8KB hold a NUL byte: git's test for a binary file. */
export function hasNulInSniff(buf: Buffer): boolean {
  return buf.subarray(0, SNIFF_BYTES).includes(0);
}

export function classifyBlob(buf: Buffer): BlobKind {
  if (hasNulInSniff(buf)) return 'binary';
  // No NULs — try strict UTF-8.
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    decoder.decode(buf);
    return 'text';
  } catch {
    return 'nonUtf8';
  }
}
