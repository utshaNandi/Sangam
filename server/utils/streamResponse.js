/**
 * Safe Node.js HTTP streaming helper for authenticated Google Drive downloads (Batch 10.7B.1 / FD-002).
 *
 * Guarantees:
 * - True streaming with backpressure via `stream/promises` `pipeline()`.
 * - Client disconnect cancels upstream Drive stream via caller AbortController.
 * - Supports HTTP Range (`206 Partial Content` / `416 Range Not Satisfiable`).
 * - Private non-cacheable headers (`Cache-Control: private, no-cache, no-store, must-revalidate`).
 * - Never sends a second JSON error response after headers have already been flushed.
 */

import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sanitizeHeaderFilename } from './fileValidation.js';

const SAFE_RANGE_REGEX = /^bytes=(\d*-\d*)$/;

/**
 * Validates and normalizes an incoming HTTP `Range` header.
 * Returns `{ valid: true, header: string|null }` or `{ valid: false, header: null }`.
 */
export function parseClientRangeHeader(rawHeader) {
  if (rawHeader === undefined || rawHeader === null || String(rawHeader).trim() === '') {
    return { valid: true, header: null };
  }
  const trimmed = String(rawHeader).trim();
  const match = SAFE_RANGE_REGEX.exec(trimmed);
  if (!match) {
    return { valid: false, header: null };
  }
  const spec = match[1];
  if (!spec || spec === '-') {
    return { valid: false, header: null };
  }
  const [startStr, endStr] = spec.split('-');
  if (startStr !== '' && endStr !== '') {
    const start = Number(startStr);
    const end = Number(endStr);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
      return { valid: false, header: null };
    }
  } else if (startStr !== '') {
    const start = Number(startStr);
    if (!Number.isSafeInteger(start) || start < 0) {
      return { valid: false, header: null };
    }
  } else if (endStr !== '') {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { valid: false, header: null };
    }
  }
  return { valid: true, header: trimmed };
}

/**
 * Converts a Web ReadableStream, Node Readable, or Buffer into a Node Readable.
 */
export function toNodeReadable(body) {
  if (!body) return Readable.from([]);
  if (typeof body.pipe === 'function') return body;
  if (Buffer.isBuffer(body)) return Readable.from([body]);
  if (typeof body.getReader === 'function') return Readable.fromWeb(body);
  return Readable.from([Buffer.from(body)]);
}

/**
 * Streams a Drive download payload straight to an Express `res` object.
 * Supports optional `streamResult` (`{ stream, statusCode, contentType, contentLength, contentRange, acceptRanges }`)
 * or legacy fallback `fileBuffer`.
 */
export async function streamDriveResponse({
  res,
  streamResult = null,
  fileBuffer = null,
  fileName = 'document.pdf',
  mimeType = 'application/pdf',
  disposition = 'attachment',
  fallbackName = 'document.pdf',
  abortController = null
}) {
  const resolvedMime = (streamResult?.contentType || mimeType || 'application/octet-stream');
  const safeName = sanitizeHeaderFilename(fileName, fallbackName);
  const safeDisposition = disposition === 'inline' ? 'inline' : 'attachment';

  const statusCode = streamResult?.statusCode === 206 ? 206 : 200;
  res.status(statusCode);
  res.setHeader('Content-Type', resolvedMime);
  res.setHeader('Accept-Ranges', streamResult?.acceptRanges || 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Disposition',
    `${safeDisposition}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(fileName || safeName)}`
  );
  res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');

  if (streamResult?.contentRange) {
    res.setHeader('Content-Range', streamResult.contentRange);
  }
  const declaredLen = streamResult?.contentLength !== undefined && streamResult?.contentLength !== null
    ? Number(streamResult.contentLength)
    : (fileBuffer ? fileBuffer.length : null);
  if (Number.isFinite(declaredLen) && declaredLen >= 0) {
    res.setHeader('Content-Length', String(declaredLen));
  }

  const nodeStream = streamResult?.stream
    ? toNodeReadable(streamResult.stream)
    : Readable.from(fileBuffer ? [fileBuffer] : []);

  const onClientClose = () => {
    if (!res.writableEnded) {
      if (abortController && !abortController.signal.aborted) {
        abortController.abort();
      }
      if (typeof nodeStream.destroy === 'function' && !nodeStream.destroyed) {
        nodeStream.destroy();
      }
    }
  };
  // Listen on `res` close (NOT `req` close): on HTTP GET requests Node emits `req` close
  // once the request stream finishes, before large streaming responses finish draining.
  if (res && typeof res.once === 'function') {
    res.once('close', onClientClose);
  }

  try {
    await pipeline(nodeStream, res);
  } catch (err) {
    // Client aborted mid-transfer or upstream broke after headers were sent.
    // NEVER attempt to send a JSON response once headers are flushed.
    if (!res.headersSent) {
      throw err;
    }
    if (err?.code !== 'ERR_STREAM_PREMATURE_CLOSE' && err?.name !== 'AbortError') {
      console.error('[StreamResponse] Upstream stream failed after headers sent:', err?.code || err?.name || 'STREAM_ERROR');
    }
    if (!res.destroyed && !res.writableEnded) {
      res.destroy();
    }
  } finally {
    if (res && typeof res.removeListener === 'function') {
      res.removeListener('close', onClientClose);
    }
  }
}

export default {
  parseClientRangeHeader,
  toNodeReadable,
  streamDriveResponse
};
