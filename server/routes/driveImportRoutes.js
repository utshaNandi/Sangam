/**
 * Phase 11D — Express routes for Independent Google Drive File Copy Import (Option B).
 *
 * Mounted at `/api/drive/import` in `server.js`.
 */

import express from 'express';
import { verifyFirebaseToken, assertNoIdentitySpoofing } from '../middleware/authMiddleware.js';
import { driveImportService } from '../services/driveImportService.js';

const router = express.Router();

function sendImportError(res, err, fallbackCode = 'DRIVE_IMPORT_FAILED') {
  const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  return res.status(statusCode).json({
    success: false,
    code: err?.code || fallbackCode,
    error: statusCode >= 500 && process.env.NODE_ENV === 'production'
      ? 'Google Drive import failed unexpectedly.'
      : (err?.message || 'Google Drive import failed.')
  });
}

router.get('/config', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const config = await driveImportService.getPickerConfig({ callerUid: req.userId });
    return res.json({ success: true, config });
  } catch (err) {
    return sendImportError(res, err, 'IMPORT_CONFIG_FAILED');
  }
});

router.get('/mock-personal-files', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const data = await driveImportService.listMockPersonalFiles({ callerUid: req.userId });
    return res.json({ success: true, ...data });
  } catch (err) {
    return sendImportError(res, err, 'MOCK_PERSONAL_FILES_FAILED');
  }
});

router.post('/validate', verifyFirebaseToken, assertNoIdentitySpoofing, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const body = req.body || {};
    const result = await driveImportService.validateSelection({
      callerUid: req.userId,
      sourceFileIds: body.sourceFileIds || [],
      destinationFolderId: body.destinationFolderId || null
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return sendImportError(res, err, 'IMPORT_VALIDATION_FAILED');
  }
});

router.post('/copy', verifyFirebaseToken, assertNoIdentitySpoofing, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const body = req.body || {};
    const operationId = req.headers['x-operation-id'] || body.operationId || '';
    const result = await driveImportService.importFile({
      callerUid: req.userId,
      sourceFileId: body.sourceFileId,
      destinationFolderId: body.destinationFolderId || null,
      operationId,
      conflictStrategy: body.conflictStrategy || 'suffix',
      expectedGoogleAccountId: body.expectedGoogleAccountId || null,
      expectedConnectionGeneration: body.expectedConnectionGeneration ?? null
    });
    return res.status(result.isReplay ? 200 : 201).json(result);
  } catch (err) {
    return sendImportError(res, err, 'IMPORT_COPY_FAILED');
  }
});

router.get('/jobs/:jobId', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const job = await driveImportService.getJobStatus({
      callerUid: req.userId,
      jobId: req.params.jobId
    });
    return res.json({ success: true, job });
  } catch (err) {
    return sendImportError(res, err, 'IMPORT_JOB_LOOKUP_FAILED');
  }
});

export default router;
