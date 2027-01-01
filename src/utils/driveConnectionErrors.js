/**
 * Centralized, sanitized Google Drive connection status & error mapper (FD-014b).
 * Never leaks stack traces, tokens, session URIs, or private Drive identifiers.
 */

const ERROR_CATALOG = Object.freeze({
  SANGAM_AUTH_EXPIRED: 'Your Sangam session expired. Please sign in again.',
  UNAUTHORIZED: 'Your Sangam session expired. Please sign in again.',
  GOOGLE_AUTH_REVOKED: 'Google Drive authorization expired or was revoked. Please reconnect in Settings.',
  ACCESS_DENIED: 'Google Drive authorization was denied. You can try connecting again anytime.',
  OAUTH_ACCESS_DENIED: 'Google Drive authorization was denied. You can try connecting again anytime.',
  OAUTH_PROVIDER_ERROR: 'Google Drive authorization could not be completed by Google. Please try again.',
  OAUTH_EXCHANGE_FAILED: 'Google Drive connection could not be finalized. Please try reconnecting.',
  OAUTH_CANCELLED: 'Google Drive authorization was cancelled before completing.',
  TOKEN_REFRESH_IN_PROGRESS: 'Google Drive is refreshing your connection. Please retry in a moment.',
  GOOGLE_ACCOUNT_MISMATCH: 'A different Google account was selected. Please reconnect using your previously linked Google account.',
  MISSING_GOOGLE_ACCOUNT_ID: 'Google did not return a verified account identity. Please try reconnecting.',
  DRIVE_NOT_CONNECTED: 'Google Drive is not connected. Connect your account in Settings to continue.',
  MISSING_INSTITUTION: 'Your account is missing an institutional assignment. Contact your Director.',
  ACCOUNT_INACTIVE: 'Your account is inactive or pending approval. Contact your Director.',
  FORBIDDEN_SUBJECT: 'You are not authorized to access this subject folder.',
  FOLDER_NOT_FOUND: 'The coursework folder could not be found in Google Drive.',
  DRIVE_ACCESS_DENIED: 'Access to this Google Drive resource is currently unavailable.',
  DRIVE_TEMPORARY_ERROR: 'Google Drive is temporarily unavailable. Please try again shortly.',
  NETWORK_ERROR: 'Network interruption while contacting the server. Check your connection and retry.',
  SERVER_UNAVAILABLE: 'Unable to reach the Sangam backend server. Please try again shortly.',
  TIMEOUT: 'The server request timed out. Please try again.',
  QUOTA_EXCEEDED: 'Google Drive API rate limit reached. Please wait a moment and retry.',
  INSUFFICIENT_STORAGE: 'Your Google Drive storage is full. Free up space and retry.',
  PRIVATE_FOLDER_SHARED_EXTERNALLY: 'Your submission folder has external sharing enabled. Remove public sharing to protect student privacy.',
  PRIVATE_FOLDER_UNVERIFIED: 'Could not verify submission folder privacy right now. Please retry shortly.',
  UPLOAD_SESSION_EXPIRED: 'Your upload session expired. Please start the upload again.',
  FILE_TOO_LARGE: 'This file exceeds the maximum allowed size limit (50 MB).',
  UPLOAD_CANCELLED: 'Upload was cancelled.',
  FILE_NOT_FOUND: 'This file is currently unavailable in Google Drive.'
});

export function mapDriveConnectionError(input, fallbackStatus = 0) {
  if (!input) {
    return { code: 'UNKNOWN', message: 'Google Drive request could not be completed. Please try again.' };
  }
  const rawCode = typeof input === 'string'
    ? input.trim()
    : String(input.code || input.errorCode || '').trim();
  const status = Number(typeof input === 'object' ? (input.statusCode || input.status || fallbackStatus) : fallbackStatus) || 0;
  const upper = rawCode.toUpperCase();

  if (ERROR_CATALOG[upper]) {
    return { code: upper, message: ERROR_CATALOG[upper] };
  }
  const lowerText = typeof input === 'string' ? input.toLowerCase() : String(input.message || '').toLowerCase();
  if (upper === 'ACCESS_DENIED' || lowerText.includes('access_denied') || lowerText.includes('denied')) {
    return { code: 'ACCESS_DENIED', message: ERROR_CATALOG.ACCESS_DENIED };
  }
  if (lowerText.includes('cancel')) {
    return { code: 'OAUTH_CANCELLED', message: ERROR_CATALOG.OAUTH_CANCELLED };
  }
  if (lowerText.includes('different google account') || lowerText.includes('mismatch')) {
    return { code: 'GOOGLE_ACCOUNT_MISMATCH', message: ERROR_CATALOG.GOOGLE_ACCOUNT_MISMATCH };
  }
  if (lowerText.includes('quota') || lowerText.includes('rate limit') || status === 429) {
    return { code: 'QUOTA_EXCEEDED', message: ERROR_CATALOG.QUOTA_EXCEEDED };
  }
  if (lowerText.includes('storage') && lowerText.includes('full')) {
    return { code: 'INSUFFICIENT_STORAGE', message: ERROR_CATALOG.INSUFFICIENT_STORAGE };
  }
  if (lowerText.includes('timeout') || lowerText.includes('timed out') || status === 504) {
    return { code: 'TIMEOUT', message: ERROR_CATALOG.TIMEOUT };
  }
  if (lowerText.includes('network') || lowerText.includes('failed to fetch')) {
    return { code: 'NETWORK_ERROR', message: ERROR_CATALOG.NETWORK_ERROR };
  }
  if (status === 424) {
    return { code: 'DRIVE_NOT_CONNECTED', message: ERROR_CATALOG.DRIVE_NOT_CONNECTED };
  }
  if (status === 401 && upper.includes('GOOGLE')) {
    return { code: 'GOOGLE_AUTH_REVOKED', message: ERROR_CATALOG.GOOGLE_AUTH_REVOKED };
  }
  if (status === 401) {
    return { code: 'SANGAM_AUTH_EXPIRED', message: ERROR_CATALOG.SANGAM_AUTH_EXPIRED };
  }
  if (status >= 500) {
    return { code: 'DRIVE_TEMPORARY_ERROR', message: ERROR_CATALOG.DRIVE_TEMPORARY_ERROR };
  }
  return {
    code: upper || 'DRIVE_REQUEST_FAILED',
    message: 'Google Drive request could not be completed. Please try again.'
  };
}

/**
 * Normalizes backend `/api/storage/status` response into one of 5 authoritative states:
 * - 'connected'
 * - 'connected_pending' (connected, folder provisioning deferred/pending)
 * - 'reauth_required'
 * - 'temporarily_unavailable'
 * - 'disconnected'
 */
export function normalizeStorageConnectionState(data, errorObj = null) {
  if (errorObj) {
    const mapped = mapDriveConnectionError(errorObj);
    if (mapped.code === 'GOOGLE_AUTH_REVOKED') {
      return { state: 'reauth_required', label: 'Reauthorization Required', isConnected: false, message: mapped.message };
    }
    return { state: 'temporarily_unavailable', label: 'Temporarily Unavailable', isConnected: false, message: mapped.message };
  }
  if (!data || typeof data !== 'object') {
    return { state: 'disconnected', label: 'Not Connected', isConnected: false, message: null };
  }
  const st = String(data.status || '').toLowerCase();
  if (st === 'error' || st === 'revoked' || st === 'reauth_required' || data.reauthRequired === true) {
    const mapped = data.lastError ? mapDriveConnectionError(data.lastError) : mapDriveConnectionError('GOOGLE_AUTH_REVOKED');
    return { state: 'reauth_required', label: 'Reauthorization Required', isConnected: false, message: mapped.message };
  }
  if (data.connected === true) {
    if (data.folderProvisioningPending === true || st === 'provisioning_pending') {
      return { state: 'connected_pending', label: 'Connected — Setup Pending', isConnected: true, message: null };
    }
    return { state: 'connected', label: 'Connected', isConnected: true, message: null };
  }
  return { state: 'disconnected', label: 'Not Connected', isConnected: false, message: null };
}

export default {
  mapDriveConnectionError,
  normalizeStorageConnectionState
};
