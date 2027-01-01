import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { verifyFirebaseToken, assertNoIdentitySpoofing } from '../middleware/authMiddleware.js';
import { studyMaterialService } from '../services/studyMaterialService.js';
import {
  validatePdfFile,
  validateStudyMaterialFile,
  cleanupTempFiles,
  sanitizeHeaderFilename
} from '../utils/fileValidation.js';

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

export const MAX_STUDY_MATERIAL_FILE_SIZE = parseInt(
  process.env.MAX_STUDY_MATERIAL_FILE_SIZE || `${25 * 1024 * 1024}`,
  10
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
      error: error.message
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
      error: error.message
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
      error: error.message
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
      error: error.message
    });
  }
});

/**
 * POST /api/study-materials/drive/folders
 * Creates a virtual folder inside the teacher's My Drive workspace.
 */
router.post('/drive/folders', verifyFirebaseToken, async (req, res) => {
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
      error: error.message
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
    const { parentId, relativePath } = req.body || {};
    const uploaded = await studyMaterialService.uploadDriveFile({
      callerUid: req.userId,
      fileBuffer,
      originalFileName: validated.originalFileName,
      fileSize: validated.fileSize,
      mimeType: validated.mimeType,
      parentId: parentId || null,
      relativePath: relativePath || ''
    });
    return res.status(201).json({ success: true, file: uploaded });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Drive file upload failed:', error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_FILE_UPLOAD_FAILED',
      error: error.message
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
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({ success: false, error: 'Unauthorized: User identity could not be verified.' });
    }
    const { fileBuffer, fileName, mimeType } = await studyMaterialService.getDriveFile({
      callerUid,
      fileId: req.params.fileId
    });
    res.setHeader('Content-Type', mimeType || 'application/octet-stream');
    res.setHeader('Content-Length', fileBuffer.length);
    const safeName = sanitizeHeaderFilename(fileName, 'document');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(fileName || safeName)}`
    );
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    return res.send(fileBuffer);
  } catch (error) {
    console.error('[StudyMaterialRoutes] Drive file stream failed:', error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || 'DRIVE_FILE_STREAM_FAILED',
      error: error.message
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
  const wantsStream = String(req.headers.accept || '').toLowerCase().includes('application/x-ndjson');
  let clientClosed = false;
  const writeEvent = (payload) => {
    if (!wantsStream || clientClosed || res.writableEnded || res.destroyed) return;
    res.write(JSON.stringify(payload) + '\n');
  };
  if (wantsStream) {
    res.on('close', () => {
      if (!res.writableEnded) clientClosed = true;
    });
  }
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

    if (wantsStream) {
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
    }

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
      allowCourseworkSubtree: Boolean(allowCourseworkSubtree),
      onProgress: wantsStream ? (evt) => writeEvent({ type: 'stage', ...evt }) : null
    });

    if (wantsStream) {
      writeEvent({
        type: 'result',
        success: true,
        message: 'Drive file published as study material successfully.',
        material
      });
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }

    return res.status(201).json({
      success: true,
      message: 'Drive file published as study material successfully.',
      material
    });
  } catch (error) {
    console.error('[StudyMaterialRoutes] Publish from Drive failed:', error.message);
    const statusCode = error.statusCode || 500;
    const code = error.code || 'PUBLISH_FROM_DRIVE_FAILED';
    if (wantsStream && res.headersSent) {
      writeEvent({
        type: 'error',
        success: false,
        statusCode,
        code,
        error: error.message
      });
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }
    return res.status(statusCode).json({
      success: false,
      code,
      error: error.message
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
      error: error.message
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
      error: error.message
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
      error: error.message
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
      error: error.message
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
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { materialId } = req.params;
    const { fileBuffer, fileName, mimeType } = await studyMaterialService.getStudyMaterialFile({
      callerUid,
      materialId
    });

    res.setHeader('Content-Type', mimeType || 'application/pdf');
    res.setHeader('Content-Length', fileBuffer.length);
    const safeDownloadName = sanitizeHeaderFilename(fileName, 'study_material.pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeDownloadName}"; filename*=UTF-8''${encodeURIComponent(fileName || safeDownloadName)}`
    );
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');

    return res.send(fileBuffer);
  } catch (error) {
    console.error('[StudyMaterialRoutes] Download failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'DOWNLOAD_FAILED',
      error: error.message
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
      error: error.message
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
      error: error.message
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
      error: error.message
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
      error: error.message
    });
  }
});

export default studyMaterialRouter;
