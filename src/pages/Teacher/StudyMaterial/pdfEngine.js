import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { isImageFile, isPdfFile } from './fileKind.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

function getPdfAssetUrl(subpath) {
  const base = new URL(import.meta.env.BASE_URL || '/', window.location.origin).href;
  return new URL(`pdf-assets/${subpath}`, base).href;
}

const MAX_CACHE_ENTRIES = 36;
const blobCache = new Map();
const pdfDocCache = new Map();
const pageDataUrlCache = new Map();
const pageCountCache = new Map();
let activeScope = '';

export function setPdfEngineScope(scope) {
  if (scope === activeScope) return;
  for (const docPromise of pdfDocCache.values()) {
    docPromise.then((doc) => doc?.destroy?.()).catch(() => {});
  }
  blobCache.clear();
  pdfDocCache.clear();
  pageDataUrlCache.clear();
  pageCountCache.clear();
  activeScope = scope;
}

export function evictCachedFile(fileId) {
  if (!fileId) return;
  blobCache.delete(fileId);
  const docPromise = pdfDocCache.get(fileId);
  if (docPromise) {
    docPromise.then((doc) => doc?.destroy?.()).catch(() => {});
    pdfDocCache.delete(fileId);
  }
  pageCountCache.delete(fileId);
  for (const k of Array.from(pageDataUrlCache.keys())) {
    if (k.startsWith(`${fileId}:`)) pageDataUrlCache.delete(k);
  }
}

function lruSet(map, key, val, max = MAX_CACHE_ENTRIES) {
  if (map.has(key)) map.delete(key);
  while (map.size >= max) {
    map.delete(map.keys().next().value);
  }
  map.set(key, val);
}

export async function loadFileBlob(file, repo) {
  if (!file) throw new Error('File unavailable.');
  if (file.localBlob instanceof Blob) return file.localBlob;
  const cacheKey = file.id;
  if (blobCache.has(cacheKey)) {
    return await blobCache.get(cacheKey);
  }
  const promise = repo.blob(file).catch((err) => {
    blobCache.delete(cacheKey);
    throw err;
  });
  blobCache.set(cacheKey, promise);
  return await promise;
}

export async function loadPdfDocument(file, repo) {
  const key = file.id;
  if (pdfDocCache.has(key)) {
    return await pdfDocCache.get(key);
  }
  const promise = (async () => {
    const blob = await loadFileBlob(file, repo);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const task = pdfjsLib.getDocument({
      data: bytes,
      isEvalSupported: false,
      useSystemFonts: true,
      standardFontDataUrl: getPdfAssetUrl('standard_fonts/'),
      cMapUrl: getPdfAssetUrl('cmaps/'),
      cMapPacked: true,
      wasmUrl: getPdfAssetUrl('wasm/'),
    });
    const doc = await task.promise;
    pageCountCache.set(key, doc.numPages);
    return doc;
  })().catch((err) => {
    pdfDocCache.delete(key);
    throw err;
  });
  pdfDocCache.set(key, promise);
  return await promise;
}

export function getCachedPageCount(fileId) {
  return pageCountCache.get(fileId) || null;
}

export async function renderPdfPageToCanvas(file, pageNumber, large, repo, signal) {
  const doc = await loadPdfDocument(file, repo);
  if (signal?.aborted) return null;
  const safeNum = Math.min(Math.max(1, pageNumber), doc.numPages);
  const p = await doc.getPage(safeNum);
  if (signal?.aborted) return null;
  const baseVp = p.getViewport({ scale: 1 });
  const targetSide = large ? 2150 : 850;
  const scale = targetSide / Math.max(baseVp.width, baseVp.height);
  const vp = p.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const renderTask = p.render({ canvasContext: canvas.getContext('2d'), viewport: vp });
  if (signal) {
    signal.addEventListener('abort', () => {
      try { renderTask.cancel(); } catch { /* ignore */ }
    }, { once: true });
  }
  await renderTask.promise;
  if (signal?.aborted) {
    canvas.width = canvas.height = 0;
    return null;
  }
  return { canvas, numPages: doc.numPages, page: safeNum };
}

export async function renderPdfThumbnailDataUrl(file, pageNumber, repo, signal) {
  const key = `${file.id}:${pageNumber}`;
  if (pageDataUrlCache.has(key)) {
    return {
      src: pageDataUrlCache.get(key),
      numPages: pageCountCache.get(file.id) || 1,
      page: pageNumber,
    };
  }
  const rendered = await renderPdfPageToCanvas(file, pageNumber, false, repo, signal);
  if (!rendered) return null;
  const src = rendered.canvas.toDataURL('image/webp', 0.92);
  rendered.canvas.width = rendered.canvas.height = 0;
  lruSet(pageDataUrlCache, key, src);
  return { src, numPages: rendered.numPages, page: rendered.page };
}

export function getPreviewKind(file) {
  if (isImageFile(file)) return 'image';
  if (isPdfFile(file)) return 'pdf';
  return 'other';
}

export function formatBytes(bytes) {
  if (bytes == null || !Number.isFinite(Number(bytes))) return '';
  const n = Number(bytes);
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${Math.ceil(n / 1024)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export function triggerBlobDownload(blob, fileName) {
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = fileName || 'document';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 30000);
}
