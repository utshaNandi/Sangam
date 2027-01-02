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
let activePickerSession = null;

function createPickerError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function loadExternalScript(src, timeoutMs = 15000) {
  if (scriptCache.has(src)) return scriptCache.get(src);
  const p = new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (existing.dataset?.loaded === 'true' || !existing.addEventListener) {
        resolve();
        return;
      }
      // Existing tag is still loading or failed previously; replace cleanly on failure
      const cleanupExisting = () => {
        if (timer) clearTimeout(timer);
      };
      const onLoad = () => {
        if (settled) return;
        settled = true;
        cleanupExisting();
        if (existing.dataset) existing.dataset.loaded = 'true';
        resolve();
      };
      const onErr = () => {
        if (settled) return;
        settled = true;
        cleanupExisting();
        scriptCache.delete(src);
        try { existing.remove(); } catch { /* ignore */ }
        reject(createPickerError('PICKER_SCRIPT_LOAD_FAILED', `Failed to load Google script: ${src}`));
      };
      existing.addEventListener('load', onLoad, { once: true });
      existing.addEventListener('error', onErr, { once: true });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        scriptCache.delete(src);
        try { existing.remove(); } catch { /* ignore */ }
        reject(createPickerError('PICKER_INIT_TIMEOUT', 'Timed out while loading Google Picker. Please check your connection and retry.'));
      }, timeoutMs);
      return;
    }

    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.defer = true;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      scriptCache.delete(src);
      try { s.remove(); } catch { /* ignore */ }
      reject(createPickerError('PICKER_INIT_TIMEOUT', 'Timed out while loading Google Picker. Please check your connection and retry.'));
    }, timeoutMs);
    s.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (s.dataset) s.dataset.loaded = 'true';
      resolve();
    };
    s.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      scriptCache.delete(src);
      try { s.remove(); } catch { /* ignore */ }
      reject(createPickerError('PICKER_SCRIPT_LOAD_FAILED', `Failed to load Google script: ${src}`));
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
 *
 * Lifecycle guarantees:
 * - Prevents duplicate concurrent Picker instances (`PICKER_ALREADY_OPEN`).
 * - Applies `initTimeoutMs` strictly to script/library loading and `authTimeoutMs`
 *   strictly to OAuth authorization — NEVER times out a user actively browsing Picker.
 * - Invokes `onPickerShown` immediately before `picker.setVisible(true)` so any
 *   loading overlay is dismissed automatically before the Picker dialog appears.
 * - Ignores stale callbacks after settlement, timeout, or cancellation.
 */
export async function openOfficialGooglePicker(config, options = {}) {
  const {
    onPickerShown = null,
    initTimeoutMs = 15000,
    authTimeoutMs = 60000,
    signal = null
  } = options || {};

  if (!config || config.isMockDemo || config.mode !== 'google_picker' || !config.configured) {
    throw createPickerError('PICKER_NOT_CONFIGURED', config?.message || 'Google Picker is not configured in this environment.');
  }
  if (signal?.aborted) {
    return { cancelled: true, files: [] };
  }
  if (activePickerSession) {
    throw createPickerError('PICKER_ALREADY_OPEN', 'Google Drive Picker is already open.');
  }

  const sessionToken = Symbol('google_picker_session');
  activePickerSession = sessionToken;
  let memoryAccessToken = null;
  let picker = null;
  let abortListener = null;

  try {
    await Promise.all([
      loadExternalScript('https://accounts.google.com/gsi/client', initTimeoutMs),
      loadExternalScript('https://apis.google.com/js/api.js', initTimeoutMs)
    ]);

    if (signal?.aborted) {
      return { cancelled: true, files: [] };
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(createPickerError('PICKER_INIT_TIMEOUT', 'Google Picker took too long to initialize. Please retry.'));
      }, initTimeoutMs);

      try {
        if (!window.gapi || typeof window.gapi.load !== 'function') {
          settled = true;
          clearTimeout(timer);
          reject(createPickerError('PICKER_INIT_FAILED', 'Google Picker library did not load properly. Please retry.'));
          return;
        }
        window.gapi.load('picker', {
          callback: () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          },
          onerror: () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(createPickerError('PICKER_INIT_FAILED', 'Google Picker library failed to initialize.'));
          }
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(createPickerError('PICKER_INIT_FAILED', err?.message || 'Google Picker library failed to initialize.'));
        }
      }
    });

    if (signal?.aborted) {
      return { cancelled: true, files: [] };
    }

    // Short-lived browser access token kept strictly in closure memory (cleared on close).
    // Preserves the exact `drive.file` scope; falls back once to interactive `select_account`
    // if silent auth fails with a recoverable GIS interaction error (e.g. strict browser cookie rules).
    const requestBrowserToken = (promptMode) => new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(createPickerError('PICKER_AUTH_TIMEOUT', 'Google authorization timed out. Allow popups and third-party cookies for Google Picker, then retry.'));
      }, authTimeoutMs);

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      try {
        const oauth2 = window.google?.accounts?.oauth2;
        if (!oauth2 || typeof oauth2.initTokenClient !== 'function') {
          finishReject(createPickerError('PICKER_AUTH_FAILED', 'Google Identity Services did not initialize. Please retry.'));
          return;
        }
        const tokenClient = oauth2.initTokenClient({
          client_id: config.clientId,
          scope: 'https://www.googleapis.com/auth/drive.file',
          login_hint: config.expectedAccountEmail || undefined,
          callback: (resp) => {
            if (settled) return;
            if (resp?.error) {
              const err = createPickerError('PICKER_AUTH_FAILED', resp.error_description || resp.error || 'Google authorization was cancelled.');
              err.gisError = String(resp.error || '').toLowerCase();
              finishReject(err);
              return;
            }
            if (!resp?.access_token) {
              finishReject(createPickerError('PICKER_AUTH_FAILED', 'Google authorization did not return an access token.'));
              return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(resp.access_token);
          },
          error_callback: (err) => {
            finishReject(createPickerError('PICKER_AUTH_FAILED', err?.message || 'Google authorization popup could not complete.'));
          }
        });
        tokenClient.requestAccessToken({ prompt: promptMode });
      } catch (err) {
        finishReject(createPickerError('PICKER_AUTH_FAILED', err?.message || 'Google authorization could not start.'));
      }
    });

    const isRecoverableSilentAuthError = (err) => {
      const code = String(err?.gisError || '').toLowerCase();
      return (
        code === 'interaction_required' ||
        code === 'login_required' ||
        code === 'consent_required' ||
        code === 'immediate_failed'
      );
    };

    try {
      memoryAccessToken = await requestBrowserToken('');
    } catch (silentErr) {
      if (isRecoverableSilentAuthError(silentErr) && !signal?.aborted) {
        memoryAccessToken = await requestBrowserToken('select_account');
      } else {
        throw silentErr;
      }
    }

    if (signal?.aborted) {
      return { cancelled: true, files: [] };
    }

    // No timeout while user is actively browsing/choosing files inside Google Picker
    return await new Promise((resolve, reject) => {
      let settled = false;
      const settleResolve = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      if (signal) {
        abortListener = () => settleResolve({ cancelled: true, files: [] });
        signal.addEventListener('abort', abortListener, { once: true });
      }

      try {
        const gp = window.google?.picker;
        if (!gp) {
          settleReject(createPickerError('PICKER_INIT_FAILED', 'Google Picker API is unavailable. Please retry.'));
          return;
        }
        const view = new gp.DocsView(gp.ViewId.DOCS)
          .setIncludeFolders(true)
          .setSelectFolderEnabled(false)
          .setMimeTypes('application/pdf');

        const builder = new gp.PickerBuilder()
          .setAppId(config.appId) // Numeric Cloud project number (required for drive.file)
          .setDeveloperKey(config.apiKey)
          .setOAuthToken(memoryAccessToken)
          .enableFeature(gp.Feature.MULTISELECT_ENABLED)
          .addView(view);

        // Bind exact page origin when supported (standard Google Picker iframe requirement; never wildcard)
        if (typeof window !== 'undefined' && window.location?.origin && typeof builder.setOrigin === 'function') {
          builder.setOrigin(window.location.origin);
        }

        picker = builder
          .setCallback((data) => {
            if (settled) return;
            const action = data?.[gp.Response.ACTION];
            if (action === gp.Action.PICKED) {
              const docs = data?.[gp.Response.DOCUMENTS] || [];
              settleResolve({
                cancelled: false,
                files: docs.map((d) => ({
                  id: d[gp.Document.ID],
                  name: d[gp.Document.NAME] || 'Document.pdf',
                  mimeType: d[gp.Document.MIME_TYPE] || 'application/pdf',
                  size: Number(d[gp.Document.SIZE_BYTES] || 0)
                }))
              });
            } else if (action === gp.Action.CANCEL) {
              settleResolve({ cancelled: true, files: [] });
            }
          })
          .build();

        // Dismiss the Sangam loading overlay immediately before showing the official Picker
        if (typeof onPickerShown === 'function') {
          try { onPickerShown(); } catch { /* ignore listener errors */ }
        }
        picker.setVisible(true);
      } catch (err) {
        const rawMsg = String(err?.message || '');
        const isKeyOrOriginIssue = /developer key|api key|origin|invalid/i.test(rawMsg);
        const safeMsg = isKeyOrOriginIssue
          ? 'Google Drive Picker could not verify this browser origin. If you are using Brave with Shields enabled or strict privacy blocking, allow Shields/third-party cookies for this site and Google Drive, or upload the PDF directly from your computer.'
          : (rawMsg || 'Could not display Google Drive Picker.');
        settleReject(createPickerError('PICKER_OPEN_FAILED', safeMsg));
      }
    });
  } finally {
    if (signal && abortListener) {
      try { signal.removeEventListener('abort', abortListener); } catch { /* ignore */ }
    }
    if (picker && typeof picker.dispose === 'function') {
      try { picker.dispose(); } catch { /* ignore */ }
    }
    memoryAccessToken = null;
    if (activePickerSession === sessionToken) {
      activePickerSession = null;
    }
  }
}
