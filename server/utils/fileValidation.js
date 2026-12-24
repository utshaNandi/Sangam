import fs from 'node:fs';
import path from 'node:path';

export const ALLOWED_PDF_MIME_TYPES = new Set([
  'application/pdf',
  'application/x-pdf'
]);

export const ALLOWED_ANNOUNCEMENT_INLINE_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp'
]);

export const ALLOWED_STUDY_MATERIAL_TYPES = new Map([
  ['.pdf', new Set(['application/pdf', 'application/x-pdf'])],
  ['.png', new Set(['image/png'])],
  ['.jpg', new Set(['image/jpeg'])],
  ['.jpeg', new Set(['image/jpeg'])],
  ['.webp', new Set(['image/webp'])],
  ['.doc', new Set(['application/msword'])],
  ['.docx', new Set(['application/vnd.openxmlformats-officedocument.wordprocessingml.document'])],
  ['.ppt', new Set(['application/vnd.ms-powerpoint'])],
  ['.pptx', new Set(['application/vnd.openxmlformats-officedocument.presentationml.presentation'])],
  ['.xls', new Set(['application/vnd.ms-excel'])],
  ['.xlsx', new Set(['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'])],
  ['.txt', new Set(['text/plain'])]
]);

export const BLOCKED_DANGEROUS_EXTENSIONS = new Set([
  '.html', '.htm', '.xhtml', '.svg', '.svgz', '.js', '.mjs', '.cjs', '.ts',
  '.php', '.phtml', '.asp', '.aspx', '.jsp', '.exe', '.dll', '.msi', '.bat',
  '.cmd', '.ps1', '.sh', '.bash', '.com', '.scr', '.vbs', '.hta', '.jar'
]);

export const MAX_ANNOUNCEMENT_INLINE_BYTES = 500 * 1024; // 500 KB decoded
export const MAX_ANNOUNCEMENT_TOTAL_INLINE_BYTES = 700 * 1024; // 700 KB total decoded (fits inside 1 MB JSON + Firestore doc limit)
export const MAX_ANNOUNCEMENT_EXTERNAL_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB metadata cap for HTTPS URLs

/**
 * Strips ASCII control characters (0x00–0x1F, 0x7F) without using control-char regexes.
 */
function stripControlChars(raw) {
  let out = '';
  const str = String(raw || '');
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += str[i];
    }
  }
  return out;
}

/**
 * Strips path traversal segments, null bytes, and control characters from a filename.
 */
export function sanitizeFileName(rawName, fallback = 'document.pdf') {
  const base = path.basename(String(rawName || fallback));
  const cleaned = stripControlChars(base)
    .replace(/["\\/:*?<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 180);
}

/**
 * Sanitizes a filename for safe use in HTTP Content-Disposition headers.
 */
export function sanitizeHeaderFilename(rawName, fallback = 'document.pdf') {
  return sanitizeFileName(rawName, fallback).replace(/[^\x20-\x7e]/g, '_').replace(/["';]/g, '_');
}

/**
 * Detects whether a buffer starts with the PDF magic bytes (%PDF-).
 */
export function hasPdfMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) return false;
  return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

/**
 * Detects whether a buffer matches the expected magic bytes for an allowed MIME type.
 */
export function matchesMagicBytes(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  const mime = String(mimeType || '').toLowerCase().trim();

  if (mime === 'application/pdf' || mime === 'application/x-pdf') {
    return hasPdfMagicBytes(buffer);
  }
  if (mime === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }
  if (mime === 'image/jpeg') {
    return (
      buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff
    );
  }
  if (mime === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  // OOXML formats (.docx, .pptx, .xlsx) are ZIP containers (PK\x03\x04)
  if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ) {
    return (
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07) &&
      (buffer[3] === 0x04 || buffer[3] === 0x06 || buffer[3] === 0x08)
    );
  }
  // Legacy OLE2 Compound Binary formats (.doc, .ppt, .xls)
  if (
    mime === 'application/msword' ||
    mime === 'application/vnd.ms-powerpoint' ||
    mime === 'application/vnd.ms-excel'
  ) {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0xd0 &&
      buffer[1] === 0xcf &&
      buffer[2] === 0x11 &&
      buffer[3] === 0xe0 &&
      buffer[4] === 0xa1 &&
      buffer[5] === 0xb1 &&
      buffer[6] === 0x1a &&
      buffer[7] === 0xe1
    );
  }
  // Plain text: reject null bytes
  if (mime === 'text/plain') {
    return !buffer.includes(0x00);
  }

  return false;
}

/**
 * Safely unlinks one or more multer temp files (ignores missing files and errors).
 */
export function cleanupTempFiles(...files) {
  for (const file of files) {
    const filePath = typeof file === 'string' ? file : file?.path;
    if (!filePath) continue;
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (err) {
      console.warn('[FileValidation] Failed to clean up temp file:', filePath, err?.message || err);
    }
  }
}

/**
 * Reads the first `length` bytes of a file safely.
 */
async function readHeaderBytes(filePath, length = 16) {
  const fd = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fd.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fd.close();
  }
}

/**
 * Checks whether a PDF buffer is minimally well-formed (begins with %PDF- and has no executable HTML/script preamble).
 */
function createValidationError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Strictly validates a PDF upload (multer file object).
 * Requires ALL of:
 * - non-empty file within maxSizeBytes
 * - .pdf file extension (AND not a dangerous double extension check for executables at tail)
 * - allowed PDF MIME type (application/pdf or application/x-pdf)
 * - %PDF- magic bytes signature
 *
 * Returns sanitized metadata `{ originalFileName, mimeType, fileSize }`.
 */
export async function validatePdfFile(file, { maxSizeBytes = 15 * 1024 * 1024, label = 'document' } = {}) {
  if (!file || !file.path) {
    throw createValidationError(400, 'MISSING_FILE', `Missing file: PDF ${label} is required.`);
  }

  const size = Number(file.size || 0);
  if (!Number.isFinite(size) || size <= 0) {
    throw createValidationError(400, 'EMPTY_FILE', `File is empty (0 bytes). Uploaded ${label} must contain content.`);
  }

  if (size > maxSizeBytes) {
    throw createValidationError(
      413,
      'FILE_TOO_LARGE',
      `File size exceeds maximum allowed limit (${Math.round(maxSizeBytes / (1024 * 1024))}MB).`
    );
  }

  const safeName = sanitizeFileName(file.originalname || `${label}.pdf`, `${label}.pdf`);
  const ext = path.extname(safeName).toLowerCase();

  if (BLOCKED_DANGEROUS_EXTENSIONS.has(ext)) {
    throw createValidationError(400, 'INVALID_FILE_EXTENSION', `File type '${ext}' is strictly prohibited.`);
  }

  const mime = String(file.mimetype || '').toLowerCase().trim();
  if (!mime || !ALLOWED_PDF_MIME_TYPES.has(mime)) {
    throw createValidationError(
      400,
      'INVALID_MIME_TYPE',
      `Invalid file MIME type '${file.mimetype || 'unknown'}'. Only PDF documents are accepted.`
    );
  }

  if (ext !== '.pdf') {
    throw createValidationError(
      400,
      'INVALID_FILE_EXTENSION',
      `Invalid file extension '${ext || '(none)'}'. Only .pdf files are accepted.`
    );
  }

  let header;
  try {
    header = await readHeaderBytes(file.path, 16);
  } catch (readErr) {
    throw createValidationError(400, 'UNREADABLE_FILE', `Failed to read uploaded file signature: ${readErr.message}`);
  }

  if (!hasPdfMagicBytes(header)) {
    throw createValidationError(
      400,
      'INVALID_PDF_SIGNATURE',
      'Invalid PDF signature. The uploaded file does not begin with the %PDF- magic bytes.'
    );
  }

  return {
    originalFileName: safeName,
    mimeType: 'application/pdf',
    fileSize: size
  };
}

/**
 * Validates a PDF buffer directly (used by service-layer methods such as uploadToDriveSubjectFolder).
 * Strictly requires extension === '.pdf' AND allowed PDF MIME AND %PDF- magic bytes.
 */
export function validatePdfBuffer(fileBuffer, originalFileName, mimeType, { maxSizeBytes = 25 * 1024 * 1024 } = {}) {
  if (!fileBuffer || !Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
    throw createValidationError(400, 'INVALID_FILE', 'A valid, non-empty PDF file buffer is required.');
  }

  if (fileBuffer.length > maxSizeBytes) {
    throw createValidationError(
      413,
      'FILE_TOO_LARGE',
      `File size exceeds maximum allowed limit (${Math.round(maxSizeBytes / (1024 * 1024))}MB).`
    );
  }

  const safeName = sanitizeFileName(originalFileName || 'document.pdf', 'document.pdf');
  const ext = path.extname(safeName).toLowerCase();
  const normalizedMime = String(mimeType || '').toLowerCase().trim();

  if (ext !== '.pdf' || !ALLOWED_PDF_MIME_TYPES.has(normalizedMime)) {
    throw createValidationError(
      400,
      'INVALID_FILE_TYPE',
      'Only PDF documents (.pdf with application/pdf MIME type) are supported.'
    );
  }

  if (!hasPdfMagicBytes(fileBuffer)) {
    throw createValidationError(
      400,
      'INVALID_PDF_SIGNATURE',
      'Invalid PDF signature. The uploaded file does not begin with the %PDF- magic bytes.'
    );
  }

  return {
    originalFileName: safeName,
    mimeType: 'application/pdf',
    fileSize: fileBuffer.length
  };
}

/**
 * Strictly validates study material uploads (multer file object).
 * Requires extension on safe allowlist AND matching MIME type AND matching file signature.
 * Explicitly blocks executable, HTML, SVG, and script files.
 */
export async function validateStudyMaterialFile(file, { maxSizeBytes = 25 * 1024 * 1024 } = {}) {
  if (!file || !file.path) {
    throw createValidationError(400, 'MISSING_FILE', 'Missing file: Study material file is required.');
  }

  const size = Number(file.size || 0);
  if (!Number.isFinite(size) || size <= 0) {
    throw createValidationError(400, 'EMPTY_FILE', 'File is empty (0 bytes). Uploaded study material must contain content.');
  }

  if (size > maxSizeBytes) {
    throw createValidationError(
      413,
      'FILE_TOO_LARGE',
      `File size exceeds maximum allowed limit (${Math.round(maxSizeBytes / (1024 * 1024))}MB).`
    );
  }

  const safeName = sanitizeFileName(file.originalname || 'material.pdf', 'material.pdf');
  const ext = path.extname(safeName).toLowerCase();

  if (BLOCKED_DANGEROUS_EXTENSIONS.has(ext)) {
    throw createValidationError(400, 'INVALID_FILE_TYPE', `File type '${ext}' is strictly prohibited.`);
  }

  const allowedMimes = ALLOWED_STUDY_MATERIAL_TYPES.get(ext);
  if (!allowedMimes) {
    throw createValidationError(
      400,
      'UNSUPPORTED_FILE_TYPE',
      `Unsupported file extension '${ext || '(none)'}'. Allowed formats: PDF, PNG, JPG, WEBP, DOC/DOCX, PPT/PPTX, XLS/XLSX, TXT.`
    );
  }

  const mime = String(file.mimetype || '').toLowerCase().trim();
  if (!mime || !allowedMimes.has(mime)) {
    throw createValidationError(
      400,
      'INVALID_MIME_TYPE',
      `MIME type '${file.mimetype || 'unknown'}' does not match file extension '${ext}'.`
    );
  }

  // Read up to 4KB for text/plain null-byte check or header magic bytes
  const sampleLen = mime === 'text/plain' ? Math.min(size, 4096) : Math.min(size, 16);
  let sample;
  try {
    sample = await readHeaderBytes(file.path, sampleLen);
  } catch (readErr) {
    throw createValidationError(400, 'UNREADABLE_FILE', `Failed to read uploaded file content: ${readErr.message}`);
  }

  if (!matchesMagicBytes(sample, mime)) {
    throw createValidationError(
      400,
      'INVALID_FILE_SIGNATURE',
      `File content signature does not match declared type '${mime}'.`
    );
  }

  return {
    originalFileName: safeName,
    mimeType: mime === 'application/x-pdf' ? 'application/pdf' : mime,
    fileSize: size
  };
}

/**
 * Normalizes a URL string by stripping ASCII control characters and surrounding whitespace
 * to prevent scheme bypass tricks (e.g. "java\tscript:").
 */
function stripControlAndTrim(raw) {
  return stripControlChars(raw).trim();
}

/**
 * Validates an announcement attachment URL or inline data URI under the approved ADR-4 transitional policy:
 * - External URLs: strictly HTTPS only (http://localhost or http://127.0.0.1 permitted only outside production).
 * - Blocks javascript:, vbscript:, file:, blob:, data:text/html, data:image/svg+xml, etc.
 * - Inline data URIs: ONLY allowed for image/png, image/jpeg, image/webp, application/pdf with ;base64,
 *   strict base64 format check, decoded size <= 500 KB, and matching magic bytes.
 *
 * Returns `{ url, type, decodedBytes, isInline }`.
 */
export function validateAnnouncementAttachmentUrl(rawUrl, declaredType = '') {
  const cleaned = stripControlAndTrim(rawUrl);
  if (!cleaned) {
    return { url: '', type: String(declaredType || 'application/octet-stream').trim().toLowerCase(), decodedBytes: 0, isInline: false };
  }

  const lower = cleaned.toLowerCase();

  // Explicitly block dangerous schemes
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file:') ||
    lower.startsWith('blob:')
  ) {
    throw createValidationError(400, 'UNSAFE_ATTACHMENT_URL', 'Attachment URL scheme is not permitted.');
  }

  // Inline data: URI validation
  if (lower.startsWith('data:')) {
    const match = cleaned.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) {
      throw createValidationError(
        400,
        'INVALID_DATA_URI',
        'Inline attachments must be valid base64-encoded data URIs for approved image formats (PNG, JPEG, WebP) or PDF.'
      );
    }

    const mime = match[1].toLowerCase().trim();
    if (!ALLOWED_ANNOUNCEMENT_INLINE_MIMES.has(mime)) {
      throw createValidationError(
        400,
        'UNSUPPORTED_ATTACHMENT_TYPE',
        `Inline attachment MIME type '${mime}' is not permitted. Only PNG, JPEG, WebP, and PDF are allowed.`
      );
    }

    const rawBase64 = match[2].replace(/\s+/g, '');
    if (!rawBase64 || rawBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawBase64)) {
      throw createValidationError(400, 'MALFORMED_BASE64', 'Inline attachment contains malformed base64 content.');
    }

    // Approximate decoded size before allocating huge buffer
    const padding = rawBase64.endsWith('==') ? 2 : (rawBase64.endsWith('=') ? 1 : 0);
    const estimatedBytes = Math.floor((rawBase64.length * 3) / 4) - padding;
    if (estimatedBytes > MAX_ANNOUNCEMENT_INLINE_BYTES) {
      throw createValidationError(
        400,
        'ATTACHMENT_TOO_LARGE',
        `Inline attachment exceeds maximum allowed decoded size of 500 KB.`
      );
    }

    const decoded = Buffer.from(rawBase64, 'base64');
    if (decoded.length === 0) {
      throw createValidationError(400, 'EMPTY_ATTACHMENT', 'Inline attachment content is empty.');
    }
    if (decoded.length > MAX_ANNOUNCEMENT_INLINE_BYTES) {
      throw createValidationError(
        400,
        'ATTACHMENT_TOO_LARGE',
        `Inline attachment exceeds maximum allowed decoded size of 500 KB.`
      );
    }

    if (!matchesMagicBytes(decoded, mime)) {
      throw createValidationError(
        400,
        'INVALID_ATTACHMENT_SIGNATURE',
        `Inline attachment content does not match declared MIME type '${mime}'.`
      );
    }

    // Ensure canonical normalized data URI without whitespace
    return {
      url: `data:${mime};base64,${rawBase64}`,
      type: mime,
      decodedBytes: decoded.length,
      isInline: true
    };
  }

  // External URL validation — HTTPS only (allow localhost HTTP only outside production)
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw createValidationError(400, 'INVALID_ATTACHMENT_URL', 'Attachment URL is not a valid URL.');
  }

  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const isLocalHttp = !isProd && parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw createValidationError(
      400,
      'UNSAFE_ATTACHMENT_URL',
      'External attachment URLs must use HTTPS.'
    );
  }

  const normalizedMime = String(declaredType || 'application/octet-stream').trim().toLowerCase();
  if (normalizedMime === 'image/svg+xml' || normalizedMime === 'text/html' || normalizedMime === 'application/xhtml+xml') {
    throw createValidationError(
      400,
      'UNSUPPORTED_ATTACHMENT_TYPE',
      `Attachment MIME type '${normalizedMime}' is not permitted.`
    );
  }

  return {
    url: parsed.toString(),
    type: normalizedMime,
    decodedBytes: 0,
    isInline: false
  };
}

export default {
  ALLOWED_PDF_MIME_TYPES,
  ALLOWED_ANNOUNCEMENT_INLINE_MIMES,
  ALLOWED_STUDY_MATERIAL_TYPES,
  BLOCKED_DANGEROUS_EXTENSIONS,
  MAX_ANNOUNCEMENT_INLINE_BYTES,
  MAX_ANNOUNCEMENT_TOTAL_INLINE_BYTES,
  MAX_ANNOUNCEMENT_EXTERNAL_SIZE_BYTES,
  sanitizeFileName,
  sanitizeHeaderFilename,
  hasPdfMagicBytes,
  matchesMagicBytes,
  cleanupTempFiles,
  validatePdfFile,
  validatePdfBuffer,
  validateStudyMaterialFile,
  validateAnnouncementAttachmentUrl
};
