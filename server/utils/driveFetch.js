/**
 * Centralized Google Drive HTTP fetch utility (Batch 10.3 / FD-017).
 *
 * Zero external dependencies. Supports:
 * - Operation-specific explicit timeouts (headers + optional body consumption)
 * - Caller-supplied AbortSignal propagation
 * - Optional overall operation deadlineAt (epoch ms)
 * - Bounded exponential backoff + jitter retries ONLY for idempotent reads
 * - Valid Retry-After header handling (capped to remaining deadline)
 * - Provider 403 rateLimitExceeded / userRateLimitExceeded detection
 * - Guaranteed timer cleanup in finally blocks (zero leaked timers)
 * - Zero credential, token, or Authorization header leakage in thrown errors
 */

export const TIMEOUT_CATEGORIES = Object.freeze({
  OAUTH: 10_000,
  PROFILE: 10_000,
  METADATA: 10_000,
  PERMISSION: 10_000,
  LIST: 15_000,
  FOLDER_MUTATION: 15_000,
  FILE_MUTATION: 15_000,
  UPLOAD: 30_000,
  DOWNLOAD: 30_000
});

const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

export function parseRetryAfterMs(headerValue, maxWaitMs = 5000) {
  if (headerValue === undefined || headerValue === null) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;

  // Numeric seconds form
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const ms = Math.round(Number(raw) * 1000);
    if (!Number.isFinite(ms) || ms < 0) return null;
    return Math.min(ms, Math.max(0, maxWaitMs));
  }

  // HTTP-date form
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return null;
  const delta = parsed - Date.now();
  if (delta <= 0) return 0;
  return Math.min(delta, Math.max(0, maxWaitMs));
}

export function isRateLimit403Body(bodyText = '') {
  const txt = String(bodyText || '');
  return txt.includes('rateLimitExceeded') || txt.includes('userRateLimitExceeded');
}

function createTypedError(statusCode, code, message, { isTemporary = false } = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (isTemporary) err.isTemporary = true;
  return err;
}

function sleepWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createTypedError(499, 'REQUEST_CANCELLED', 'Request was cancelled.'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createTypedError(499, 'REQUEST_CANCELLED', 'Request was cancelled.'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Executes an HTTP request with strict timeout, optional bounded idempotent retries,
 * Retry-After support, caller AbortSignal propagation, and guaranteed timer cleanup.
 */
export async function driveFetch(url, options = {}, policy = {}) {
  const timeoutMs = Math.max(10, Number(policy.timeoutMs) || TIMEOUT_CATEGORIES.METADATA);
  const maxRetries = Math.max(0, Number(policy.retries) || 0);
  const baseBackoffMs = Math.max(10, Number(policy.baseBackoffMs) || 150);
  const maxRetryWaitMs = Math.max(50, Number(policy.maxRetryWaitMs) || 2000);
  const deadlineAt = typeof policy.deadlineAt === 'number' ? policy.deadlineAt : null;
  const callerSignal = options.signal || policy.signal || null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (callerSignal?.aborted) {
      throw createTypedError(499, 'REQUEST_CANCELLED', 'Google Drive request was cancelled.');
    }

    const remainingDeadline = deadlineAt !== null ? deadlineAt - Date.now() : timeoutMs;
    if (deadlineAt !== null && remainingDeadline <= 0) {
      throw createTypedError(504, 'DRIVE_TIMEOUT', 'Google Drive operation deadline exceeded.', { isTemporary: true });
    }

    const effectiveTimeout = Math.max(10, Math.min(timeoutMs, remainingDeadline));
    const controller = new AbortController();
    let timedOut = false;

    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeout);

    let res;
    try {
      res = await fetch(url, { ...options, signal: controller.signal });
    } catch (netErr) {
      const isCallerCancel = Boolean(callerSignal?.aborted) && !timedOut;
      const isTimeoutErr = timedOut || netErr?.name === 'TimeoutError' || (netErr?.name === 'AbortError' && !isCallerCancel);

      if (isCallerCancel) {
        throw createTypedError(499, 'REQUEST_CANCELLED', 'Google Drive request was cancelled.');
      }

      if (attempt < maxRetries) {
        const expDelay = baseBackoffMs * (2 ** attempt) + Math.floor(Math.random() * 50);
        const waitMs = deadlineAt !== null
          ? Math.min(expDelay, Math.max(0, deadlineAt - Date.now() - 20))
          : Math.min(expDelay, maxRetryWaitMs);
        if (waitMs > 0) {
          await sleepWithSignal(waitMs, callerSignal);
          continue;
        }
      }

      if (isTimeoutErr) {
        throw createTypedError(504, 'DRIVE_TIMEOUT', 'Google Drive request timed out. Please try again.', { isTemporary: true });
      }
      throw createTypedError(503, 'DRIVE_TEMPORARY_ERROR', 'Google Drive network request failed. Please try again.', { isTemporary: true });
    } finally {
      clearTimeout(timer);
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }

    // Never retry permanently non-retryable responses or when retry budget is exhausted
    if (attempt < maxRetries && res) {
      const status = Number(res.status) || 0;
      let shouldRetry = TRANSIENT_STATUSES.has(status);
      if (!shouldRetry && status === 403 && typeof res.clone === 'function') {
        try {
          const cloneTxt = await res.clone().text();
          shouldRetry = isRateLimit403Body(cloneTxt);
        } catch {
          shouldRetry = false;
        }
      }

      if (shouldRetry) {
        const retryHeader = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
        const headerWait = parseRetryAfterMs(retryHeader, maxRetryWaitMs);
        const expDelay = baseBackoffMs * (2 ** attempt) + Math.floor(Math.random() * 50);
        const desiredWait = headerWait !== null ? headerWait : expDelay;
        const cappedWait = deadlineAt !== null
          ? Math.min(desiredWait, Math.max(0, deadlineAt - Date.now() - 20))
          : Math.min(desiredWait, maxRetryWaitMs);

        if (deadlineAt === null || deadlineAt - Date.now() > 30) {
          await sleepWithSignal(cappedWait, callerSignal);
          continue;
        }
      }
    }

    return res;
  }

  throw createTypedError(503, 'DRIVE_TEMPORARY_ERROR', 'Google Drive request failed after retries.', { isTemporary: true });
}

/**
 * Safely consumes a Response body (json / text / arrayBuffer) under a strict timeout
 * so stalled headers-received responses never hang serverless workers indefinitely.
 */
export async function readResponseWithTimeout(res, mode = 'json', timeoutMs = TIMEOUT_CATEGORIES.METADATA) {
  const effectiveTimeout = Math.max(10, Number(timeoutMs) || TIMEOUT_CATEGORIES.METADATA);
  let timer;
  try {
    const bodyPromise = mode === 'arrayBuffer'
      ? res.arrayBuffer()
      : (mode === 'text' ? res.text() : res.json());
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { Promise.resolve(res.body?.cancel?.()).catch(() => {}); } catch { /* ignore */ }
        reject(createTypedError(504, 'DRIVE_TIMEOUT', 'Google Drive response body read timed out.', { isTemporary: true }));
      }, effectiveTimeout);
    });
    return await Promise.race([bodyPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

export default {
  TIMEOUT_CATEGORIES,
  parseRetryAfterMs,
  isRateLimit403Body,
  driveFetch,
  readResponseWithTimeout
};
