import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { verifyFirebaseToken } from '../middleware/authMiddleware.js';
import {
  announcementService,
  MAX_ANNOUNCEMENT_UPLOAD_FILE_BYTES,
  MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT
} from '../services/announcementService.js';
import {
  ALLOWED_ANNOUNCEMENT_INLINE_MIMES,
  cleanupTempFiles,
  sanitizeHeaderFilename
} from '../utils/fileValidation.js';

export const announcementRouter = express.Router();
const router = announcementRouter;

const ANNOUNCEMENTS_TEMP_DIR = process.env.VERCEL
  ? path.join(os.tmpdir(), 'uploads', 'announcements')
  : path.join(process.cwd(), 'uploads', 'announcements');

try {
  if (!fs.existsSync(ANNOUNCEMENTS_TEMP_DIR)) {
    fs.mkdirSync(ANNOUNCEMENTS_TEMP_DIR, { recursive: true });
  }
} catch {
  // Gracefully handle read-only environments
}

export const MAX_ANNOUNCEMENT_MULTIPART_FIELDS = 20;
export const MAX_ANNOUNCEMENT_MULTIPART_FIELD_BYTES = 1024 * 1024; // 1 MB (accommodates transitional inline JSON payloads)
export const MAX_ANNOUNCEMENT_MULTIPART_PARTS = MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT + MAX_ANNOUNCEMENT_MULTIPART_FIELDS;

const announcementStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, ANNOUNCEMENTS_TEMP_DIR);
  },
  filename: (req, _file, cb) => {
    const fname = crypto.randomBytes(16).toString('hex');
    if (req?._announcementTempFilePaths instanceof Set) {
      req._announcementTempFilePaths.add(path.join(ANNOUNCEMENTS_TEMP_DIR, fname));
    }
    cb(null, fname);
  }
});

const announcementMulter = multer({
  storage: announcementStorage,
  limits: {
    fileSize: MAX_ANNOUNCEMENT_UPLOAD_FILE_BYTES,
    files: MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT,
    fields: MAX_ANNOUNCEMENT_MULTIPART_FIELDS,
    fieldSize: MAX_ANNOUNCEMENT_MULTIPART_FIELD_BYTES,
    parts: MAX_ANNOUNCEMENT_MULTIPART_PARTS
  }
});

/**
 * Pre-multer gate: enforces active account, dual-collection staff preauthorization,
 * valid institution, and non-student publishing role BEFORE multer buffers multipart files.
 */
async function requireActiveAnnouncementPublisher(req, res, next) {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Unauthorized: User identity could not be verified.'
      });
    }
    const profile = await announcementService.getValidatedUserProfile(callerUid);
    if (profile.role === 'student') {
      return res.status(403).json({
        success: false,
        code: 'STUDENT_CANNOT_PUBLISH',
        error: 'Forbidden: Students cannot publish official announcements.'
      });
    }
    if (!profile.institution) {
      return res.status(403).json({
        success: false,
        code: 'MISSING_INSTITUTION',
        error: 'Forbidden: User profile is not assigned to an authorized institution.'
      });
    }
    req.validatedPublisherProfile = profile;
    return next();
  } catch (error) {
    const statusCode = error?.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'ANNOUNCEMENT_AUTH_FAILED',
      error: statusCode >= 500 ? 'Unable to verify publishing authorization. Please try again.' : (error?.message || 'Forbidden.')
    });
  }
}

/**
 * Conditionally parses multipart/form-data when files are uploaded with an announcement.
 * Leaves standard application/json requests untouched for full backward compatibility.
 * Handles aborted requests and premature disconnects with idempotent, race-free temp cleanup.
 */
function handleOptionalAnnouncementUpload(req, res, next) {
  if (!req.is('multipart/form-data')) {
    return next();
  }

  req._announcementTempFilePaths = new Set();
  req._announcementUploadAborted = false;

  let responseFinished = false;
  let multerDone = false;
  let routeEntered = false;
  let cleanupRan = false;

  const cleanupAllTemp = () => {
    if (cleanupRan) return;
    cleanupRan = true;
    const files = Array.isArray(req.files) ? req.files : [];
    const tracked = req._announcementTempFilePaths ? [...req._announcementTempFilePaths] : [];
    cleanupTempFiles(...files, ...tracked);
  };
  req._cleanupAnnouncementTempFiles = cleanupAllTemp;
  req._markAnnouncementRouteEntered = () => {
    routeEntered = true;
  };

  const onFinish = () => {
    responseFinished = true;
  };
  const onAbortOrPrematureClose = () => {
    if (responseFinished) return;
    req._announcementUploadAborted = true;
    // Never unlink while multer write streams may still be open; defer until multer callback.
    if (multerDone && !routeEntered) {
      cleanupAllTemp();
    }
  };
  const onResClose = () => {
    if (!res.writableEnded && !responseFinished) {
      onAbortOrPrematureClose();
    }
  };

  res.once('finish', onFinish);
  req.once('aborted', onAbortOrPrematureClose);
  res.once('close', onResClose);

  announcementMulter.array('files', MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT)(req, res, (err) => {
    multerDone = true;
    if (err) {
      cleanupAllTemp();
      if (res.headersSent || req._announcementUploadAborted) {
        return;
      }
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          code: 'ATTACHMENT_TOO_LARGE',
          error: `Attachment exceeds maximum allowed size (${Math.round(MAX_ANNOUNCEMENT_UPLOAD_FILE_BYTES / (1024 * 1024))}MB).`
        });
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({
          success: false,
          code: 'TOO_MANY_ATTACHMENTS',
          error: `attachments cannot exceed ${MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT} files.`
        });
      }
      if (err.code === 'LIMIT_FIELD_VALUE') {
        return res.status(413).json({
          success: false,
          code: 'FIELD_TOO_LARGE',
          error: 'Announcement form field exceeds maximum allowed size.'
        });
      }
      if (err.code === 'LIMIT_FIELD_COUNT' || err.code === 'LIMIT_PART_COUNT') {
        return res.status(400).json({
          success: false,
          code: 'TOO_MANY_FORM_FIELDS',
          error: 'Announcement upload contains too many form fields or parts.'
        });
      }
      return res.status(400).json({
        success: false,
        code: 'UPLOAD_ERROR',
        error: 'Invalid file upload request.'
      });
    }

    if (req._announcementUploadAborted) {
      cleanupAllTemp();
      return;
    }

    next();
  });
}

function sendSanitizedAnnouncementError(res, error, fallbackCode, fallbackMessage) {
  const statusCode = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600
    ? error.statusCode
    : 500;
  return res.status(statusCode).json({
    success: false,
    code: error?.code || fallbackCode,
    error: statusCode >= 500 ? fallbackMessage : (error?.message || fallbackMessage)
  });
}

/**
 * POST /api/announcements
 * Creates a new official announcement.
 */
router.post('/', verifyFirebaseToken, requireActiveAnnouncementPublisher, handleOptionalAnnouncementUpload, async (req, res) => {
  if (typeof req._markAnnouncementRouteEntered === 'function') {
    req._markAnnouncementRouteEntered();
  }
  const uploadedFiles = Array.isArray(req.files) ? req.files : [];
  const createdDriveFiles = [];
  let createdDriveAccessToken = null;
  let persisted = false;
  try {
    if (req._announcementUploadAborted) {
      return;
    }
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const body = req.body || {};
    const {
      title,
      content,
      scopeType,
      department,
      year,
      section,
      priority,
      category
    } = body;

    let parsedAttachments = body.attachments;
    if (typeof parsedAttachments === 'string') {
      if (parsedAttachments.trim() === '') {
        parsedAttachments = [];
      } else {
        try {
          parsedAttachments = JSON.parse(parsedAttachments);
        } catch {
          return res.status(400).json({
            success: false,
            code: 'INVALID_ATTACHMENTS',
            error: 'attachments must be a valid JSON array.'
          });
        }
      }
    }

    // Validate body, attachments, institution, role, scope, and faculty allocation
    // BEFORE creating any Google Drive folders or uploading any files (Finding A).
    // Reuses WeakMap-verified profile from requireActiveAnnouncementPublisher to avoid redundant reads.
    const publishContext = await announcementService.validateAnnouncementPublishRequest({
      callerUid,
      title,
      content,
      scopeType,
      department,
      year,
      section,
      category,
      attachments: parsedAttachments,
      validatedProfile: req.validatedPublisherProfile
    });

    let serverUploadedAttachments = [];
    if (uploadedFiles.length > 0) {
      serverUploadedAttachments = await announcementService.prepareUploadedAttachments({
        callerUid,
        files: uploadedFiles,
        existingInlineBytes: publishContext.totalInlineDecodedBytes,
        existingCount: publishContext.sanitizedAttachments.length,
        publishContext,
        onDriveCreated: (item) => {
          if (item && item.createdInCurrentRequest === true && item.driveFileId && item.ownerUid === callerUid) {
            createdDriveAccessToken = item._accessToken || createdDriveAccessToken;
            createdDriveFiles.push({
              driveFileId: item.driveFileId,
              ownerUid: item.ownerUid,
              createdInCurrentRequest: true
            });
          }
        }
      });
    }

    const announcement = await announcementService.createAnnouncement({
      callerUid,
      title,
      content,
      scopeType,
      department,
      year,
      section,
      priority,
      category,
      attachments: parsedAttachments,
      serverUploadedAttachments,
      // Reuse server-validated context ONLY when no files were uploaded.
      // Multipart uploads always perform fresh authorization and allocation revalidation before persistence.
      prevalidatedContext: uploadedFiles.length === 0 ? publishContext : null
    });
    persisted = true;

    return res.status(201).json({
      success: true,
      message: 'Announcement published successfully.',
      announcement
    });
  } catch (error) {
    if (!persisted && createdDriveFiles.length > 0) {
      if (error?.driveCleanupAlreadyAttempted === true) {
        // Partial upload failure already attempted cleanup inside prepareUploadedAttachments.
      } else if (error?.persistenceAttempted === false) {
        await announcementService.cleanupUploadedDriveFiles({
          createdFiles: createdDriveFiles,
          accessToken: createdDriveAccessToken,
          ownerUid: req.userId
        });
      } else {
        console.warn('[AnnouncementRoutes] Skipping automatic Drive cleanup because persistence outcome is not confirmed pre-write.', {
          count: createdDriveFiles.length,
          code: error?.code || 'AMBIGUOUS_WRITE',
          persistenceAttempted: Boolean(error?.persistenceAttempted)
        });
      }
    }
    console.error('[AnnouncementRoutes] Publish failed:', error?.code || 'INTERNAL_ERROR');
    if (res.headersSent) {
      return;
    }
    return sendSanitizedAnnouncementError(res, error, 'ANNOUNCEMENT_PUBLISH_FAILED', 'Failed to publish announcement. Please try again.');
  } finally {
    if (typeof req._cleanupAnnouncementTempFiles === 'function') {
      req._cleanupAnnouncementTempFiles();
    } else {
      cleanupTempFiles(...uploadedFiles);
    }
  }
});

/**
 * GET /api/announcements
 * Retrieves announcements scoped for the authenticated user with pagination.
 *
 * Scoping rules:
 * - Student: restricted to their institution, department, year, and section, plus institution-wide and department-wide announcements.
 * - Teacher: scoped to their institution, department, and authorized sections, plus applicable institution-wide announcements.
 * - Director: scoped to all announcements within their authorized institution.
 *
 * Supports ?page=1&limit=50 query parameters (max limit: 100).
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

    const { page, limit, authorRole, authorRoles, department, year, section } = req.query;

    const result = await announcementService.getAnnouncementsForUser({
      callerUid,
      page,
      limit,
      authorRoles: authorRole || authorRoles,
      department,
      year,
      section
    });

    return res.json({
      success: true,
      ...result
    });
  } catch (error) {
    console.error('[AnnouncementRoutes] Fetch failed:', error?.code || 'INTERNAL_ERROR');
    return sendSanitizedAnnouncementError(res, error, 'ANNOUNCEMENT_FETCH_FAILED', 'Failed to load announcements. Please try again.');
  }
});

/**
 * GET /api/announcements/dashboard
 * Retrieves up to 4 Director and HOD announcements for the dashboard panel.
 * Strictly enforces server-side scoping and role filtering.
 */
router.get('/dashboard', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { limit = 4 } = req.query;
    const result = await announcementService.getDashboardAnnouncements({
      callerUid,
      limit: parseInt(limit, 10) || 4
    });

    return res.json({
      success: true,
      ...result
    });
  } catch (error) {
    console.error('[AnnouncementRoutes] Fetch dashboard announcements failed:', error?.code || 'INTERNAL_ERROR');
    return sendSanitizedAnnouncementError(res, error, 'ANNOUNCEMENT_FETCH_FAILED', 'Failed to load announcements. Please try again.');
  }
});

/**
 * GET /api/announcements/:id/attachments/:attachmentId/download
 * GET /api/announcements/:id/attachments/:attachmentId/file
 * Streams an authorized announcement attachment without exposing Drive credentials.
 * Supports ?inline=1 strictly for safe allowlisted preview MIME types (PDF, PNG, JPEG, WebP).
 */
async function handleDownloadAnnouncementAttachment(req, res) {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { id, attachmentId } = req.params;
    const result = await announcementService.getAnnouncementAttachment({
      announcementId: id,
      attachmentId,
      callerUid
    });

    if (result.redirectUrl) {
      return res.redirect(302, result.redirectUrl);
    }

    const mimeType = String(result.mimeType || 'application/octet-stream').toLowerCase();
    const wantsInline = req.query.inline === '1' || req.query.inline === 'true';
    const dispositionType = wantsInline && ALLOWED_ANNOUNCEMENT_INLINE_MIMES.has(mimeType)
      ? 'inline'
      : 'attachment';
    const safeName = sanitizeHeaderFilename(result.fileName, 'document.pdf');

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', result.fileBuffer.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `${dispositionType}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(result.fileName || safeName)}`
    );
    res.setHeader('Cache-Control', 'private, max-age=300');

    return res.send(result.fileBuffer);
  } catch (error) {
    console.error('[AnnouncementRoutes] Attachment download failed:', error?.code || 'INTERNAL_ERROR');
    return sendSanitizedAnnouncementError(res, error, 'ATTACHMENT_DOWNLOAD_FAILED', 'Failed to retrieve attachment. Please try again.');
  }
}

router.get('/:id/attachments/:attachmentId/download', verifyFirebaseToken, handleDownloadAnnouncementAttachment);
router.get('/:id/attachments/:attachmentId/file', verifyFirebaseToken, handleDownloadAnnouncementAttachment);

/**
 * GET /api/announcements/:id
 * Retrieves a single announcement by ID if caller has scoped read permission.
 */
router.get('/:id', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    const { id } = req.params;

    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const announcement = await announcementService.getAnnouncementById({
      announcementId: id,
      callerUid
    });

    return res.json({
      success: true,
      announcement
    });
  } catch (error) {
    console.error('[AnnouncementRoutes] Fetch by ID failed:', error?.code || 'INTERNAL_ERROR');
    return sendSanitizedAnnouncementError(res, error, 'ANNOUNCEMENT_FETCH_FAILED', 'Failed to load announcement. Please try again.');
  }
});

export default router;
