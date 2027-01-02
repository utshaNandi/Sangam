import { auth } from '../firebase/config.js';
import {
  MAX_UPLOAD_SIZE_BYTES,
  shouldUseChunkedUpload
} from './uploadLimits.js';
import { uploadFileChunked } from './chunkedUploadClient.js';
import { readResponseAsBlob } from './responseBlob.js';

export const MAX_STUDY_MATERIAL_FILE_SIZE = MAX_UPLOAD_SIZE_BYTES; // 50 MiB

/**
 * Returns the configured Express backend base URL.
 * - In production Vite builds, returns '' to ensure same-origin relative URLs on Vercel.
 * - In browser environments (both local development via Vite proxy and production), returns ''.
 * - In Node.js / test environments (where window is undefined), returns 'http://localhost:3001'.
 * - If VITE_API_BASE_URL is explicitly configured, it is honored.
 */
export function getApiBaseUrl() {
  const envUrl = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_BASE_URL);
  if (typeof envUrl === 'string' && envUrl.trim() !== '') {
    return envUrl.trim().replace(/\/$/, '');
  }
  if (typeof import.meta !== 'undefined' && import.meta.env?.PROD) {
    return '';
  }
  if (typeof window !== 'undefined') {
    return '';
  }
  return 'http://localhost:3001';
}

/**
 * Obtains a fresh Firebase ID token for the currently authenticated user.
 *
 * @returns {Promise<string>} Fresh Firebase Auth ID token.
 * @throws {Error} If user is not authenticated.
 */
export async function getAuthToken(forceRefresh = false) {
  let user = auth?.currentUser;

  if (!user && auth && typeof auth.onAuthStateChanged === 'function') {
    user = await new Promise((resolve) => {
      const unsubscribe = auth.onAuthStateChanged((u) => {
        if (typeof unsubscribe === 'function') unsubscribe();
        resolve(u);
      });
      setTimeout(() => resolve(null), 2500);
    });
  }

  if (!user) {
    throw new Error('You must be signed in to perform this action. Please refresh or sign in again.');
  }

  return await user.getIdToken(Boolean(forceRefresh));
}

/**
 * Parses error response payload and throws a structured Error.
 */
async function handleApiError(response, defaultMsg) {
  let errorData = null;
  try {
    errorData = await response.json();
  } catch {
    // Non-JSON response (e.g. HTML 404, 502/503 from reverse proxy)
  }

  let message = errorData?.error || errorData?.message;
  if (!message) {
    if (response.status === 404) {
      message = `${defaultMsg} Backend endpoint was not found (HTTP 404). Please ensure the backend server is running and up-to-date.`;
    } else if (response.status === 401) {
      message = `${defaultMsg} Authentication required or session expired (HTTP 401).`;
    } else if (response.status === 403) {
      message = `${defaultMsg} Access denied: You do not have permission for this action (HTTP 403).`;
    } else if (response.status === 409) {
      message = `${defaultMsg} A conflict occurred or the record already exists (HTTP 409).`;
    } else if (response.status >= 500) {
      message = `${defaultMsg} Backend server encountered an error (HTTP ${response.status}).`;
    } else {
      message = `${defaultMsg} (HTTP ${response.status})`;
    }
  }

  const error = new Error(message);
  error.code = errorData?.code || (response.status === 404 ? 'NOT_FOUND' : 'API_ERROR');
  error.statusCode = response.status;
  error.data = errorData;
  throw error;
}

/**
 * Fetches study materials matching the authenticated caller's academic scope and role.
 *
 * @param {object} [filters={}]
 * @param {string} [filters.subjectId]
 * @param {string} [filters.department]
 * @param {string} [filters.year]
 * @param {string} [filters.section]
 * @param {string} [filters.category]
 * @param {string} [filters.scope]
 * @returns {Promise<Array<object>>} List of study materials.
 */
export async function fetchStudyMaterials({
  subjectId,
  department,
  year,
  section,
  category,
  scope
} = {}) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  const queryParams = new URLSearchParams();
  if (subjectId) queryParams.append('subjectId', subjectId);
  if (department && department !== 'All Departments') queryParams.append('department', department);
  if (year && year !== 'All Years') queryParams.append('year', year);
  if (section && section !== 'All Sections') queryParams.append('section', section);
  if (category && category !== 'All') queryParams.append('category', category);
  if (scope) queryParams.append('scope', scope);

  const url = `${apiBase}/api/study-materials${queryParams.toString() ? `?${queryParams.toString()}` : ''}`;

  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`
      }
    });
  } catch (netErr) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: netErr });
  }

  if (!response.ok) {
    await handleApiError(response, 'Failed to fetch study materials.');
  }

  const data = await response.json();
  return data.materials || [];
}

/**
 * Uploads a study material file directly to the teacher's connected Google Drive via backend.
 * Every upload starts unpublished (isPublished: false) by default.
 *
 * @param {object} params
 * @param {File|Blob} params.file - File object to upload
 * @param {string} params.title - Title of study material (2-150 chars)
 * @param {string} params.subjectId - Assigned subject ID
 * @param {string} params.department - Academic department
 * @param {string} params.year - Academic year
 * @param {string} params.scope - 'year' or 'section'
 * @param {string} [params.section] - Section name if scope === 'section'
 * @param {string} [params.category='Lecture Notes'] - Category
 * @param {string} [params.description] - Optional description
 * @param {boolean} [params.isPublished=false] - Publication status (default false)
 * @returns {Promise<object>} Created study material record
 */
export async function uploadStudyMaterial({
  file,
  title,
  subjectId,
  department,
  year,
  scope = 'year',
  section = null,
  category = 'Lecture Notes',
  description = '',
  isPublished = false,
  uploadSource = 'direct',
  onProgress = null,
  onStatusChange = null,
  signal = null,
  existingSessionId = null,
  onSessionCreated = null
}) {
  if (!file) {
    throw new Error('File is required for study material upload.');
  }

  if (file.size > MAX_STUDY_MATERIAL_FILE_SIZE) {
    const error = new Error(`File size (${(file.size / (1024 * 1024)).toFixed(1)}MB) exceeds the maximum allowed limit of 50 MB.`);
    error.code = 'FILE_TOO_LARGE';
    error.statusCode = 413;
    throw error;
  }

  if (!title || title.trim().length < 2) {
    throw new Error('Title must be at least 2 characters.');
  }

  if (!subjectId) {
    throw new Error('Please select an assigned subject for this study material.');
  }

  if (!department) {
    throw new Error('Department is required.');
  }

  if (!year) {
    throw new Error('Academic year is required.');
  }

  if (scope === 'section' && !section) {
    throw new Error('A specific section must be selected when scope is section-specific.');
  }

  const apiBase = getApiBaseUrl();

  if (shouldUseChunkedUpload(file.size)) {
    const chunked = await uploadFileChunked({
      file,
      purpose: 'study_material',
      metadata: {
        title: title.trim(),
        subjectId: subjectId.trim(),
        department: department.trim(),
        year: year.trim(),
        scope,
        ...(section ? { section: section.trim() } : {}),
        category: (category || 'Lecture Notes').trim(),
        ...(description ? { description: description.trim() } : {}),
        isPublished: Boolean(isPublished),
        ...(uploadSource ? { uploadSource } : {})
      },
      apiBase,
      getAuthToken,
      getCurrentUid: () => auth?.currentUser?.uid || null,
      onProgress,
      onStatusChange,
      signal,
      existingSessionId,
      onSessionCreated
    });
    return chunked.completedResource;
  }

  onStatusChange?.('initializing');
  onProgress?.({ totalBytes: file.size, confirmedBytes: 0, percent: 0, indeterminate: true, phase: 'initializing' });

  const token = await getAuthToken();

  const formData = new FormData();
  formData.append('file', file);
  formData.append('title', title.trim());
  formData.append('subjectId', subjectId.trim());
  formData.append('department', department.trim());
  formData.append('year', year.trim());
  formData.append('scope', scope);
  if (section) {
    formData.append('section', section.trim());
  }
  formData.append('category', (category || 'Lecture Notes').trim());
  if (description) {
    formData.append('description', description.trim());
  }
  // Enforce unpublished state for new uploads
  formData.append('isPublished', String(Boolean(isPublished)));
  if (uploadSource) {
    formData.append('uploadSource', uploadSource);
  }

  onStatusChange?.('uploading');
  onProgress?.({ totalBytes: file.size, confirmedBytes: 0, percent: 0, indeterminate: true, phase: 'uploading' });

  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/upload`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`
        // Notice: Do NOT set Content-Type header when using FormData; fetch sets boundary automatically
      },
      body: formData,
      signal
    });
  } catch (netErr) {
    if (signal?.aborted || netErr?.name === 'AbortError') {
      const err = new Error('Upload cancelled.');
      err.code = 'UPLOAD_CANCELLED';
      err.statusCode = 499;
      throw err;
    }
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: netErr });
  }

  if (!response.ok) {
    await handleApiError(response, 'Failed to upload study material.');
  }

  const data = await response.json();
  return data.material;
}

/**
 * Downloads a study material file through the authenticated backend proxy streaming.
 * Automatically initiates browser download using a temporary anchor element.
 *
 * @param {object} params
 * @param {string} params.materialId - Target material ID
 * @param {string} [params.fileName='study_material.pdf'] - Suggested file name
 * @returns {Promise<void>}
 */
export async function downloadStudyMaterialFile({ materialId, fileName = 'study_material.pdf' }) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/${encodeURIComponent(materialId)}/download`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`
      }
    });
  } catch (netErr) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: netErr });
  }

  if (!response.ok) {
    await handleApiError(response, 'Failed to download study material file.');
  }

  const blob = await readResponseAsBlob(response, 'application/pdf');
  if (!blob || blob.size === 0) {
    const err = new Error('The downloaded file is empty (0 bytes).');
    err.code = 'EMPTY_FILE';
    throw err;
  }
  const objectUrl = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // Defer revocation so browsers can finish reading the blob URL into Save As
  setTimeout(() => window.URL.revokeObjectURL(objectUrl), 30000);
}

/**
 * Toggles the publication status of a study material (publish / unpublish).
 *
 * @param {object} params
 * @param {string} params.materialId - Target material ID
 * @param {boolean} params.isPublished - Target publication state
 * @returns {Promise<object>} Updated material
 */
export async function setStudyMaterialPublishStatus({ materialId, isPublished }) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/${encodeURIComponent(materialId)}/publish`, {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ isPublished: Boolean(isPublished) })
    });
  } catch (netErr) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: netErr });
  }

  if (!response.ok) {
    await handleApiError(response, 'Failed to update publication status.');
  }

  const data = await response.json();
  return data.material;
}

/**
 * Convenience method to unpublish a study material immediately.
 *
 * @param {string} materialId - Target material ID
 * @returns {Promise<object>} Updated material
 */
export async function unpublishStudyMaterial(materialId) {
  return await setStudyMaterialPublishStatus({ materialId, isPublished: false });
}

/**
 * Deletes study material metadata record safely.
 * Note: Does not delete the original file in Google Drive.
 *
 * @param {string} materialId - Target material ID
 * @returns {Promise<object>} Result confirmation
 */
export async function deleteStudyMaterial(materialId) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/${encodeURIComponent(materialId)}`, {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${token}`
      }
    });
  } catch (netErr) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: netErr });
  }

  if (!response.ok) {
    await handleApiError(response, 'Failed to delete study material.');
  }

  return await response.json();
}

/**
 * Fetches files in the teacher's Google Drive folder for an assigned subject.
 * Returns the folder info and array of Drive files enriched with publication status.
 *
 * @param {string} subjectId - Assigned subject ID
 * @returns {Promise<{ success: boolean, folderId: string, folderName: string, files: Array<object> }>}
 */
export async function fetchDriveSubjectFiles(subjectId) {
  if (!subjectId || typeof subjectId !== 'string' || !subjectId.trim()) {
    throw new Error('subjectId is required to fetch Drive subject files.');
  }

  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  const url = `${apiBase}/api/study-materials/drive/files?subjectId=${encodeURIComponent(subjectId.trim())}`;

  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`
      }
    });
  } catch (netErr) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: netErr });
  }

  if (!response.ok) {
    await handleApiError(response, 'Failed to fetch Drive subject files.');
  }

  return await response.json();
}

/**
 * Uploads a draft PDF directly to the teacher's subject folder in Google Drive.
 * Does not create a study_materials document, so the file remains completely private.
 *
 * @param {string} subjectId - Target subject ID
 * @param {File|Blob} file - PDF file to upload (max 25MB)
 * @returns {Promise<object>} Uploaded file metadata from Google Drive
 */
export async function uploadToDriveFolder(subjectId, file, {
  onProgress = null,
  onStatusChange = null,
  signal = null,
  existingSessionId = null,
  onSessionCreated = null
} = {}) {
  if (!subjectId || typeof subjectId !== 'string' || !subjectId.trim()) {
    throw new Error('subjectId is required for Drive upload.');
  }

  if (!file) {
    throw new Error('File is required for Drive upload.');
  }

  const fileName = file.name || 'document.pdf';
  if (!fileName.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
    const error = new Error('Only PDF documents (.pdf) can be uploaded to the Drive library.');
    error.code = 'INVALID_FILE_TYPE';
    throw error;
  }

  if (file.size > MAX_STUDY_MATERIAL_FILE_SIZE) {
    const error = new Error(`File size (${(file.size / (1024 * 1024)).toFixed(1)} MiB) exceeds the maximum allowed limit of 50 MiB.`);
    error.code = 'FILE_TOO_LARGE';
    error.statusCode = 413;
    throw error;
  }

  const apiBase = getApiBaseUrl();

  if (shouldUseChunkedUpload(file.size)) {
    const chunked = await uploadFileChunked({
      file,
      purpose: 'drive_draft',
      metadata: { subjectId: subjectId.trim() },
      apiBase,
      getAuthToken,
      getCurrentUid: () => auth?.currentUser?.uid || null,
      onProgress,
      onStatusChange,
      signal,
      existingSessionId,
      onSessionCreated
    });
    return chunked.completedResource;
  }

  onStatusChange?.('initializing');
  onProgress?.({ totalBytes: file.size, confirmedBytes: 0, percent: 0, indeterminate: true, phase: 'initializing' });

  const token = await getAuthToken();

  const formData = new FormData();
  formData.append('file', file, fileName);
  formData.append('subjectId', subjectId.trim());

  onStatusChange?.('uploading');
  onProgress?.({ totalBytes: file.size, confirmedBytes: 0, percent: 0, indeterminate: true, phase: 'uploading' });

  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/drive/upload`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`
      },
      body: formData,
      signal
    });
  } catch (netErr) {
    if (signal?.aborted || netErr?.name === 'AbortError') {
      const err = new Error('Upload cancelled.');
      err.code = 'UPLOAD_CANCELLED';
      err.statusCode = 499;
      throw err;
    }
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: netErr });
  }

  if (!response.ok) {
    await handleApiError(response, 'Failed to upload file to Google Drive.');
  }

  const data = await response.json();
  return data.file;
}

/**
 * Publishes an existing Google Drive file as a study material without duplicating it.
 *
 * @param {object} payload
 * @param {string} payload.subjectId - Assigned subject ID
 * @param {string} payload.driveFileId - Google Drive file ID
 * @param {string} [payload.title] - Optional display title (defaults to Drive filename)
 * @param {string} [payload.scope='year'] - 'year' or 'section'
 * @param {string} [payload.section] - Specific section if scope === 'section'
 * @param {string} [payload.category='Lecture Notes'] - Category
 * @param {string} [payload.description] - Description
 * @param {boolean} [payload.isYearWide] - Alternative flag for year-wide scope
 * @returns {Promise<object>} Created study material record
 */
export async function publishFromDriveFile({
  subjectId,
  driveFileId,
  title,
  scope = 'year',
  section = null,
  category = 'Lecture Notes',
  description = '',
  isYearWide,
  allowCourseworkSubtree = false
} = {}) {
  if (!subjectId || typeof subjectId !== 'string' || !subjectId.trim()) {
    throw new Error('subjectId is required to publish from Google Drive.');
  }

  if (!driveFileId || typeof driveFileId !== 'string' || !driveFileId.trim()) {
    throw new Error('driveFileId is required to publish from Google Drive.');
  }

  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  const bodyPayload = {
    subjectId: subjectId.trim(),
    driveFileId: driveFileId.trim(),
    title: (title || '').trim(),
    scope,
    section: section ? section.trim() : null,
    category: (category || 'Lecture Notes').trim(),
    description: (description || '').trim(),
    isYearWide: isYearWide !== undefined ? Boolean(isYearWide) : scope === 'year',
    allowCourseworkSubtree: Boolean(allowCourseworkSubtree)
  };

  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/publish-from-drive`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(bodyPayload)
    });
  } catch (netErr) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: netErr });
  }

  if (!response.ok) {
    await handleApiError(response, 'Failed to publish Drive file as study material.');
  }

  const data = await response.json();
  return data.material;
}

/**
 * Formats a file size in bytes to a human-readable string.
 *
 * @param {number} bytes - File size in bytes
 * @returns {string} Formatted size (e.g. '1.5 MB', '500.0 KB', '0 B')
 */
export function formatFileSize(bytes) {
  if (!bytes || isNaN(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Formats an ISO date string to a human-readable date.
 *
 * @param {string} isoString - ISO date string
 * @returns {string} Formatted date (e.g. 'Oct 19, 2026') or '—'
 */
export function formatDate(isoString) {
  if (!isoString) return '—';
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
  } catch {
    return '—';
  }
}

/**
 * Fetches full study material history and archive for authorized faculty and directors.
 *
 * @param {object} [filters={}]
 * @param {string} [filters.subjectId]
 * @param {string} [filters.department]
 * @param {string} [filters.year]
 * @param {string} [filters.section]
 * @returns {Promise<Array<object>>} List of historical/archived study materials.
 */
export async function fetchStudyMaterialHistory({
  subjectId,
  department,
  year,
  section
} = {}) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  const queryParams = new URLSearchParams();
  if (subjectId) queryParams.append('subjectId', subjectId);
  if (department && department !== 'All Departments') queryParams.append('department', department);
  if (year && year !== 'All Years') queryParams.append('year', year);
  if (section && section !== 'All Sections') queryParams.append('section', section);

  const url = `${apiBase}/api/study-materials/history${queryParams.toString() ? `?${queryParams.toString()}` : ''}`;

  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`
      }
    });
  } catch (netErr) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: netErr });
  }

  if (!response.ok) {
    await handleApiError(response, 'Failed to fetch study material history.');
  }

  const data = await response.json();
  return data.history || [];
}

/**
 * Fetches sanitized unavailable/archived study materials for authenticated students.
 *
 * @param {object} [filters={}]
 * @param {string} [filters.subjectId]
 * @param {string} [filters.department]
 * @param {string} [filters.year]
 * @param {string} [filters.section]
 * @returns {Promise<Array<object>>} List of archived materials for student's scope.
 */
export async function fetchStudentStudyMaterialHistory({
  subjectId,
  department,
  year,
  section
} = {}) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  const queryParams = new URLSearchParams();
  if (subjectId) queryParams.append('subjectId', subjectId);
  if (department && department !== 'All Departments') queryParams.append('department', department);
  if (year && year !== 'All Years') queryParams.append('year', year);
  if (section && section !== 'All Sections') queryParams.append('section', section);

  const url = `${apiBase}/api/study-materials/student-history${queryParams.toString() ? `?${queryParams.toString()}` : ''}`;

  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`
      }
    });
  } catch (netErr) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: netErr });
  }

  if (!response.ok) {
    await handleApiError(response, 'Failed to fetch student study material history.');
  }

  const data = await response.json();
  return data.history || [];
}

/**
 * Resolves a unified status descriptor for study materials across lifecycle states.
 *
 * @param {object} material
 * @returns {{ label: string, color: string, code: string, description: string }}
 */
export function getMaterialDisplayStatus(material) {
  if (!material) return { label: 'Unknown', color: 'slate', code: 'unknown', description: 'Status unknown' };

  if (material.status === 'unavailable') {
    if (material.availabilityStatus === 'deleted') {
      return {
        label: 'Deleted from Google Drive',
        color: 'rose',
        code: 'deleted',
        description: 'Original file was deleted from Google Drive. Material is permanently unavailable.'
      };
    }
    if (material.availabilityStatus === 'trashed') {
      return {
        label: 'In Google Drive trash',
        color: 'amber',
        code: 'trashed',
        description: 'Original file is in Google Drive trash. Inaccessible until restored.'
      };
    }
    if (material.availabilityStatus === 'revoked') {
      return {
        label: 'Drive access revoked',
        color: 'orange',
        code: 'revoked',
        description: 'Google Drive authorization was revoked. Inaccessible until reconnected.'
      };
    }
    return {
      label: 'Unavailable',
      color: 'slate',
      code: 'unavailable',
      description: material.unavailableReason || 'File is currently unavailable.'
    };
  }

  if (material.isPublished) {
    return {
      label: 'Published',
      color: 'emerald',
      code: 'published',
      description: 'Active and available for students to download.'
    };
  }

  return {
    label: 'Unpublished',
    color: 'slate',
    code: 'unpublished',
    description: 'Deliberately unpublished by faculty. File remains intact in Google Drive.'
  };
}

/**
 * Fetches the authenticated teacher's full personal My Drive tree (folders & files).
 */
export async function browseDriveTree() {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/drive/browse`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (err) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: err });
  }
  if (!response.ok) {
    await handleApiError(response, 'Failed to load My Drive.');
  }
  return await response.json();
}

/**
 * Creates a virtual folder in the teacher's My Drive workspace.
 */
export async function createDriveFolder({ name, parentId = null }) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/drive/folders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ name, parentId })
    });
  } catch (err) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: err });
  }
  if (!response.ok) {
    await handleApiError(response, 'Failed to create folder.');
  }
  const data = await response.json();
  return data.folder;
}

/**
 * Uploads a single file to My Drive (without auto-publishing).
 */
export async function uploadDriveFile({
  file,
  parentId = null,
  subjectId = null,
  relativePath = '',
  onProgress = null,
  onStatusChange = null,
  signal = null,
  existingSessionId = null,
  onSessionCreated = null
}) {
  if (!file) throw new Error('File is required.');
  if (file.size > MAX_STUDY_MATERIAL_FILE_SIZE) {
    const error = new Error(`File size (${(file.size / (1024 * 1024)).toFixed(1)} MiB) exceeds the maximum allowed limit of 50 MiB.`);
    error.code = 'FILE_TOO_LARGE';
    error.statusCode = 413;
    throw error;
  }
  const hasExplicitSubjectId = subjectId !== undefined && subjectId !== null;
  const cleanSubjectId = hasExplicitSubjectId ? String(subjectId).trim() : '';
  const apiBase = getApiBaseUrl();
  if (shouldUseChunkedUpload(file.size)) {
    const chunked = await uploadFileChunked({
      file,
      purpose: 'drive_general',
      metadata: {
        ...(parentId ? { parentId } : {}),
        ...(hasExplicitSubjectId ? { subjectId: cleanSubjectId } : {}),
        ...(relativePath ? { relativePath } : {})
      },
      apiBase,
      getAuthToken,
      getCurrentUid: () => auth?.currentUser?.uid || null,
      onProgress,
      onStatusChange,
      signal,
      existingSessionId,
      onSessionCreated
    });
    return chunked.completedResource;
  }
  onStatusChange?.('initializing');
  onProgress?.({ totalBytes: file.size, confirmedBytes: 0, percent: 0, indeterminate: true, phase: 'initializing' });

  const token = await getAuthToken();
  const formData = new FormData();
  formData.append('file', file, file.name || 'file');
  if (parentId) formData.append('parentId', parentId);
  if (hasExplicitSubjectId) formData.append('subjectId', cleanSubjectId);
  if (relativePath) formData.append('relativePath', relativePath);

  onStatusChange?.('uploading');
  onProgress?.({ totalBytes: file.size, confirmedBytes: 0, percent: 0, indeterminate: true, phase: 'uploading' });

  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/drive/files/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
      signal
    });
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      const cancelErr = new Error('Upload cancelled.');
      cancelErr.code = 'UPLOAD_CANCELLED';
      cancelErr.statusCode = 499;
      throw cancelErr;
    }
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: err });
  }
  if (!response.ok) {
    await handleApiError(response, `Failed to upload "${file.name || 'file'}".`);
  }
  const data = await response.json();
  return data.file;
}

/**
 * Streams a private My Drive file owned by the teacher as a Blob for preview/download.
 */
export async function fetchDriveFileBlob(fileId) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/drive/files/${encodeURIComponent(fileId)}/file`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (err) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: err });
  }
  if (!response.ok) {
    await handleApiError(response, 'Failed to load file from My Drive.');
  }
  try {
    return await readResponseAsBlob(response, 'application/pdf');
  } catch (readErr) {
    const err = new Error('File download was interrupted before completing. Please retry.', { cause: readErr });
    err.code = 'STREAM_INTERRUPTED';
    throw err;
  }
}

/**
 * Streams a published study material file as a Blob for preview/download.
 */
export async function fetchStudyMaterialBlob(materialId) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/${encodeURIComponent(materialId)}/file`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (err) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: err });
  }
  if (!response.ok) {
    await handleApiError(response, 'Failed to load study material file.');
  }
  try {
    return await readResponseAsBlob(response, 'application/pdf');
  } catch (readErr) {
    const err = new Error('Study material download was interrupted before completing. Please retry.', { cause: readErr });
    err.code = 'STREAM_INTERRUPTED';
    throw err;
  }
}

/**
 * Updates an existing published study material's title, description, or linked Drive file.
 */
export async function updateStudyMaterial({ materialId, title, description, driveFileId = null }) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  let response;
  try {
    response = await fetch(`${apiBase}/api/study-materials/${encodeURIComponent(materialId)}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ title, description, driveFileId })
    });
  } catch (err) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: err });
  }
  if (!response.ok) {
    await handleApiError(response, 'Failed to update study material.');
  }
  const data = await response.json();
  return data.material;
}

