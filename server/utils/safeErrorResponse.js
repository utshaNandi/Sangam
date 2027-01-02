/**
 * Centralized sanitized HTTP error response helper (SEC-003).
 * Preserves typed 4xx messages and error codes while masking internal
 * 5xx error details in production/staging environments.
 */
export function isProdLikeErrorMaskingEnabled() {
  const nodeEnv = String(process.env.NODE_ENV || '').toLowerCase();
  const sangamEnv = String(process.env.SANGAM_ENVIRONMENT || '').toLowerCase();
  return nodeEnv === 'production' || sangamEnv === 'production';
}

export function getSafeErrorMessage(err, fallbackMessage = 'An unexpected server error occurred.', explicitStatusCode = null) {
  const statusCode = Number(explicitStatusCode ?? err?.statusCode) || 500;
  if (statusCode >= 500 && isProdLikeErrorMaskingEnabled()) {
    return fallbackMessage;
  }
  const msg = String(err?.message || '').trim();
  if (!msg) return fallbackMessage;
  // Never echo bearer tokens or raw PDF payloads
  if (/Bearer\s+[A-Za-z0-9._-]+|%PDF-/i.test(msg)) {
    return fallbackMessage;
  }
  return msg;
}

export function sendSafeError(res, err, fallbackCode = 'INTERNAL_ERROR', fallbackMessage = 'An unexpected server error occurred.') {
  const statusCode = Number(err?.statusCode) || 500;
  return res.status(statusCode).json({
    success: false,
    code: err?.code || fallbackCode,
    error: getSafeErrorMessage(err, fallbackMessage)
  });
}

export default {
  isProdLikeErrorMaskingEnabled,
  getSafeErrorMessage,
  sendSafeError
};
