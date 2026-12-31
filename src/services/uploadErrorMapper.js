/**
 * Centralized, confidential error classification and honest byte formatting
 * for Sangam Google Drive upload workflows (Batch 10.7B.3).
 *
 * SECURITY:
 * - Never exposes raw tokens, Google OAuth credentials, session URIs, stack traces,
 *   or internal IDs to the UI.
 * - Never maps unrelated upload/network/validation/auth failures to a Google Drive
 *   reconnection prompt.
 */

export const MAX_MIB_LABEL = '50 MiB';

export function formatMiB(bytes, { decimals = 1 } = {}) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KiB`;
  const mib = n / (1024 * 1024);
  if (Number.isInteger(mib) || Math.abs(mib - Math.round(mib)) < 0.005) {
    return `${Math.round(mib)} MiB`;
  }
  return `${mib.toFixed(decimals)} MiB`;
}

export function sanitizeUserMessage(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  // Strip any accidental leakage of URLs, tokens, session URIs, or secrets
  if (/SECRET_|googleapis\.com|ya29\.|1\/\/|Bearer\s+|mock-demo-token|upload_id=|mock-resumable/i.test(raw)) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 260) return fallback;
  return trimmed;
}

const GOOGLE_AUTH_CODES = new Set([
  'GOOGLE_AUTH_REVOKED',
  'INVALID_GRANT',
  'DRIVE_NOT_CONNECTED',
  'GOOGLE_DRIVE_DISCONNECTED',
  'TEACHER_DRIVE_DISCONNECTED',
  'DRIVE_AUTH_FAILED'
]);

const SANGAM_AUTH_CODES = new Set([
  'UNAUTHORIZED',
  'AUTH_REQUIRED',
  'UNAUTHENTICATED',
  'ACCOUNT_CHANGED',
  'ID_TOKEN_EXPIRED'
]);

const PRIVACY_FOLDER_CODES = new Set([
  'PRIVACY_VERIFICATION_FAILED',
  'FOLDER_EXPOSED',
  'FOLDER_UNVERIFIED',
  'PRIVATE_FOLDER_EXPOSED',
  'PRIVATE_FOLDER_UNVERIFIED',
  'PRIVATE_SUBMISSION_EXPOSED',
  'SUBMISSION_PRIVACY_FAILED'
]);

const PERMISSION_CODES = new Set([
  'FORBIDDEN',
  'FORBIDDEN_ROLE',
  'FORBIDDEN_SCOPE',
  'FORBIDDEN_SUBJECT',
  'FORBIDDEN_SESSION',
  'FORBIDDEN_NOT_TEACHER',
  'FORBIDDEN_ALLOCATION_NOT_FOUND',
  'NOT_ELIGIBLE',
  'CROSS_INSTITUTION_ACCESS',
  'UNAUTHORIZED_DESTINATION',
  'DEADLINE_PASSED',
  'PAST_DUE',
  'USER_NOT_FOUND',
  'MISSING_INSTITUTION'
]);

/**
 * Classifies any thrown upload error into a safe, accurate, user-facing descriptor.
 */
export function classifyUploadError(err) {
  const code = String(err?.code || '').trim().toUpperCase();
  const status = Number(err?.statusCode || err?.status || 0);
  const rawMsg = String(err?.message || '');
  const lower = rawMsg.toLowerCase();

  // 1. Uncertain cancellation / completion status (NEVER lie and claim cancelled!)
  if (code === 'UPLOAD_STATUS_UNCERTAIN') {
    return {
      category: 'status_uncertain',
      title: 'Checking upload status',
      message: 'Could not confirm whether this upload finished or was cancelled. Refresh or check the file list before retrying.',
      isRetryable: false,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 2. User-initiated confirmed cancellation
  if (code === 'UPLOAD_CANCELLED' || code === 'SESSION_CANCELLED' || status === 499 || (err?.name === 'AbortError' && !lower.includes('timeout'))) {
    return {
      category: 'cancelled',
      title: 'Upload cancelled',
      message: 'Upload was cancelled. No incomplete file was published, and existing records were preserved.',
      isRetryable: false,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: true
    };
  }

  // 2. File size exceeded (50 MiB)
  if (code === 'LIMIT_FILE_SIZE' || code === 'FILE_TOO_LARGE' || code === 'CHUNK_TOO_LARGE' || status === 413) {
    return {
      category: 'file_too_large',
      title: 'File exceeds 50 MiB limit',
      message: 'The selected file exceeds the maximum allowed limit of 50 MiB (52,428,800 bytes).',
      isRetryable: false,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 3. Empty file
  if (code === 'EMPTY_FILE') {
    return {
      category: 'empty_file',
      title: 'Empty file',
      message: 'The selected file is empty (0 bytes). Please choose a valid document.',
      isRetryable: false,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 4. Invalid PDF signature / truncated PDF
  if (code === 'INVALID_PDF_SIGNATURE' || code === 'INVALID_FILE_CONTENT') {
    return {
      category: 'invalid_pdf',
      title: 'Invalid PDF file',
      message: sanitizeUserMessage(rawMsg, 'The selected file is not a valid or complete PDF document.'),
      isRetryable: false,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 5. Unsupported format
  if (code === 'INVALID_FILE_TYPE' || code === 'INVALID_FILE_EXTENSION' || code === 'INVALID_MIME_TYPE' || status === 415) {
    return {
      category: 'unsupported_file_type',
      title: 'Unsupported file format',
      message: sanitizeUserMessage(rawMsg, 'This file format is not supported for this workflow.'),
      isRetryable: false,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 6. Drive storage quota exhausted
  if (
    code === 'STORAGE_QUOTA_EXCEEDED' ||
    code === 'QUOTA_EXCEEDED' ||
    status === 507 ||
    lower.includes('storage quota') ||
    lower.includes('quota exceeded') ||
    lower.includes('insufficient storage')
  ) {
    return {
      category: 'storage_quota_exceeded',
      title: 'Google Drive storage full',
      message: 'Your connected Google Drive storage is full. Free up space in Google Drive before retrying.',
      isRetryable: false,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 7. Google Drive authorization/connection ONLY (strictly matched by code or 424)
  if (GOOGLE_AUTH_CODES.has(code) || status === 424) {
    const isTeacherDisconnect = code === 'TEACHER_DRIVE_DISCONNECTED';
    return {
      category: 'google_auth_revoked',
      title: isTeacherDisconnect ? 'Faculty Google Drive disconnected' : 'Google Drive connection needed',
      message: isTeacherDisconnect
        ? 'Faculty Google Drive is currently disconnected. Your answer could not be uploaded; please contact your faculty.'
        : sanitizeUserMessage(rawMsg, 'Google Drive authorization has expired or is disconnected. Reconnect your Google account in Settings.'),
      isRetryable: false,
      requiresGoogleReconnect: !isTeacherDisconnect,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 8. Sangam login session expired (distinct from Google Drive!)
  if (SANGAM_AUTH_CODES.has(code) || status === 401) {
    return {
      category: 'sangam_auth_expired',
      title: 'Sangam session expired',
      message: code === 'ACCOUNT_CHANGED'
        ? 'Your signed-in account changed during upload, so the transfer was safely aborted.'
        : 'Your Sangam login session expired. Please sign in again and retry the upload.',
      isRetryable: false,
      requiresGoogleReconnect: false,
      requiresSangamLogin: true,
      isCancelled: false
    };
  }

  // 9. Private submission folder privacy verification failed (fail-closed)
  if (
    PRIVACY_FOLDER_CODES.has(code) ||
    lower.includes('privacy verification') ||
    lower.includes('folder exposure') ||
    lower.includes('publicly shared')
  ) {
    return {
      category: 'private_folder_verification',
      title: 'Privacy verification failed',
      message: 'The private submission folder could not be verified as private. Your previous submission was preserved. Please try again later or notify your faculty.',
      isRetryable: true,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 10. Upload session expired / superseded / not found
  if (
    code === 'UPLOAD_SESSION_EXPIRED' ||
    code === 'UPLOAD_SESSION_NOT_FOUND' ||
    code === 'SESSION_CANCELLED' ||
    code === 'INTEGRATION_SUPERSEDED' ||
    status === 410
  ) {
    return {
      category: 'session_expired',
      title: 'Upload session expired',
      message: code === 'INTEGRATION_SUPERSEDED'
        ? 'The connected Google Drive account changed during upload. Please start a fresh upload.'
        : 'This upload session expired before finishing. Please retry to start a new upload.',
      isRetryable: true,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 11. Permission denied / deadline passed / scope mismatch
  if (PERMISSION_CODES.has(code) || status === 403) {
    if (code === 'DEADLINE_PASSED' || code === 'PAST_DUE') {
      return {
        category: 'permission_denied',
        title: 'Deadline passed',
        message: 'The submission deadline has passed. New uploads are no longer accepted.',
        isRetryable: false,
        requiresGoogleReconnect: false,
        requiresSangamLogin: false,
        isCancelled: false
      };
    }
    return {
      category: 'permission_denied',
      title: 'Permission denied',
      message: sanitizeUserMessage(rawMsg, 'You do not have permission to upload to this course or assignment.'),
      isRetryable: false,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 12. Timeout
  if (code === 'DRIVE_TIMEOUT' || code === 'GOOGLE_DRIVE_TIMEOUT' || code === 'TIMEOUT' || status === 504 || lower.includes('timed out')) {
    return {
      category: 'timeout',
      title: 'Upload timed out',
      message: 'The upload request timed out. You can retry safely without creating duplicate files.',
      isRetryable: true,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 13. Network interruption
  if (
    code === 'SERVER_UNAVAILABLE' ||
    code === 'NETWORK_ERROR' ||
    (err?.name === 'TypeError' && (lower.includes('fetch') || lower.includes('network'))) ||
    lower.includes('network error') ||
    lower.includes('failed to fetch') ||
    lower.includes('unable to connect') ||
    lower.includes('unable to reach')
  ) {
    return {
      category: 'network_interruption',
      title: 'Network interruption',
      message: 'Unable to reach the Sangam server. Check your connection and retry safely.',
      isRetryable: true,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // 14. Temporary server / rate-limit failure
  if (
    code === 'DRIVE_TEMPORARY_ERROR' ||
    code === 'FINALIZATION_FAILED' ||
    code === 'UPLOAD_INTERRUPTED' ||
    code === 'TOO_MANY_ACTIVE_UPLOADS' ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503
  ) {
    return {
      category: 'temporary_server_failure',
      title: code === 'FINALIZATION_FAILED' ? 'Saving record failed' : 'Temporary server failure',
      message: code === 'FINALIZATION_FAILED'
        ? 'Your file reached storage, but saving the academic record failed. Click Retry to finish safely without re-uploading.'
        : status === 429
        ? 'Too many active upload requests right now. Please wait a moment and retry.'
        : 'A temporary server error interrupted the upload. Please retry safely.',
      isRetryable: true,
      requiresGoogleReconnect: false,
      requiresSangamLogin: false,
      isCancelled: false
    };
  }

  // Fallback — never falsely blame Google OAuth
  return {
    category: 'unknown',
    title: 'Upload failed',
    message: sanitizeUserMessage(rawMsg, 'The upload could not be completed. Please try again.'),
    isRetryable: true,
    requiresGoogleReconnect: false,
    requiresSangamLogin: false,
    isCancelled: false
  };
}

export default {
  formatMiB,
  sanitizeUserMessage,
  classifyUploadError
};
