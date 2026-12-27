export const ALLOWED_ANNOUNCEMENT_ATTACHMENT_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export const MAX_ANNOUNCEMENT_ATTACHMENT_BYTES = 15 * 1024 * 1024; // 15 MB per file (Drive-backed)
export const MAX_ANNOUNCEMENT_ATTACHMENTS = 10;

export function formatFileSize(bytes) {
  if (typeof bytes === 'string') return bytes;
  if (!bytes || Number.isNaN(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

function stripControlCharsAndTrim(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let cleaned = '';
  for (let i = 0; i < rawUrl.length; i++) {
    const code = rawUrl.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) cleaned += rawUrl[i];
  }
  return cleaned.trim();
}

export function isSafeAttachmentUrl(rawUrl) {
  const cleaned = stripControlCharsAndTrim(rawUrl);
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();
  if (lower.startsWith('https://')) return true;
  if (lower.startsWith('http://localhost') || lower.startsWith('http://127.0.0.1')) return true;
  if (lower.startsWith('blob:') || lower.startsWith('/')) return !lower.startsWith('//');
  if (lower.startsWith('data:')) {
    return /^data:(image\/(png|jpeg|webp)|application\/pdf);base64,[A-Za-z0-9+/=\s]+$/i.test(cleaned);
  }
  return false;
}

export function isProtectedApiAttachmentUrl(rawUrl) {
  const cleaned = stripControlCharsAndTrim(rawUrl);
  if (!cleaned) return false;
  return /(?:^|\/)api\/announcements\/[^/]+\/attachments\/[^/]+\/(?:download|file)(?:[?#].*)?$/i.test(
    cleaned
  );
}

export function getAttachmentPreviewKind(att) {
  if (!att) return 'unsupported';
  const mime = (att.type || '').toLowerCase();
  const name = (att.name || '').toLowerCase();
  const url = (att.url || '').toLowerCase();

  if (!isSafeAttachmentUrl(att.url)) return 'unsupported';
  if (mime === 'image/svg+xml' || /\.svgz?$/i.test(name) || url.startsWith('data:image/svg+xml')) {
    return 'unsupported';
  }

  if (
    mime === 'image/png' ||
    mime === 'image/jpeg' ||
    mime === 'image/webp' ||
    url.startsWith('data:image/png') ||
    url.startsWith('data:image/jpeg') ||
    url.startsWith('data:image/webp') ||
    /\.(png|jpe?g|webp)$/i.test(name) ||
    /\.(png|jpe?g|webp)(\?.*)?$/i.test(url)
  ) {
    return 'image';
  }

  if (
    mime === 'application/pdf' ||
    url.startsWith('data:application/pdf') ||
    /\.pdf$/i.test(name) ||
    /\.pdf(\?.*)?$/i.test(url)
  ) {
    return 'pdf';
  }

  return 'unsupported';
}

export function resolveAttachmentMime(file) {
  if (!file) return '';
  const explicit = String(file.type || '').toLowerCase().trim();
  if (explicit) return explicit;
  const lowerName = String(file.name || '').toLowerCase();
  if (lowerName.endsWith('.pdf')) return 'application/pdf';
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  return '';
}

export function validateSelectedAttachmentFiles(files, existingCount = 0) {
  const accepted = [];
  const rejectedMessages = [];
  let count = existingCount;

  for (const file of Array.from(files || [])) {
    if (count >= MAX_ANNOUNCEMENT_ATTACHMENTS) {
      rejectedMessages.push(`Maximum of ${MAX_ANNOUNCEMENT_ATTACHMENTS} attachments allowed.`);
      break;
    }
    const effectiveMime = resolveAttachmentMime(file);
    if (!ALLOWED_ANNOUNCEMENT_ATTACHMENT_MIMES.has(effectiveMime)) {
      rejectedMessages.push(
        `'${file.name}' rejected: only PDF, PNG, JPEG, and WebP files are supported.`
      );
      continue;
    }
    if (!file.size || file.size === 0) {
      rejectedMessages.push(`'${file.name}' rejected: file is empty.`);
      continue;
    }
    if (file.size > MAX_ANNOUNCEMENT_ATTACHMENT_BYTES) {
      rejectedMessages.push(`'${file.name}' exceeds the 15 MB attachment limit.`);
      continue;
    }
    accepted.push({ file, effectiveMime });
    count += 1;
  }

  return { accepted, rejectedMessages };
}

export function decodeDataUrlToBytes(dataUrl) {
  const cleaned = stripControlCharsAndTrim(dataUrl);
  const commaIdx = cleaned.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Malformed data URI.');
  }
  const base64 = cleaned.slice(commaIdx + 1).replace(/\s+/g, '');
  const binaryStr = atob(base64);
  const bytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  return bytes;
}

export function getCacheKeyForAttachmentUrl(url) {
  if (!url || typeof url !== 'string') return '';
  if (url.length <= 256) return url;
  return `${url.length}:${url.slice(0, 64)}:${url.slice(-48)}`;
}

export function triggerBlobDownload(blob, fileName = 'document.pdf') {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName || 'document.pdf';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Ignore revoke errors
    }
  }, 1000);
}
