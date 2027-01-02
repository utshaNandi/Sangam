/**
 * Centralized Academic Upload Size & Chunking Configuration (Batch 10.7B.1 / FD-002).
 *
 * Single authoritative source of truth for file upload and resumable chunk sizing
 * across backend routes, services, and mock adapters.
 */

export const MAX_UPLOAD_SIZE_MIB = 50;
export const MAX_UPLOAD_SIZE_BYTES = MAX_UPLOAD_SIZE_MIB * 1024 * 1024; // 52,428,800 bytes
export const DRIVE_RESUMABLE_CHUNK_GRANULARITY_BYTES = 256 * 1024; // 262,144 bytes (Google Drive requirement)
export const DEFAULT_UPLOAD_CHUNK_BYTES = 3 * 1024 * 1024; // 3,145,728 bytes (12 * 256 KiB; safely < 4.5 MB Vercel cap)
export const LEGACY_MULTIPART_SAFE_THRESHOLD_BYTES = Math.floor(3.5 * 1024 * 1024); // 3,670,016 bytes (guidance for Batch 10.7B.2)

export const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24h (well inside Google's 7-day resumable URI expiry)
export const UPLOAD_SESSION_LOCK_TTL_MS = 30 * 1000; // 30s per-chunk operation lease
export const MAX_ACTIVE_SESSIONS_PER_USER = 10;

export const UPLOAD_PURPOSES = Object.freeze({
  ASSIGNMENT: 'assignment',
  SUBMISSION: 'submission',
  STUDY_MATERIAL: 'study_material',
  DRIVE_DRAFT: 'drive_draft',
  DRIVE_GENERAL: 'drive_general',
  ANNOUNCEMENT: 'announcement'
});

/**
 * Authoritative per-workflow upload byte limits for controlled chunked resumable uploads.
 * Stricter workflow-specific exceptions are preserved explicitly:
 * - ANNOUNCEMENT_INLINE_BASE64: 500 KB decoded (Firestore 1 MiB document constraint)
 * - SIMILARITY_PDF: 15 MiB per PDF (AI base64 inline prompt limitation; separate workflow)
 */
export const WORKFLOW_UPLOAD_LIMITS = Object.freeze({
  [UPLOAD_PURPOSES.ASSIGNMENT]: MAX_UPLOAD_SIZE_BYTES,
  [UPLOAD_PURPOSES.SUBMISSION]: MAX_UPLOAD_SIZE_BYTES,
  [UPLOAD_PURPOSES.STUDY_MATERIAL]: MAX_UPLOAD_SIZE_BYTES,
  [UPLOAD_PURPOSES.DRIVE_DRAFT]: MAX_UPLOAD_SIZE_BYTES,
  [UPLOAD_PURPOSES.DRIVE_GENERAL]: MAX_UPLOAD_SIZE_BYTES,
  [UPLOAD_PURPOSES.ANNOUNCEMENT]: MAX_UPLOAD_SIZE_BYTES,
  ANNOUNCEMENT_INLINE_BASE64_BYTES: 500 * 1024,
  SIMILARITY_PDF_BYTES: 15 * 1024 * 1024
});

/**
 * Preserved legacy single-request multipart Multer caps so existing routes and
 * contracts remain completely unchanged until Batch 10.7B.2 frontend integration.
 * Files larger than 3.5 MiB should use `/api/drive/uploads/*` (50 MiB resumable).
 */
export const LEGACY_MULTIPART_LIMITS = Object.freeze({
  [UPLOAD_PURPOSES.ASSIGNMENT]: 15 * 1024 * 1024,
  [UPLOAD_PURPOSES.SUBMISSION]: 15 * 1024 * 1024,
  [UPLOAD_PURPOSES.STUDY_MATERIAL]: 25 * 1024 * 1024,
  [UPLOAD_PURPOSES.ANNOUNCEMENT]: 15 * 1024 * 1024
});

/**
 * Resolves a configured byte limit from an optional environment variable.
 * Falls back safely if unset/malformed, and never allows values exceeding
 * `hardCapBytes` unless explicitly widened in code.
 */
export function resolveUploadLimitBytes(envVarName, fallbackBytes = MAX_UPLOAD_SIZE_BYTES, hardCapBytes = MAX_UPLOAD_SIZE_BYTES) {
  const raw = envVarName ? process.env[envVarName] : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallbackBytes;
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallbackBytes;
  }
  return Math.min(parsed, hardCapBytes);
}

export function isValidResumableChunkSize(byteLength, { isFinalChunk = false, maxChunkBytes = DEFAULT_UPLOAD_CHUNK_BYTES } = {}) {
  const len = Number(byteLength);
  if (!Number.isInteger(len) || len <= 0) return false;
  if (len > maxChunkBytes) return false;
  if (!isFinalChunk && (len % DRIVE_RESUMABLE_CHUNK_GRANULARITY_BYTES !== 0)) {
    return false;
  }
  return true;
}

export default {
  MAX_UPLOAD_SIZE_MIB,
  MAX_UPLOAD_SIZE_BYTES,
  DRIVE_RESUMABLE_CHUNK_GRANULARITY_BYTES,
  DEFAULT_UPLOAD_CHUNK_BYTES,
  LEGACY_MULTIPART_SAFE_THRESHOLD_BYTES,
  UPLOAD_SESSION_TTL_MS,
  UPLOAD_SESSION_LOCK_TTL_MS,
  MAX_ACTIVE_SESSIONS_PER_USER,
  UPLOAD_PURPOSES,
  WORKFLOW_UPLOAD_LIMITS,
  LEGACY_MULTIPART_LIMITS,
  resolveUploadLimitBytes,
  isValidResumableChunkSize
};
