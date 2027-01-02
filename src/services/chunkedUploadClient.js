/**
 * Non-visual controlled chunked upload transport client (Batch 10.7B.2 / FD-002).
 *
 * Talks exclusively to Sangam's server-managed resumable upload API:
 *   POST /api/drive/uploads/init
 *   PUT  /api/drive/uploads/:sessionId/chunk
 *   GET  /api/drive/uploads/:sessionId?sync=1
 *   POST /api/drive/uploads/:sessionId/complete
 *   POST /api/drive/uploads/:sessionId/cancel
 *
 * SECURITY:
 * - Zero Google Drive OAuth credentials or resumable session URIs ever reach the browser.
 * - Uses browser-native File/Blob slicing (never buffers full 50 MiB file, never Base64-encodes).
 * - Never writes file contents or upload secrets to localStorage/sessionStorage/IndexedDB.
 * - Never reports completion before backend finalization confirms persistence.
 */

import {
  MAX_UPLOAD_SIZE_BYTES,
  DEFAULT_UPLOAD_CHUNK_BYTES
} from './uploadLimits.js';

const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 409, 410, 413, 415, 424]);
const DEFAULT_MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 300;

function makeTypedError(message, code = 'UPLOAD_FAILED', status = 0, extra = {}) {
  const err = new Error(message);
  err.code = code;
  if (status) err.status = status;
  if (status) err.statusCode = status;
  Object.assign(err, extra);
  return err;
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeTypedError('Upload cancelled.', 'UPLOAD_CANCELLED', 499));
      return;
    }
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeTypedError('Upload cancelled.', 'UPLOAD_CANCELLED', 499));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function parseJsonSafe(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export function createChunkedUploadController() {
  const controller = new AbortController();
  let activeSessionId = null;
  return {
    signal: controller.signal,
    setSessionId(id) { activeSessionId = id; },
    getSessionId() { return activeSessionId; },
    cancel() { controller.abort(); }
  };
}

/**
 * Executes a controlled chunked upload through Sangam's backend resumable API.
 */
export async function uploadFileChunked({
  file,
  purpose,
  metadata = {},
  idempotencyKey = '',
  apiBase = '',
  getAuthToken,
  getCurrentUid = null,
  fetchImpl = globalThis.fetch,
  maxBytes = MAX_UPLOAD_SIZE_BYTES,
  chunkSize = DEFAULT_UPLOAD_CHUNK_BYTES,
  maxRetries = DEFAULT_MAX_RETRIES,
  signal = null,
  onProgress = null,
  onStatusChange = null,
  existingSessionId = null,
  onSessionCreated = null
}) {
  if (!file) throw makeTypedError('File is required for upload.', 'MISSING_FILE', 400);
  const totalBytes = Number(file.size || 0);
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    throw makeTypedError('The selected file is empty (0 bytes).', 'EMPTY_FILE', 400);
  }
  if (totalBytes > maxBytes) {
    throw makeTypedError(
      `File size exceeds the maximum allowed limit (${Math.round(maxBytes / (1024 * 1024))} MB).`,
      'LIMIT_FILE_SIZE',
      413
    );
  }
  if (typeof getAuthToken !== 'function') {
    throw makeTypedError('Authentication provider is required.', 'AUTH_REQUIRED', 401);
  }
  if (signal?.aborted) {
    throw makeTypedError('Upload cancelled.', 'UPLOAD_CANCELLED', 499);
  }

  const startUid = typeof getCurrentUid === 'function' ? getCurrentUid() : null;
  let refreshedOnce = false;
  let lastAcquiredToken = null;

  const emitStatus = (phase) => {
    if (typeof onStatusChange === 'function') {
      try { onStatusChange(phase); } catch { /* ignore observer errors */ }
    }
  };

  const ensureSameUser = () => {
    if (startUid && typeof getCurrentUid === 'function') {
      const nowUid = getCurrentUid();
      if (!nowUid || nowUid !== startUid) {
        throw makeTypedError('Account changed or signed out during upload. Transfer aborted safely.', 'ACCOUNT_CHANGED', 401);
      }
    }
  };

  const acquireToken = async (force = false) => {
    ensureSameUser();
    const tok = await getAuthToken(force);
    lastAcquiredToken = tok;
    return tok;
  };

  const requestWithAuthRetry = async (url, initBuilder, { allowRetry401 = true } = {}) => {
    ensureSameUser();
    let token = await acquireToken(false);
    let res = await fetchImpl(url, initBuilder(token));
    if (res.status === 401 && allowRetry401 && !refreshedOnce) {
      refreshedOnce = true;
      token = await acquireToken(true);
      res = await fetchImpl(url, initBuilder(token));
    }
    return res;
  };

  let cancelHandled = false;

  const getTokenForCancel = async (isAccountChange = false) => {
    if (isAccountChange && lastAcquiredToken) return lastAcquiredToken;
    try {
      return await acquireToken(false);
    } catch {
      return lastAcquiredToken;
    }
  };

  const fetchStatusNoAbort = async (sid, isAccountChange = false) => {
    const token = await getTokenForCancel(isAccountChange);
    if (!token) throw makeTypedError('Missing token for cancel reconciliation.', 'AUTH_REQUIRED', 401);
    const res = await fetchImpl(`${apiBase}/api/drive/uploads/${encodeURIComponent(sid)}?sync=1`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = await parseJsonSafe(res);
    return { res, data };
  };

  /**
   * Authoritatively cancels an upload session and inspects the actual backend outcome.
   * NEVER assumes AbortError means cancellation succeeded!
   * Returns:
   *  - { outcome: 'cancelled', session }
   *  - { outcome: 'already_completed', session, completedResource }
   *  - { outcome: 'uncertain', sessionId }
   */
  const requestAuthoritativeCancel = async (sid, { isAccountChange = false } = {}) => {
    cancelHandled = true;
    if (!sid) {
      return { outcome: 'cancelled', session: null };
    }
    emitStatus('cancelling');
    try {
      const token = await getTokenForCancel(isAccountChange);
      if (!token) return { outcome: 'uncertain', sessionId: sid };
      const res = await fetchImpl(`${apiBase}/api/drive/uploads/${encodeURIComponent(sid)}/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await parseJsonSafe(res);

      if (res.ok && data?.session?.status === 'cancelled') {
        return { outcome: 'cancelled', session: data.session };
      }

      if (res.status === 409 && (data?.code === 'ALREADY_COMPLETED' || data?.session?.status === 'completed')) {
        if (data?.session?.completedResource) {
          return {
            outcome: 'already_completed',
            session: data.session,
            completedResource: data.session.completedResource
          };
        }
      }

      if (res.status === 409 && (data?.code === 'FINALIZATION_IN_PROGRESS' || data?.code === 'ALREADY_COMPLETED')) {
        emitStatus('checking_status');
        for (let i = 0; i < 6; i++) {
          await sleep(400, null);
          try {
            const { res: stRes, data: stData } = await fetchStatusNoAbort(sid, isAccountChange);
            if (stRes.ok && stData?.session) {
              if (stData.session.status === 'completed' && stData.session.completedResource) {
                return {
                  outcome: 'already_completed',
                  session: stData.session,
                  completedResource: stData.session.completedResource
                };
              }
              if (stData.session.status === 'cancelled' || stData.session.status === 'expired') {
                return { outcome: 'cancelled', session: stData.session };
              }
            }
          } catch {
            // continue bounded polling
          }
        }
        return { outcome: 'uncertain', sessionId: sid };
      }

      if (res.status === 404) {
        return { outcome: 'cancelled', session: null };
      }

      // Unexpected status — reconcile via GET ?sync=1 before deciding!
      emitStatus('checking_status');
      const { res: chkRes, data: chkData } = await fetchStatusNoAbort(sid, isAccountChange);
      if (chkRes.ok && chkData?.session) {
        if (chkData.session.status === 'completed' && chkData.session.completedResource) {
          return {
            outcome: 'already_completed',
            session: chkData.session,
            completedResource: chkData.session.completedResource
          };
        }
        if (chkData.session.status === 'cancelled' || chkData.session.status === 'expired') {
          return { outcome: 'cancelled', session: chkData.session };
        }
      }
      return { outcome: 'uncertain', sessionId: sid };
    } catch {
      // Cancel request itself failed — reconcile status without lying!
      emitStatus('checking_status');
      try {
        const { res: chkRes, data: chkData } = await fetchStatusNoAbort(sid, isAccountChange);
        if (chkRes.ok && chkData?.session) {
          if (chkData.session.status === 'completed' && chkData.session.completedResource) {
            return {
              outcome: 'already_completed',
              session: chkData.session,
              completedResource: chkData.session.completedResource
            };
          }
          if (chkData.session.status === 'cancelled' || chkData.session.status === 'expired') {
            return { outcome: 'cancelled', session: chkData.session };
          }
        }
      } catch {
        // Unable to verify outcome
      }
      return { outcome: 'uncertain', sessionId: sid };
    }
  };

  const resolveCancelOutcome = (outcomeObj, fallbackErr = null) => {
    if (outcomeObj.outcome === 'already_completed') {
      emitMonotonicProgress(totalBytes, 'completed', 0);
      emitStatus('completed_before_cancel');
      return {
        returned: {
          session: outcomeObj.session,
          completedResource: outcomeObj.completedResource,
          completedBeforeCancel: true
        }
      };
    }
    if (outcomeObj.outcome === 'cancelled') {
      emitStatus('cancelled');
      if (fallbackErr?.code === 'ACCOUNT_CHANGED') {
        return { thrown: Object.assign(fallbackErr, { serverConfirmedCancelled: true }) };
      }
      return {
        thrown: makeTypedError('Upload was cancelled.', 'UPLOAD_CANCELLED', 499, {
          sessionId: sessionId || outcomeObj.session?.sessionId || null,
          serverConfirmedCancelled: true
        })
      };
    }
    emitStatus('uncertain');
    return {
      thrown: makeTypedError(
        'Could not confirm whether this upload finished or was cancelled. Refresh or check the file list before retrying.',
        'UPLOAD_STATUS_UNCERTAIN',
        503,
        {
          sessionId: sessionId || outcomeObj.sessionId || null,
          retryable: false,
          serverConfirmedCancelled: false
        }
      )
    };
  };

  const syncConfirmedOffset = async (sid) => {
    const res = await requestWithAuthRetry(
      `${apiBase}/api/drive/uploads/${encodeURIComponent(sid)}?sync=1`,
      (token) => ({
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal
      })
    );
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      throw makeTypedError(data?.error || `Failed to check upload status (${res.status})`, data?.code || 'STATUS_FAILED', res.status);
    }
    return data.session;
  };

  let sessionId = existingSessionId || null;
  let effectiveChunkSize;
  let confirmedOffset;
  let lastEmittedBytes = 0;

  const emitMonotonicProgress = (bytes, phase, retryAttempt = 0) => {
    const safe = Math.max(lastEmittedBytes, Math.max(0, Math.min(totalBytes, Number(bytes || 0))));
    lastEmittedBytes = safe;
    const isDone = phase === 'completed';
    const pct = totalBytes > 0
      ? (isDone ? 100 : Math.min(99, Math.round((safe / totalBytes) * 100)))
      : 0;
    if (typeof onProgress === 'function') {
      try {
        onProgress({ totalBytes, confirmedBytes: safe, percent: pct, phase, retryAttempt, sessionId });
      } catch { /* ignore observer errors */ }
    }
  };

  try {
    // 1. Initialize or resume session
    if (!sessionId) {
      emitStatus('initializing');
      let initRes;
      try {
        initRes = await requestWithAuthRetry(
          `${apiBase}/api/drive/uploads/init`,
          (token) => {
            const headers = {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json'
            };
            if (idempotencyKey && String(idempotencyKey).trim()) {
              headers['X-Idempotency-Key'] = String(idempotencyKey).trim();
            }
            return {
              method: 'POST',
              headers,
              signal,
              body: JSON.stringify({
                purpose,
                fileName: file.name || 'document.pdf',
                mimeType: file.type || (String(file.name || '').toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream'),
                fileSize: totalBytes,
                metadata,
                ...(idempotencyKey ? { idempotencyKey: String(idempotencyKey).trim() } : {})
              })
            };
          }
        );
      } catch (initErr) {
        if (signal?.aborted || initErr?.name === 'AbortError') {
          emitStatus('cancelled');
          throw makeTypedError('Upload cancelled.', 'UPLOAD_CANCELLED', 499);
        }
        throw initErr;
      }
      const initData = await parseJsonSafe(initRes);
      if (!initRes.ok) {
        throw makeTypedError(
          initData?.error || `Failed to start upload (${initRes.status})`,
          initData?.code || `HTTP_${initRes.status}`,
          initRes.status
        );
      }
      sessionId = initData.session.sessionId;
      effectiveChunkSize = initData.session.chunkSize || chunkSize;
      confirmedOffset = Number(initData.session.confirmedOffset) || 0;
      if (typeof onSessionCreated === 'function') onSessionCreated(sessionId);
      // If user clicked Cancel right as /init returned on the wire, cancel the newly created session!
      if (signal?.aborted) {
        const res = resolveCancelOutcome(await requestAuthoritativeCancel(sessionId));
        if (res.returned) return res.returned;
        throw res.thrown;
      }
    } else {
      emitStatus('resuming');
      let resumed;
      try {
        resumed = await syncConfirmedOffset(sessionId);
      } catch (syncErr) {
        if (signal?.aborted || syncErr?.name === 'AbortError') {
          emitStatus('cancelled');
          throw makeTypedError('Upload cancelled.', 'UPLOAD_CANCELLED', 499, { sessionId });
        }
        throw syncErr;
      }
      if (resumed.status === 'completed' && resumed.completedResource) {
        emitMonotonicProgress(totalBytes, 'completed', 0);
        emitStatus('completed');
        return { session: resumed, completedResource: resumed.completedResource };
      }
      if (resumed.status === 'expired' || resumed.status === 'cancelled') {
        throw makeTypedError(`Upload session is ${resumed.status}.`, 'UPLOAD_SESSION_EXPIRED', 410);
      }
      effectiveChunkSize = resumed.chunkSize || chunkSize;
      confirmedOffset = Number(resumed.confirmedOffset) || 0;
    }

    emitStatus('uploading');
    emitMonotonicProgress(confirmedOffset, 'uploading', 0);

    // 2. Upload chunks sequentially via File/Blob slicing (never full-file buffered)
    while (confirmedOffset < totalBytes) {
      if (signal?.aborted) {
        const res = resolveCancelOutcome(await requestAuthoritativeCancel(sessionId));
        if (res.returned) return res.returned;
        throw res.thrown;
      }
      ensureSameUser();

      const sliceEnd = Math.min(totalBytes, confirmedOffset + effectiveChunkSize);
      const chunkBlob = file.slice(confirmedOffset, sliceEnd);
      const currentOffset = confirmedOffset;

      let chunkDone = false;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const chunkRes = await requestWithAuthRetry(
            `${apiBase}/api/drive/uploads/${encodeURIComponent(sessionId)}/chunk`,
            (token) => ({
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/octet-stream',
                'X-Upload-Offset': String(currentOffset)
              },
              body: chunkBlob,
              signal
            })
          );
          const chunkData = await parseJsonSafe(chunkRes);

          if (chunkRes.ok && chunkData?.session) {
            confirmedOffset = Number(chunkData.session.confirmedOffset) || sliceEnd;
            emitMonotonicProgress(confirmedOffset, confirmedOffset >= totalBytes ? 'finalizing' : 'uploading', attempt);
            chunkDone = true;
            break;
          }

          if (NON_RETRYABLE_STATUSES.has(chunkRes.status)) {
            if (chunkRes.status === 409 && chunkData?.code === 'CHUNK_OUT_OF_ORDER' && attempt < maxRetries) {
              const synced = await syncConfirmedOffset(sessionId);
              confirmedOffset = Number(synced.confirmedOffset) || confirmedOffset;
              chunkDone = true;
              break;
            }
            throw makeTypedError(
              chunkData?.error || `Upload chunk rejected (${chunkRes.status})`,
              chunkData?.code || `HTTP_${chunkRes.status}`,
              chunkRes.status,
              { sessionId, confirmedOffset }
            );
          }

          if (attempt < maxRetries && (chunkRes.status === 429 || chunkRes.status >= 500)) {
            const retryAfter = chunkRes.headers?.get?.('retry-after');
            const waitMs = retryAfter && /^\d+$/.test(retryAfter)
              ? Math.min(Number(retryAfter) * 1000, 3000)
              : BASE_BACKOFF_MS * (2 ** attempt);
            emitStatus('retrying');
            await sleep(waitMs, signal);
            // Reconcile server-confirmed offset before resending after uncertain response
            try {
              const synced = await syncConfirmedOffset(sessionId);
              if (Number(synced.confirmedOffset) > currentOffset) {
                confirmedOffset = Number(synced.confirmedOffset);
                emitMonotonicProgress(confirmedOffset, 'uploading', attempt + 1);
                chunkDone = true;
                break;
              }
            } catch {
              // Proceed to retry same chunk offset
            }
            continue;
          }

          throw makeTypedError(
            chunkData?.error || `Upload failed (${chunkRes.status})`,
            chunkData?.code || `HTTP_${chunkRes.status}`,
            chunkRes.status,
            { sessionId, confirmedOffset }
          );
        } catch (err) {
          if (err?.code === 'UPLOAD_CANCELLED' || err?.code === 'ACCOUNT_CHANGED' || signal?.aborted) {
            const res = resolveCancelOutcome(
              await requestAuthoritativeCancel(sessionId, { isAccountChange: err?.code === 'ACCOUNT_CHANGED' }),
              err
            );
            if (res.returned) return res.returned;
            throw res.thrown;
          }
          if (err?.status && NON_RETRYABLE_STATUSES.has(err.status)) {
            throw err;
          }
          if (attempt < maxRetries) {
            emitStatus('retrying');
            await sleep(BASE_BACKOFF_MS * (2 ** attempt), signal);
            try {
              const synced = await syncConfirmedOffset(sessionId);
              if (Number(synced.confirmedOffset) > currentOffset) {
                confirmedOffset = Number(synced.confirmedOffset);
                emitMonotonicProgress(confirmedOffset, 'uploading', attempt + 1);
                chunkDone = true;
                break;
              }
            } catch {
              // Fall through to retry chunk
            }
            continue;
          }
          throw err;
        }
      }

      if (!chunkDone) {
        throw makeTypedError('Upload interrupted before completing all chunks.', 'UPLOAD_INTERRUPTED', 503, { sessionId, confirmedOffset });
      }
    }

    // 3. Finalize (NEVER emit completed before backend confirms!)
    emitStatus('finalizing');
    emitMonotonicProgress(totalBytes, 'finalizing', 0);

    let compRes;
    try {
      compRes = await requestWithAuthRetry(
        `${apiBase}/api/drive/uploads/${encodeURIComponent(sessionId)}/complete`,
        (token) => ({
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          signal
        })
      );
    } catch (compErr) {
      if (signal?.aborted || compErr?.name === 'AbortError' || compErr?.code === 'UPLOAD_CANCELLED') {
        // Authoritatively reconcile/cancel — never falsely report Cancelled if completion won!
        const res = resolveCancelOutcome(await requestAuthoritativeCancel(sessionId));
        if (res.returned) return res.returned;
        throw res.thrown;
      }
      throw makeTypedError(
        compErr?.message || 'Finalization interrupted. You can retry safely.',
        compErr?.code || 'FINALIZATION_FAILED',
        compErr?.status || 503,
        { sessionId, confirmedOffset: totalBytes, retryable: true }
      );
    }
    const compData = await parseJsonSafe(compRes);
    if (!compRes.ok || !compData?.session) {
      throw makeTypedError(
        compData?.error || `Failed to finalize upload (${compRes.status})`,
        compData?.code || `HTTP_${compRes.status}`,
        compRes.status,
        { sessionId, confirmedOffset: totalBytes, retryable: Boolean(compData?.retryable) }
      );
    }

    emitMonotonicProgress(totalBytes, 'completed', 0);
    emitStatus('completed');
    return {
      session: compData.session,
      completedResource: compData.session.completedResource
    };
  } catch (err) {
    if (!cancelHandled && (err?.code === 'ACCOUNT_CHANGED' || err?.code === 'UPLOAD_CANCELLED') && sessionId) {
      const outcome = await requestAuthoritativeCancel(sessionId, { isAccountChange: err?.code === 'ACCOUNT_CHANGED' });
      const res = resolveCancelOutcome(outcome, err);
      if (res.returned) return res.returned;
      throw res.thrown;
    }
    throw err;
  }
}

export default {
  createChunkedUploadController,
  uploadFileChunked
};
