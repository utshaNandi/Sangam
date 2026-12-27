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

const announcementMulter = multer({
  dest: ANNOUNCEMENTS_TEMP_DIR,
  limits: {
    fileSize: MAX_ANNOUNCEMENT_UPLOAD_FILE_BYTES,
    files: MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT
  }
});

/**
 * Conditionally parses multipart/form-data when files are uploaded with an announcement.
 * Leaves standard application/json requests untouched for full backward compatibility.
 */
function handleOptionalAnnouncementUpload(req, res, next) {
  if (!req.is('multipart/form-data')) {
    return next();
  }
  announcementMulter.array('files', MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT)(req, res, (err) => {
    if (err) {
      cleanupTempFiles(...(Array.isArray(req.files) ? req.files : []));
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
 * POST /api/announcements
 * Creates a new official announcement.
 *
 * Enforces server-side authorization:
 * - Director: may publish institution-wide, department-wide, department+year, or section announcements within their authorized institution.
 * - Teacher: may publish ONLY to sections listed in their active authorized teacher_allocations.
 * - Student: strictly forbidden from publishing official announcements (403).
 * - Inactive or pending accounts are blocked (403).
 */
router.post('/', verifyFirebaseToken, handleOptionalAnnouncementUpload, async (req, res) => {
  const uploadedFiles = Array.isArray(req.files) ? req.files : [];
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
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

    let serverUploadedAttachments = [];
    if (uploadedFiles.length > 0) {
      const existingList = Array.isArray(parsedAttachments) ? parsedAttachments : [];
      const existingInlineBytes = existingList.reduce((sum, item) => {
        const u = typeof item?.url === 'string' ? item.url.trim() : '';
        if (u.toLowerCase().startsWith('data:')) {
          const comma = u.indexOf(',');
          if (comma !== -1) {
            const b64 = u.slice(comma + 1).replace(/\s+/g, '');
            const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
            return sum + Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
          }
        }
        return sum;
      }, 0);
      serverUploadedAttachments = await announcementService.prepareUploadedAttachments({
        callerUid,
        files: uploadedFiles,
        existingInlineBytes,
        existingCount: existingList.length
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
      serverUploadedAttachments
    });

    return res.status(201).json({
      success: true,
      message: 'Announcement published successfully.',
      announcement
    });
  } catch (error) {
    console.error('[AnnouncementRoutes] Publish failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'ANNOUNCEMENT_PUBLISH_FAILED',
      error: error.message
    });
  } finally {
    cleanupTempFiles(...uploadedFiles);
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
    console.error('[AnnouncementRoutes] Fetch failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'ANNOUNCEMENT_FETCH_FAILED',
      error: error.message
    });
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
    console.error('[AnnouncementRoutes] Fetch dashboard announcements failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'ANNOUNCEMENT_FETCH_FAILED',
      error: error.message
    });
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
    console.error('[AnnouncementRoutes] Attachment download failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'ATTACHMENT_DOWNLOAD_FAILED',
      error: error.message
    });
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
    console.error('[AnnouncementRoutes] Fetch by ID failed:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'ANNOUNCEMENT_FETCH_FAILED',
      error: error.message
    });
  }
});

export default router;
