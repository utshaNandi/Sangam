/**
 * Shared frontend upload size and transport threshold constants (Batch 10.7B.2 / FD-002).
 *
 * Mirrors `server/config/uploadLimits.js` with zero Node.js or server-only imports.
 * The backend remains strictly authoritative for all enforced limits.
 */

export const MAX_UPLOAD_SIZE_MIB = 50;
export const MAX_UPLOAD_SIZE_BYTES = MAX_UPLOAD_SIZE_MIB * 1024 * 1024; // 52,428,800 bytes
export const DEFAULT_UPLOAD_CHUNK_BYTES = 3 * 1024 * 1024; // 3,145,728 bytes (12 * 256 KiB)
export const LEGACY_MULTIPART_THRESHOLD_BYTES = Math.floor(3.5 * 1024 * 1024); // 3,670,016 bytes (3.5 MiB)

export function shouldUseChunkedUpload(fileSize, thresholdBytes = LEGACY_MULTIPART_THRESHOLD_BYTES) {
  const size = Number(fileSize);
  return Number.isFinite(size) && size > Number(thresholdBytes);
}
