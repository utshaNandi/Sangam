import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { verifyFirebaseToken, assertNoIdentitySpoofing } from '../middleware/authMiddleware.js';
import crypto from 'node:crypto';
import { studyMaterialService } from '../services/studyMaterialService.js';
import { reconcilePublishedMaterialsBatch } from '../services/driveReconciliationService.js';
import { driveUploadSessionService } from '../services/driveUploadSessionService.js';
import { MAX_UPLOAD_SIZE_BYTES, LEGACY_MULTIPART_LIMITS, UPLOAD_PURPOSES, resolveUploadLimitBytes } from '../config/uploadLimits.js';
import { parseClientRangeHeader, streamDriveResponse } from '../utils/streamResponse.js';
import {
  validatePdfFile,
  validateStudyMaterialFile,
  cleanupTempFiles,
  sanitizeHeaderFilename
} from '../utils/fileValidation.js';
import { getSafeErrorMessage } from '../utils/safeErrorResponse.js';

export const studyMaterialRouter = express.Router();
const router = studyMaterialRouter;

/**
 * Temporary upload directory and multer configuration for study materials.
 * Enforces configurable file size limit (default 25MB).
 */
const STUDY_MATERIALS_TEMP_DIR = process.env.VERCEL
  ? path.join(os.tmpdir(), 'uploads', 'study-materials')
  : path.join(process.cwd(), 'uploads', 'study-materials');

try {
  if (!fs.existsSync(STUDY_MATERIALS_TEMP_DIR)) {
    fs.mkdirSync(STUDY_MATERIALS_TEMP_DIR, { recursive: true });
  }
} catch {
  // Gracefully handle read-only environments
}

export const MAX_STUDY_MATERIAL_FILE_SIZE = resolveUploadLimitBytes(
  'MAX_STUDY_MATERIAL_FILE_SIZE',
  LEGACY_MULTIPART_LIMITS[UPLOAD_PURPOSES.STUDY_MATERIAL],
  MAX_UPLOAD_SIZE_BYTES
);

const studyMaterialMulter = multer({
  dest: STUDY_MATERIALS_TEMP_DIR,
  limits: {
    fileSize: MAX_STUDY_MATERIAL_FILE_SIZE,
    files: 1
  }
});

/**
 * Middleware handling file upload errors (e.g. LIMIT_FILE_SIZE -> 413).
 */
export function handleStudyMaterialFileUpload(req, res, next) {
  studyMaterialMulter.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          code: 'FILE_TOO_LARGE',
          error: `File size exceeds maximum allowed limit (${Math.round(MAX_STUDY_MATERIAL_FILE_SIZE / (1024 * 1024))}MB).`
        });
      }
      return res.status(400).json({
        success: false,
        code: 'UPLOAD_ERROR',
        error: `File upload error: ${err.message}`
      });
    }
    next();
  });
}

/**
 * Upload study material handler.
 * Uploads file privately to the authenticated teacher's Google Drive,
 * records metadata in Firestore collection `study_materials`,
 * and guarantees temporary file cleanup in a finally block on every path.
 */
export async function handleUploadStudyMaterial(req, res) {
  const file = req.file;
  if (!file) {
    return res.status(400).json({
      success: false,
      code: 'MISSING_FILE',
      error: 'Missing file: Document or study material file is required in form-data field "file".'
    });
  }

  try {
    const validated = await validateStudyMaterialFile(file, {
      maxSizeBytes: MAX_STUDY_MATERIAL_FILE_SIZE
    });

    const fileBuffer = await fs.promises.readFile(file.path);
    const callerUid = req.userId;
    const callerEmail = req.userEmail;

    const {
      title,
      subjectId,
      department,
      year,
      scope,
      section,
      category,
      description,
      isPublished,
      uploadSource
    } = req.body || {};

    const material = await studyMaterialService.uploadStudyMaterial({
      callerUid,
      callerEmail,
      fileBuffer,
      originalFileName: validated.originalFileName,
      fileSize: validated.fileSize,
      mimeType: validated.mimeType,
      metadata: {
        title,
        subjectId,
        department,
        year,
        scope,
        section,
        category,
        description,
        isPublished: isPublished === undefined ? true : (isPublished === true || isPublished === 'true'),
        uploadSource
      }
    });

    return res.status(201).json({
      success: true,
      message: 'Study material uploaded to Google Drive and recorded successfully.',
      material
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Upload failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'UPLOAD_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  } finally {
    // Guaranteed cleanup of temporary upload file
    cleanupTempFiles(file);
  }
}

/**
 * POST /api/study-materials
 * POST /api/study-materials/upload
 * Uploads a new study material to teacher's Google Drive.
 * Protected by verifyFirebaseToken.
 */
router.post('/upload', verifyFirebaseToken, handleStudyMaterialFileUpload, assertNoIdentitySpoofing, handleUploadStudyMaterial);
router.post('/', verifyFirebaseToken, handleStudyMaterialFileUpload, assertNoIdentitySpoofing, handleUploadStudyMaterial);

/**
 * GET /api/study-materials/drive/files
 * Lists active files in the teacher's subject folder with publication status.
 * Protected by verifyFirebaseToken.
 */
router.get('/drive/files', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { subjectId } = req.query;
    if (!subjectId) {
      return res.status(400).json({
        success: false,
        code: 'MISSING_SUBJECT',
        error: 'subjectId query parameter is required.'
      });
    }

    const result = await studyMaterialService.listDriveFilesForSubject({
      callerUid,
      subjectId
    });

    return res.json({
      success: true,
      folderId: result.folderId,
      folderName: result.folderName,
      files: result.files
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Failed to list Drive files:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'DRIVE_LIST_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * POST /api/study-materials/drive/upload
 * Uploads a draft PDF directly to the teacher's Google Drive subject folder.
 * Does NOT publish or create a study_materials document.
 * Protected by verifyFirebaseToken.
 */
router.post('/drive/upload', verifyFirebaseToken, handleStudyMaterialFileUpload, assertNoIdentitySpoofing, async (req, res) => {
  const file = req.file;
  if (!file) {
    return res.status(400).json({
      success: false,
      code: 'MISSING_FILE',
      error: 'Missing file: PDF document is required in form-data field "file".'
    });
  }

  try {
    const validated = await validatePdfFile(file, {
      maxSizeBytes: MAX_STUDY_MATERIAL_FILE_SIZE,
      label: 'study material draft'
    });

    const fileBuffer = await fs.promises.readFile(file.path);
    const callerUid = req.userId;
    const callerEmail = req.userEmail;
    const { subjectId } = req.body || {};

    const uploaded = await studyMaterialService.uploadToDriveSubjectFolder({
      callerUid,
      callerEmail,
      fileBuffer,
      originalFileName: validated.originalFileName,
      fileSize: validated.fileSize,
      mimeType: validated.mimeType,
      subjectId
    });

    return res.status(201).json({
      success: true,
      message: 'Draft file uploaded to Google Drive successfully.',
      file: uploaded
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Drive draft upload failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'UPLOAD_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  } finally {
    cleanupTempFiles(file);
  }
});

/**
 * GET /api/study-materials/drive/browse
 * Lists the authenticated teacher's full personal My Drive tree (folders & files).
 */
router.get('/drive/browse', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({ success: false, error: 'Unauthorized: User identity could not be verified.' });
    }
    const result = await studyMaterialService.browseDriveTree({ callerUid });
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Drive browse failed:', error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_BROWSE_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * POST /api/study-materials/drive/folders
 * Creates a virtual folder inside the teacher's My Drive workspace.
 */
router.post('/drive/folders', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({ success: false, error: 'Unauthorized: User identity could not be verified.' });
    }
    const { name, parentId } = req.body || {};
    const folder = await studyMaterialService.createDriveFolder({
      callerUid,
      name,
      parentId: parentId || null
    });
    return res.status(201).json({ success: true, folder });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Create Drive folder failed:', error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_FOLDER_CREATE_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * PATCH /api/study-materials/drive/folders/:folderId/rename
 */
router.patch('/drive/folders/:folderId/rename', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const folder = await studyMaterialService.renameDriveFolder({
      callerUid: req.userId,
      folderId: req.params.folderId,
      name: req.body?.name
    });
    return res.json({ success: true, folder });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_FOLDER_RENAME_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * PATCH /api/study-materials/drive/folders/:folderId/move
 */
router.patch('/drive/folders/:folderId/move', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const folder = await studyMaterialService.moveDriveFolder({
      callerUid: req.userId,
      folderId: req.params.folderId,
      targetParentId: req.body?.targetParentId ?? null
    });
    return res.json({ success: true, folder });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_FOLDER_MOVE_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * DELETE /api/study-materials/drive/folders/:folderId (recoverable trash)
 */
router.delete('/drive/folders/:folderId', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const result = await studyMaterialService.trashDriveFolder({
      callerUid: req.userId,
      folderId: req.params.folderId
    });
    return res.json(result);
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_FOLDER_TRASH_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * PATCH /api/study-materials/drive/files/:fileId/rename
 */
router.patch('/drive/files/:fileId/rename', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const file = await studyMaterialService.renameDriveFile({
      callerUid: req.userId,
      fileId: req.params.fileId,
      name: req.body?.name
    });
    return res.json({ success: true, file });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_FILE_RENAME_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * PATCH /api/study-materials/drive/files/:fileId/move
 */
router.patch('/drive/files/:fileId/move', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const file = await studyMaterialService.moveDriveFile({
      callerUid: req.userId,
      fileId: req.params.fileId,
      targetParentId: req.body?.targetParentId ?? null
    });
    return res.json({ success: true, file });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_FILE_MOVE_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * DELETE /api/study-materials/drive/files/:fileId (recoverable trash)
 */
router.delete('/drive/files/:fileId', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const result = await studyMaterialService.trashDriveFile({
      callerUid: req.userId,
      fileId: req.params.fileId
    });
    return res.json(result);
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_FILE_TRASH_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * POST /api/study-materials/drive/files/upload
 * Uploads a single file into the teacher's My Drive workspace without auto-publishing.
 */
router.post('/drive/files/upload', verifyFirebaseToken, handleStudyMaterialFileUpload, assertNoIdentitySpoofing, async (req, res) => {
  const file = req.file;
  if (!file) {
    return res.status(400).json({
      success: false,
      code: 'MISSING_FILE',
      error: 'Missing file: Attachment is required in form-data field "file".'
    });
  }
  try {
    const validated = await validateStudyMaterialFile(file, {
      maxSizeBytes: MAX_STUDY_MATERIAL_FILE_SIZE
    });
    const fileBuffer = await fs.promises.readFile(file.path);
    const { parentId, relativePath, subjectId } = req.body || {};
    const uploaded = await studyMaterialService.uploadDriveFile({
      callerUid: req.userId,
      fileBuffer,
      originalFileName: validated.originalFileName,
      fileSize: validated.fileSize,
      mimeType: validated.mimeType,
      parentId: parentId || null,
      ...(subjectId !== undefined && subjectId !== null ? { subjectId: String(subjectId).trim() } : {}),
      relativePath: relativePath || ''
    });
    return res.status(201).json({ success: true, file: uploaded });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Drive file upload failed:', error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_FILE_UPLOAD_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  } finally {
    cleanupTempFiles(file);
  }
});

/**
 * GET /api/study-materials/drive/files/:fileId/file
 * GET /api/study-materials/drive/files/:fileId/download
 * Streams a private file owned by the authenticated teacher from My Drive.
 */
const handleStreamDriveFile = async (req, res) => {
  const abortController = new AbortController();
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({ success: false, error: 'Unauthorized: User identity could not be verified.' });
    }
    const parsedRange = parseClientRangeHeader(req.headers?.range);
    if (!parsedRange.valid) {
      return res.status(416).json({ success: false, code: 'RANGE_NOT_SATISFIABLE', error: 'Requested Range header is invalid.' });
    }
    const { streamResult, fileBuffer, fileName, mimeType } = await studyMaterialService.getDriveFile({
      callerUid,
      fileId: req.params.fileId,
      stream: true,
      rangeHeader: parsedRange.header,
      signal: abortController.signal
    });
    return await streamDriveResponse({
      req,
      res,
      streamResult,
      fileBuffer,
      fileName,
      mimeType,
      disposition: 'inline',
      fallbackName: 'document',
      abortController
    });
  } catch (error) {
    if (res.headersSent) {
      if (!res.destroyed && !res.writableEnded) res.destroy();
      return;
    }
    console.error('[StudyMaterialRoutes] Drive file stream failed:', error?.code || error?.name || 'DRIVE_FILE_STREAM_FAILED');
    const statusCode = error?.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'DRIVE_FILE_STREAM_FAILED',
      error: error?.message || 'Failed to retrieve file.'
    });
  }
};

router.get('/drive/files/:fileId/file', verifyFirebaseToken, handleStreamDriveFile);
router.get('/drive/files/:fileId/download', verifyFirebaseToken, handleStreamDriveFile);

/**
 * POST /api/study-materials/publish-from-drive
 * Publishes an existing Google Drive file as a study material without duplicating it.
 * Protected by verifyFirebaseToken.
 */
router.post('/publish-from-drive', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const callerEmail = req.userEmail;
    const {
      subjectId,
      driveFileId,
      title,
      scope,
      section,
      category,
      description,
      isYearWide,
      allowCourseworkSubtree
    } = req.body || {};

    const material = await studyMaterialService.publishFromDriveFile({
      callerUid,
      callerEmail,
      subjectId,
      driveFileId,
      title,
      scope,
      section,
      category,
      description,
      isYearWide,
      allowCourseworkSubtree: Boolean(allowCourseworkSubtree)
    });

    return res.status(201).json({
      success: true,
      message: 'Drive file published as study material successfully.',
      material
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Publish from Drive failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'PUBLISH_FROM_DRIVE_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * GET /api/study-materials
 * Retrieves study materials matching the authenticated caller's academic scope and role permissions.
 * Protected by verifyFirebaseToken.
 */
router.get('/', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { subjectId, department, year, section, category, scope } = req.query;

    const materials = await studyMaterialService.getStudyMaterialsForUser({
      callerUid,
      subjectId,
      department,
      year,
      section,
      category,
      scope
    });

    return res.json({
      success: true,
      materials
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Failed to fetch materials:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'MATERIALS_FETCH_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * GET /api/study-materials/history
 * Retrieves full study material history and archive for authorized faculty and directors.
 * Protected by verifyFirebaseToken.
 */
router.get('/history', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { subjectId, department, year, section } = req.query;

    const history = await studyMaterialService.getStudyMaterialHistory({
      callerUid,
      subjectId,
      department,
      year,
      section
    });

    return res.json({
      success: true,
      history
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Failed to fetch material history:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'HISTORY_FETCH_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * GET /api/study-materials/student-history
 * Retrieves sanitized unavailable/archived study materials for authenticated students.
 * Protected by verifyFirebaseToken.
 */
router.get('/student-history', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { subjectId, department, year, section } = req.query;

    const history = await studyMaterialService.getStudentStudyMaterialHistory({
      callerUid,
      subjectId,
      department,
      year,
      section
    });

    return res.json({
      success: true,
      history
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Failed to fetch student material history:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'STUDENT_HISTORY_FETCH_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * GET /api/study-materials/:materialId
 * Retrieves metadata for a single study material.
 * Protected by verifyFirebaseToken.
 */
router.get('/:materialId', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { materialId } = req.params;
    const material = await studyMaterialService.getStudyMaterialById({ callerUid, materialId });

    return res.json({
      success: true,
      material
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Failed to fetch material:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'MATERIAL_FETCH_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * GET /api/study-materials/:materialId/download
 * GET /api/study-materials/:materialId/file
 * Downloads study material file directly from Google Drive through authenticated backend streaming.
 * Protected by verifyFirebaseToken.
 */
const handleDownloadFile = async (req, res) => {
  const abortController = new AbortController();
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const parsedRange = parseClientRangeHeader(req.headers?.range);
    if (!parsedRange.valid) {
      return res.status(416).json({
        success: false,
        code: 'RANGE_NOT_SATISFIABLE',
        error: 'Requested Range header is invalid.'
      });
    }

    const { materialId } = req.params;
    const { streamResult, fileBuffer, fileName, mimeType } = await studyMaterialService.getStudyMaterialFile({
      callerUid,
      materialId,
      stream: true,
      rangeHeader: parsedRange.header,
      signal: abortController.signal
    });

    const wantsInline = req.query?.inline === '1' || req.query?.inline === 'true';
    const isPdf = String(mimeType || '').toLowerCase().includes('pdf');
    return await streamDriveResponse({
      req,
      res,
      streamResult,
      fileBuffer,
      fileName,
      mimeType: mimeType || 'application/pdf',
      disposition: wantsInline && isPdf ? 'inline' : 'attachment',
      fallbackName: 'study_material.pdf',
      abortController
    });
  } catch (error) {
    if (res.headersSent) {
      if (!res.destroyed && !res.writableEnded) res.destroy();
      return;
    }
    console.error('[StudyMaterialRoutes] Download failed:', error?.code || error?.name || 'DOWNLOAD_FAILED');
    const statusCode = error?.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'DOWNLOAD_FAILED',
      error: error?.message || 'Download failed.'
    });
  }
};

router.get('/:materialId/download', verifyFirebaseToken, handleDownloadFile);
router.get('/:materialId/file', verifyFirebaseToken, handleDownloadFile);

/**
 * PATCH /api/study-materials/:materialId/publish
 * POST /api/study-materials/:materialId/publish
 * Updates the publication status (publish / unpublish).
 * Protected by verifyFirebaseToken (authoring teacher or Director only).
 */
const handlePublishToggle = async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { materialId } = req.params;
    const isPublished = req.body && req.body.isPublished !== undefined
      ? Boolean(req.body.isPublished)
      : true;

    const result = await studyMaterialService.setPublishStatus({
      callerUid,
      materialId,
      isPublished
    });

    return res.json({
      success: true,
      message: isPublished ? 'Study material published successfully.' : 'Study material unpublished successfully.',
      material: result.material || result
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Publish update failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'PUBLISH_UPDATE_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
};

router.patch('/:materialId/publish', verifyFirebaseToken, handlePublishToggle);
router.post('/:materialId/publish', verifyFirebaseToken, handlePublishToggle);

/**
 * POST /api/study-materials/:materialId/unpublish
 * Convenience endpoint to immediately unpublish a material.
 * Protected by verifyFirebaseToken (authoring teacher or Director only).
 */
router.post('/:materialId/unpublish', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { materialId } = req.params;
    const result = await studyMaterialService.setPublishStatus({
      callerUid,
      materialId,
      isPublished: false
    });

    return res.json({
      success: true,
      message: 'Study material unpublished successfully. Student access is immediately revoked.',
      material: result.material || result
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Unpublish failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'UNPUBLISH_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * PATCH /api/study-materials/:materialId
 * Updates a published study material's title, description, or linked Drive file.
 * Protected by verifyFirebaseToken (authoring teacher or Director only).
 */
router.patch('/:materialId', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { title, description, driveFileId } = req.body || {};
    const material = await studyMaterialService.updateStudyMaterial({
      callerUid,
      materialId: req.params.materialId,
      title,
      description,
      driveFileId: driveFileId || null
    });

    return res.json({
      success: true,
      message: 'Study material updated successfully.',
      material
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Update failed:', error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'MATERIAL_UPDATE_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * DELETE /api/study-materials/:materialId
 * Safely deletes a study material record.
 * Protected by verifyFirebaseToken (authoring teacher or Director only).
 */
router.delete('/:materialId', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { materialId } = req.params;
    const result = await studyMaterialService.deleteStudyMaterial({ callerUid, materialId });

    return res.json(result);
  } catch (error) {
    console.error('[StudyMaterialRoutes] Delete failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'MATERIAL_DELETE_FAILED',
      error: getSafeErrorMessage(error, 'Study material request failed.')
    });
  }
});

/**
 * POST /api/study-materials/reconcile
 * Bounded, distributed-lease-protected reconciliation trigger (Batch 10.8C).
 * Accepts either an authenticated Director/faculty user (scoped strictly to their
 * own institution / own materials) OR an external scheduler presenting
 * `x-reconcile-secret` matching `process.env.RECONCILE_CRON_SECRET`.
 */
router.post('/reconcile', async (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const cronCheck = verifyCronSecretHeader(req);
  if (cronCheck.authorized) {
    req._isCronReconcile = true;
    return next();
  }
  return verifyFirebaseToken(req, res, next);
}, async (req, res) => {
  try {
    const db = studyMaterialService.getDb();
    let materials = [];
    let scopeKey = 'global';
    const maxItems = Math.max(1, Math.min(Number(req.body?.maxItems) || 25, 25));

    if (req._isCronReconcile) {
      const snap = await db.collection('study_materials').limit(100).get();
      materials = (snap?.docs || []).map((d) => ({ id: d.id, ...(typeof d.data === 'function' ? d.data() : d) }));
    } else {
      // Enforce full active-account, institution, and staff pre-authorization checks (SEC-002)
      const userData = await studyMaterialService.getValidatedUserProfile(req.userId);
      const role = String(userData.role || '').toLowerCase();
      if (role === 'director' || role === 'admin') {
        const inst = String(userData.institution || '').trim();
        if (!inst) {
          return res.status(403).json({ success: false, code: 'MISSING_INSTITUTION', error: 'Forbidden: Missing institution.' });
        }
        scopeKey = `inst_${inst}`;
        const snap = await db.collection('study_materials').where('institution', '==', inst).get();
        materials = (snap?.docs || []).map((d) => ({ id: d.id, ...(typeof d.data === 'function' ? d.data() : d) }));
      } else if (role === 'faculty' || role === 'teacher') {
        scopeKey = `teacher_${req.userId}`;
        const snap = await db.collection('study_materials').where('teacherUid', '==', req.userId).get();
        materials = (snap?.docs || []).map((d) => ({ id: d.id, ...(typeof d.data === 'function' ? d.data() : d) }));
      } else {
        return res.status(403).json({ success: false, code: 'FORBIDDEN_ROLE', error: 'Forbidden: Students cannot trigger reconciliation.' });
      }
    }

    const summary = await reconcilePublishedMaterialsBatch({
      scopeKey,
      studyMaterialService,
      materials,
      maxItems,
      useDistributedLease: true
    });
    return res.json({ success: true, summary });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'RECONCILE_FAILED',
      error: error.statusCode && error.statusCode < 500 ? error.message : 'Reconciliation failed.'
    });
  }
});

/**
 * Validates scheduler-only credentials for reconciliation & maintenance routes.
 * Supports Vercel Cron `Authorization: Bearer <CRON_SECRET>` as well as
 * `x-reconcile-secret: <RECONCILE_CRON_SECRET>`. Uses constant-time comparison.
 * NEVER accepts browser Firebase ID tokens as cron credentials.
 */
export function verifyCronSecretHeader(req) {
  const configuredSecrets = [
    String(process.env.CRON_SECRET || '').trim(),
    String(process.env.RECONCILE_CRON_SECRET || '').trim()
  ].filter(Boolean);
  if (configuredSecrets.length === 0) return { authorized: false, reason: 'not_configured' };

  const authHeader = String(req?.headers?.authorization || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const xSecret = String(req?.headers?.['x-reconcile-secret'] || '').trim();
  const candidates = [bearerToken, xSecret].filter(Boolean);
  if (candidates.length === 0) return { authorized: false, reason: 'missing' };

  for (const provided of candidates) {
    const providedBuf = Buffer.from(provided);
    for (const secret of configuredSecrets) {
      const secretBuf = Buffer.from(secret);
      if (providedBuf.length === secretBuf.length && crypto.timingSafeEqual(providedBuf, secretBuf)) {
        return { authorized: true, reason: 'matched' };
      }
    }
  }
  return { authorized: false, reason: 'invalid' };
}

/**
 * GET /api/study-materials/reconcile/cron
 * Vercel Cron Jobs compatible HTTP GET maintenance route (Batch 10.8E).
 * Strictly requires CRON_SECRET (Authorization: Bearer ...) or RECONCILE_CRON_SECRET
 * (x-reconcile-secret). NEVER accepts browser Firebase tokens.
 * Executes bounded study-material reconciliation AND bounded pending-cleanup recovery
 * independently so neither task can starve the other.
 */
router.get('/reconcile/cron', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const authCheck = verifyCronSecretHeader(req);
  if (!authCheck.authorized) {
    const status = authCheck.reason === 'not_configured' ? 503 : 401;
    return res.status(status).json({
      success: false,
      code: authCheck.reason === 'not_configured' ? 'CRON_SECRET_NOT_CONFIGURED' : 'UNAUTHORIZED_CRON',
      error: authCheck.reason === 'not_configured'
        ? 'Scheduler authentication is not configured.'
        : 'Unauthorized scheduler request.'
    });
  }

  const maxReconcileItems = Math.max(1, Math.min(Number(process.env.CRON_RECONCILE_MAX_ITEMS) || 25, 25));
  const maxCleanupItems = Math.max(1, Math.min(Number(process.env.CRON_CLEANUP_MAX_ITEMS) || 10, 25));

  const results = {
    reconciliation: null,
    cleanupRecovery: null
  };

  // Task 1: Bounded study-material reconciliation (isolated try/catch so cleanup still runs)
  try {
    const db = studyMaterialService.getDb();
    const snap = await db.collection('study_materials').limit(100).get();
    const materials = (snap?.docs || []).map((d) => ({ id: d.id, ...(typeof d.data === 'function' ? d.data() : d) }));
    results.reconciliation = await reconcilePublishedMaterialsBatch({
      scopeKey: 'global_cron',
      studyMaterialService,
      materials,
      maxItems: maxReconcileItems,
      useDistributedLease: true
    });
  } catch (err) {
    results.reconciliation = { error: true, code: err?.code || 'RECONCILE_FAILED' };
  }

  // Task 2: Bounded pending orphan/cancel cleanup recovery (respects 12 fail-closed safety guards)
  try {
    if (typeof driveUploadSessionService?.retryPendingCleanupBatch === 'function') {
      const db = studyMaterialService.getDb();
      const driveService = studyMaterialService.getDriveService?.();
      if (db && driveService) {
        results.cleanupRecovery = await driveUploadSessionService.retryPendingCleanupBatch({
          db,
          driveService,
          maxItems: maxCleanupItems
        });
      } else {
        results.cleanupRecovery = { skipped: true, reason: 'dependencies_unavailable' };
      }
    }
  } catch (err) {
    results.cleanupRecovery = { error: true, code: err?.code || 'CLEANUP_RECOVERY_FAILED' };
  }

  const hadFailure = Boolean(results.reconciliation?.error || results.cleanupRecovery?.error);
  return res.status(hadFailure ? 207 : 200).json({
    success: !hadFailure,
    results
  });
});

export default studyMaterialRouter;
