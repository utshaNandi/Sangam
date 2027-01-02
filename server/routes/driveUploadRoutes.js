/**
 * Server-Managed Resumable Upload Session Routes (Batch 10.7B.1 / FD-002).
 *
 * Mounted at `/api/drive/uploads`.
 * All legacy small-file multipart routes remain completely untouched and active.
 */

import express from 'express';
import { verifyFirebaseToken, assertNoIdentitySpoofing } from '../middleware/authMiddleware.js';
import { DEFAULT_UPLOAD_CHUNK_BYTES } from '../config/uploadLimits.js';
import { driveUploadSessionService } from '../services/driveUploadSessionService.js';

export const driveUploadRouter = express.Router();
const router = driveUploadRouter;

function sendUploadError(res, err, fallbackCode = 'UPLOAD_SESSION_ERROR') {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const statusCode = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
    ? err.statusCode
    : 500;
  const payload = {
    success: false,
    code: err?.code || fallbackCode,
    error: statusCode >= 500 && isProd && !['FINALIZATION_FAILED'].includes(err?.code)
      ? 'Upload session operation failed. Please try again.'
      : (err?.message || 'Upload session operation failed.')
  };
  if (err?.confirmedOffset !== undefined) {
    payload.confirmedOffset = err.confirmedOffset;
  }
  if (err?.retryable !== undefined) {
    payload.retryable = Boolean(err.retryable);
  }
  if (err?.outcome) {
    payload.outcome = err.outcome;
  }
  if (err?.session) {
    payload.session = err.session;
  }
  if (err?.retryAfter) {
    res.setHeader('Retry-After', String(err.retryAfter));
  }
  return res.status(statusCode).json(payload);
}

/**
 * POST /api/drive/uploads/init
 */
router.post('/init', verifyFirebaseToken, assertNoIdentitySpoofing, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const body = req.body || {};
    const idempotencyKey = req.headers['x-idempotency-key'] || body.idempotencyKey || '';
    const session = await driveUploadSessionService.initSession({
      callerUid: req.userId,
      callerEmail: req.userEmail,
      purpose: body.purpose,
      fileName: body.fileName,
      mimeType: body.mimeType,
      fileSize: body.fileSize,
      metadata: body.metadata || {},
      idempotencyKey
    });
    return res.status(201).json({ success: true, session });
  } catch (err) {
    return sendUploadError(res, err, 'UPLOAD_INIT_FAILED');
  }
});

/**
 * GET /api/drive/uploads/:sessionId
 */
router.get('/:sessionId', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const syncWithProvider = req.query?.sync === '1' || req.query?.sync === 'true';
    const session = await driveUploadSessionService.getSessionStatus({
      callerUid: req.userId,
      sessionId: req.params.sessionId,
      syncWithProvider
    });
    return res.json({ success: true, session });
  } catch (err) {
    return sendUploadError(res, err, 'UPLOAD_STATUS_FAILED');
  }
});

/**
 * PUT /api/drive/uploads/:sessionId/chunk
 * Accepts raw `application/octet-stream` binary chunks up to DEFAULT_UPLOAD_CHUNK_BYTES (3 MiB).
 */
const rawChunkParser = express.raw({
  type: 'application/octet-stream',
  limit: DEFAULT_UPLOAD_CHUNK_BYTES
});

router.put('/:sessionId/chunk', verifyFirebaseToken, (req, res, next) => {
  rawChunkParser(req, res, (err) => {
    if (err) {
      if (err.type === 'entity.too.large') {
        return res.status(413).json({
          success: false,
          code: 'CHUNK_TOO_LARGE',
          error: `Chunk exceeds maximum allowed size (${DEFAULT_UPLOAD_CHUNK_BYTES} bytes).`
        });
      }
      return res.status(400).json({
        success: false,
        code: 'INVALID_CHUNK_PAYLOAD',
        error: 'Malformed binary chunk payload.'
      });
    }
    return next();
  });
}, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const rawOffset = req.headers['x-upload-offset'] ?? req.query?.offset;
    const contentType = req.headers['content-type'] || '';
    const session = await driveUploadSessionService.uploadChunk({
      callerUid: req.userId,
      sessionId: req.params.sessionId,
      startOffset: Number(rawOffset),
      chunkBuffer: req.body,
      contentType
    });
    return res.json({ success: true, session });
  } catch (err) {
    return sendUploadError(res, err, 'UPLOAD_CHUNK_FAILED');
  }
});

/**
 * POST /api/drive/uploads/:sessionId/complete
 */
router.post('/:sessionId/complete', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const session = await driveUploadSessionService.completeSession({
      callerUid: req.userId,
      sessionId: req.params.sessionId
    });
    return res.status(session.isReplay ? 200 : 201).json({ success: true, session });
  } catch (err) {
    return sendUploadError(res, err, 'UPLOAD_COMPLETE_FAILED');
  }
});

/**
 * POST /api/drive/uploads/:sessionId/cancel
 */
router.post('/:sessionId/cancel', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const session = await driveUploadSessionService.cancelSession({
      callerUid: req.userId,
      sessionId: req.params.sessionId
    });
    return res.json({ success: true, session });
  } catch (err) {
    return sendUploadError(res, err, 'UPLOAD_CANCEL_FAILED');
  }
});

/**
 * POST /api/drive/uploads/:sessionId/recover
 * Owner-authenticated, idempotent recovery for `recovery_required` sessions (ARCH-03).
 * Never exposes internal recovery metadata, credentials, or resumable session URIs.
 */
router.post('/:sessionId/recover', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const result = await driveUploadSessionService.recoverUploadSession({
      callerUid: req.userId,
      sessionId: req.params.sessionId
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return sendUploadError(res, err, 'UPLOAD_RECOVERY_FAILED');
  }
});

export default router;
