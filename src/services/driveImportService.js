import { auth } from '../firebase/config.js';

function getApiBaseUrl() {
  if (import.meta.env.PROD) return '';
  return (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');
}

async function getAuthHeaders(extra = {}) {
  const user = auth?.currentUser;
  if (!user) {
    throw new Error('Authentication required. Please sign in again.');
  }
  const token = await user.getIdToken(false);
  return {
    Authorization: `Bearer ${token}`,
    ...extra
  };
}

async function parseJsonOrThrow(res, fallbackMsg) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.success === false) {
    const err = new Error(data?.error || fallbackMsg);
    err.status = res.status;
    err.code = data?.code || `HTTP_${res.status}`;
    throw err;
  }
  return data;
}

export async function fetchDriveImportConfig() {
  const headers = await getAuthHeaders();
  const res = await fetch(`${getApiBaseUrl()}/api/drive/import/config`, {
    method: 'GET',
    headers
  });
  const data = await parseJsonOrThrow(res, 'Could not load Google Picker configuration.');
  return data.config;
}

export async function fetchMockPersonalDriveFiles() {
  const headers = await getAuthHeaders();
  const res = await fetch(`${getApiBaseUrl()}/api/drive/import/mock-personal-files`, {
    method: 'GET',
    headers
  });
  return await parseJsonOrThrow(res, 'Could not load simulated Personal Drive files.');
}

export async function validateDriveImportSelection({ sourceFileIds, destinationFolderId = null }) {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`${getApiBaseUrl()}/api/drive/import/validate`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sourceFileIds,
      destinationFolderId
    })
  });
  return await parseJsonOrThrow(res, 'Could not validate selected files.');
}

export async function copyDriveFileIntoCoursework({
  sourceFileId,
  destinationFolderId = null,
  operationId,
  conflictStrategy = 'suffix',
  expectedGoogleAccountId = null,
  expectedConnectionGeneration = null,
  signal = null
}) {
  const headers = await getAuthHeaders({
    'Content-Type': 'application/json',
    'x-operation-id': operationId
  });
  const res = await fetch(`${getApiBaseUrl()}/api/drive/import/copy`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sourceFileId,
      destinationFolderId,
      operationId,
      conflictStrategy,
      expectedGoogleAccountId,
      expectedConnectionGeneration
    }),
    ...(signal ? { signal } : {})
  });
  return await parseJsonOrThrow(res, 'Failed to import file from Google Drive.');
}

export function generateImportOperationId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `imp_${crypto.randomUUID()}`;
  }
  return `imp_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

// =========================================================================
// Official Google Picker + Google Identity Services (memory-only token!)
// NEVER loaded in offline demo mode; NEVER persists tokens to storage/URL.
// =========================================================================
const scriptCache = new Map();

function loadExternalScript(src) {
  if (scriptCache.has(src)) return scriptCache.get(src);
  const p = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      resolve();
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => {
      scriptCache.delete(src);
      reject(new Error(`Failed to load Google script: ${src}`));
    };
    document.head.appendChild(s);
  });
  scriptCache.set(src, p);
  return p;
}

/**
 * Opens the official Google Picker dialog using a short-lived, memory-only GIS
 * `drive.file` browser OAuth token. Never exposes backend refresh tokens or
 * client secrets, and never stores the browser access token persistently.
 */
export async function openOfficialGooglePicker(config) {
  if (!config || config.isMockDemo || config.mode !== 'google_picker' || !config.configured) {
    throw new Error(config?.message || 'Google Picker is not configured in this environment.');
  }
  await Promise.all([
    loadExternalScript('https://accounts.google.com/gsi/client'),
    loadExternalScript('https://apis.google.com/js/api.js')
  ]);
  await new Promise((resolve, reject) => {
    window.gapi.load('picker', { callback: resolve, onerror: () => reject(new Error('Google Picker library failed to initialize.')) });
  });

  // Short-lived browser access token kept strictly in closure memory (cleared on close)
  let memoryAccessToken = await new Promise((resolve, reject) => {
    const tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: config.clientId,
      scope: 'https://www.googleapis.com/auth/drive.file',
      hint: config.expectedAccountEmail || undefined,
      callback: (resp) => {
        if (resp?.error) {
          reject(new Error(resp.error_description || resp.error || 'Google authorization was cancelled.'));
          return;
        }
        resolve(resp.access_token);
      },
      error_callback: (err) => {
        reject(new Error(err?.message || 'Google authorization popup could not complete.'));
      }
    });
    tokenClient.requestAccessToken({ prompt: '' });
  });

  try {
    return await new Promise((resolve) => {
      const view = new window.google.picker.DocsView(window.google.picker.ViewId.DOCS)
        .setIncludeFolders(true)
        .setSelectFolderEnabled(false)
        .setMimeTypes('application/pdf');

      const picker = new window.google.picker.PickerBuilder()
        .setAppId(config.appId) // Numeric Cloud project number (required for drive.file)
        .setDeveloperKey(config.apiKey)
        .setOAuthToken(memoryAccessToken)
        .enableFeature(window.google.picker.Feature.MULTISELECT_ENABLED)
        .addView(view)
        .setCallback((data) => {
          const action = data?.[window.google.picker.Response.ACTION];
          if (action === window.google.picker.Action.PICKED) {
            const docs = data?.[window.google.picker.Response.DOCUMENTS] || [];
            resolve({
              cancelled: false,
              files: docs.map((d) => ({
                id: d[window.google.picker.Document.ID],
                name: d[window.google.picker.Document.NAME] || 'Document.pdf',
                mimeType: d[window.google.picker.Document.MIME_TYPE] || 'application/pdf',
                size: Number(d[window.google.picker.Document.SIZE_BYTES] || 0)
              }))
            });
          } else if (action === window.google.picker.Action.CANCEL) {
            resolve({ cancelled: true, files: [] });
          }
        })
        .build();
      picker.setVisible(true);
    });
  } finally {
    memoryAccessToken = null;
  }
}
