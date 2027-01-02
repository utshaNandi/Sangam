import { auth } from '../firebase/config.js';
import {
  MAX_UPLOAD_SIZE_BYTES,
  shouldUseChunkedUpload
} from './uploadLimits.js';
import { uploadFileChunked } from './chunkedUploadClient.js';
import { readResponseAsBlob } from './responseBlob.js';

/**
 * Returns the configured Express backend base URL.
 * - In production Vite builds, returns '' for same-origin relative URLs on Vercel.
 * - In browser dev environments, returns '' so requests go through the Vite /api proxy
 *   (controlled by VITE_DEV_API_PROXY_TARGET: localhost:3001 or https://esangam.vercel.app).
 * - In Node.js / test environments (where window is undefined), defaults to http://localhost:3001.
 * - If VITE_API_BASE_URL is explicitly configured, it is honored.
 */
export function getApiBaseUrl() {
  const envUrl = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_BASE_URL);
  if (typeof envUrl === 'string' && envUrl.trim() !== '') {
    return envUrl.trim().replace(/\/$/, '');
  }
  // In production browser environments without explicit VITE_API_BASE_URL, default to same-origin relative URLs ('')
  if (typeof import.meta !== 'undefined' && import.meta.env?.PROD) {
    return '';
  }
  // In browser dev environments, use relative URLs ('') so Vite dev proxy handles routing cleanly
  if (typeof window !== 'undefined') {
    return '';
  }
  // In Node.js / test environments, default to http://localhost:3001
  return 'http://localhost:3001';
}

/**
 * Obtains a fresh Firebase ID token for the currently authenticated user.
 *
 * @returns {Promise<string>} Fresh Firebase Auth ID token.
 * @throws {Error} If user is not authenticated.
 */
async function getAuthToken(forceRefreshOrToken = false) {
  if (typeof forceRefreshOrToken === 'string' && forceRefreshOrToken.trim()) {
    return forceRefreshOrToken.trim();
  }
  const user = auth?.currentUser;
  if (!user) {
    throw new Error('You must be signed in to access storage settings.');
  }
  return await user.getIdToken(Boolean(forceRefreshOrToken));
}

/**
 * Fetches the current storage integration status for the authenticated teacher.
 * Reaches the trusted backend endpoint GET /api/storage/status.
 *
 * @returns {Promise<{ success: boolean, connected: boolean, provider?: string, accountEmail?: string, accountName?: string, status?: string, connectedAt?: string, updatedAt?: string, tokenExpiresAt?: number }>}
 */
export async function getStorageStatus() {
  const apiBase = getApiBaseUrl();
  const maxAttempts = 2;
  let forceTokenRefresh = false;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const token = await getAuthToken(forceTokenRefresh);
    forceTokenRefresh = false;

    let response;
    try {
      response = await fetch(`${apiBase}/api/storage/status`, {
        headers: {
          Authorization: `Bearer ${token}`
        }
      });
    } catch (netErr) {
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      const err = new Error(netErr?.message || 'Network error while checking Google Drive status.');
      err.code = 'NETWORK_ERROR';
      throw err;
    }

    if (response.status === 401 && attempt < maxAttempts - 1) {
      forceTokenRefresh = true;
      continue;
    }
    if ((response.status === 502 || response.status === 503 || response.status === 504) && attempt < maxAttempts - 1) {
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }

    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      const err = new Error(errorBody.error || `Failed to fetch storage status (${response.status})`);
      err.status = response.status;
      err.statusCode = response.status;
      err.code = errorBody.code || (response.status >= 500 ? 'DRIVE_TEMPORARY_ERROR' : undefined);
      throw err;
    }

    return await response.json();
  }
}

/**
 * Requests a genuine Google OAuth 2.0 authorization URL from the backend.
 * Reaches GET /api/storage/google/auth-url.
 *
 * @returns {Promise<{ success: boolean, url: string, provider: string }>}
 */
export async function getGoogleAuthUrl() {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  const response = await fetch(`${apiBase}/api/storage/google/auth-url`, {
    headers: {
      Authorization: `Bearer ${token}`
    }
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    throw new Error(errorBody.error || `Failed to initiate Google Drive connection (${response.status})`);
  }

  return await response.json();
}

/**
 * Disconnects the teacher's cloud storage integration.
 * Reaches POST /api/storage/disconnect.
 *
 * @returns {Promise<{ success: boolean, revoked: boolean, message: string }>}
 */
export async function disconnectStorage() {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  const response = await fetch(`${apiBase}/api/storage/disconnect`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    throw new Error(errorBody.error || `Failed to disconnect Google Drive (${response.status})`);
  }

  return await response.json();
}

/**
 * Uploads an assignment PDF to the teacher's private Google Drive via the Stage 5C backend.
 * Reaches POST /api/assignments/upload.
 *
 * @param {Object} params
 * @param {File|Blob} params.file - The PDF file
 * @param {string} params.title - Assignment title
 * @param {string} params.department - Academic branch / department
 * @param {string} params.year - Academic year (e.g. "3rd Year")
 * @param {string} params.section - Class section (e.g. "Section C" or "CSE-A")
 * @param {string} params.dueDate - Due date string (YYYY-MM-DD or ISO)
 * @param {string} [params.description] - Optional description
 * @param {string} [params.subject] - Optional subject name
 * @param {boolean} [params.checkSimilarity] - Optional similarity check flag
 * @param {string} [params.idempotencyKey] - Optional client-side idempotency key
 * @returns {Promise<{ success: boolean, assignment: Object }>}
 */
export async function uploadAssignmentPdf({
  file,
  title,
  department,
  year,
  section,
  dueDate,
  description = '',
  subject = '',
  subjectId = '',
  checkSimilarity = false,
  idempotencyKey = '',
  onProgress = null,
  onStatusChange = null,
  signal = null,
  existingSessionId = null,
  onSessionCreated = null
}) {
  if (!file) {
    const err = new Error('Please select a PDF document to upload.');
    err.code = 'MISSING_FILE';
    throw err;
  }

  // Pre-validate MIME type and size in browser
  const isPdf = (file.type && file.type === 'application/pdf') || (file.name && file.name.toLowerCase().endsWith('.pdf'));
  if (!isPdf) {
    const err = new Error('Selected file must be a PDF document.');
    err.code = 'INVALID_MIME_TYPE';
    throw err;
  }

  if (file.size === 0) {
    const err = new Error('The selected PDF file is empty (0 bytes).');
    err.code = 'EMPTY_FILE';
    throw err;
  }

  const MAX_SIZE = MAX_UPLOAD_SIZE_BYTES; // 50 MiB limit (<= 3.5 MiB multipart; > 3.5 MiB chunked)
  if (file.size > MAX_SIZE) {
    const err = new Error('The selected PDF file exceeds the 50 MB limit.');
    err.code = 'LIMIT_FILE_SIZE';
    throw err;
  }

  if (!title || !title.trim()) {
    const err = new Error('Assignment title is required.');
    err.code = 'VALIDATION_FAILED';
    throw err;
  }

  if (!dueDate) {
    const err = new Error('Due date is required.');
    err.code = 'VALIDATION_FAILED';
    throw err;
  }

  if (!department || !department.trim()) {
    const err = new Error('Department is required.');
    err.code = 'VALIDATION_FAILED';
    throw err;
  }

  if (!year || !year.trim()) {
    const err = new Error('Year is required.');
    err.code = 'VALIDATION_FAILED';
    throw err;
  }

  if (!section || !section.trim()) {
    const err = new Error('Section is required.');
    err.code = 'VALIDATION_FAILED';
    throw err;
  }

  const apiBase = getApiBaseUrl();

  if (shouldUseChunkedUpload(file.size)) {
    const chunked = await uploadFileChunked({
      file,
      purpose: 'assignment',
      metadata: {
        title: title.trim(),
        department: department.trim(),
        year: year.trim(),
        section: section.trim(),
        dueDate: dueDate.trim(),
        ...(description ? { description: description.trim() } : {}),
        ...(subject && typeof subject === 'string' && subject.trim() ? { subject: subject.trim() } : {}),
        ...(subjectId && typeof subjectId === 'string' && subjectId.trim() ? { subjectId: subjectId.trim() } : {}),
        ...(checkSimilarity ? { checkSimilarity: true } : {})
      },
      idempotencyKey,
      apiBase,
      getAuthToken,
      getCurrentUid: () => auth?.currentUser?.uid || null,
      onProgress,
      onStatusChange,
      signal,
      existingSessionId,
      onSessionCreated
    });
    return {
      success: true,
      message: chunked.completedBeforeCancel
        ? 'Upload already completed before cancellation reached the server.'
        : (chunked.session?.isReplay
          ? 'Assignment already recorded (idempotent replay).'
          : 'Assignment PDF uploaded and recorded successfully.'),
      assignment: chunked.completedResource,
      completedBeforeCancel: Boolean(chunked.completedBeforeCancel)
    };
  }

  onStatusChange?.('initializing');
  onProgress?.({ totalBytes: file.size, confirmedBytes: 0, percent: 0, indeterminate: true, phase: 'initializing' });

  const token = await getAuthToken();

  const formData = new FormData();
  formData.append('file', file);
  formData.append('title', title.trim());
  formData.append('department', department.trim());
  formData.append('year', year.trim());
  formData.append('section', section.trim());
  formData.append('dueDate', dueDate.trim());
  if (description) {
    formData.append('description', description.trim());
  }
  if (subject && typeof subject === 'string' && subject.trim()) {
    formData.append('subject', subject.trim());
  }
  if (subjectId && typeof subjectId === 'string' && subjectId.trim()) {
    formData.append('subjectId', subjectId.trim());
  }
  if (checkSimilarity) {
    formData.append('checkSimilarity', 'true');
  }

  const headers = {
    Authorization: `Bearer ${token}`
  };

  if (idempotencyKey && typeof idempotencyKey === 'string' && idempotencyKey.trim()) {
    headers['X-Idempotency-Key'] = idempotencyKey.trim();
  }

  onStatusChange?.('uploading');
  onProgress?.({ totalBytes: file.size, confirmedBytes: 0, percent: 0, indeterminate: true, phase: 'uploading' });

  let response;
  try {
    response = await fetch(`${apiBase}/api/assignments/upload`, {
      method: 'POST',
      headers,
      body: formData,
      signal
    });
  } catch (netErr) {
    if (signal?.aborted || netErr?.name === 'AbortError') {
      const err = new Error('Upload cancelled.');
      err.code = 'UPLOAD_CANCELLED';
      err.status = 499;
      throw err;
    }
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({
      error: `HTTP ${response.status}`,
      code: 'INTERNAL_ERROR'
    }));
    const err = new Error(errorBody.error || `Upload failed (${response.status})`);
    err.code = errorBody.code || `HTTP_${response.status}`;
    err.status = response.status;
    throw err;
  }

  return await response.json();
}

/**
 * Submits a student assignment PDF to the backend and teacher's connected Google Drive.
 * Reaches POST /api/submissions/upload.
 *
 * @param {Object} params
 * @param {File|Blob} params.file - The PDF file
 * @param {string} params.assignmentId - The assignment ID
 * @param {string} [params.idempotencyKey] - Optional client-side idempotency key
 * @returns {Promise<{ success: boolean, submission: Object, message: string }>}
 */
export async function submitStudentAssignment({
  file,
  assignmentId,
  idempotencyKey = '',
  onProgress = null,
  onStatusChange = null,
  signal = null,
  existingSessionId = null,
  onSessionCreated = null
}) {
  if (!file) {
    const err = new Error('Please select a PDF document to submit.');
    err.code = 'MISSING_FILE';
    throw err;
  }

  // Pre-validate MIME type and extension in browser
  const isPdf = (file.type && file.type === 'application/pdf') || (file.name && file.name.toLowerCase().endsWith('.pdf'));
  if (!isPdf) {
    const err = new Error('Selected file must be a PDF document.');
    err.code = 'INVALID_MIME_TYPE';
    throw err;
  }

  if (file.size === 0) {
    const err = new Error('The selected PDF file is empty (0 bytes).');
    err.code = 'EMPTY_FILE';
    throw err;
  }

  const MAX_SIZE = MAX_UPLOAD_SIZE_BYTES; // 50 MiB limit (<= 3.5 MiB multipart; > 3.5 MiB chunked)
  if (file.size > MAX_SIZE) {
    const err = new Error('The selected PDF file exceeds the 50 MB limit.');
    err.code = 'LIMIT_FILE_SIZE';
    throw err;
  }

  if (!assignmentId || !assignmentId.trim()) {
    const err = new Error('Assignment ID is required.');
    err.code = 'VALIDATION_FAILED';
    throw err;
  }

  const apiBase = getApiBaseUrl();

  if (shouldUseChunkedUpload(file.size)) {
    const chunked = await uploadFileChunked({
      file,
      purpose: 'submission',
      metadata: { assignmentId: assignmentId.trim() },
      idempotencyKey,
      apiBase,
      getAuthToken,
      getCurrentUid: () => auth?.currentUser?.uid || null,
      onProgress,
      onStatusChange,
      signal,
      existingSessionId,
      onSessionCreated
    });
    return {
      success: true,
      message: chunked.completedBeforeCancel
        ? 'Upload already completed before cancellation reached the server.'
        : (chunked.session?.isReplay
          ? 'Submission already recorded (idempotent replay).'
          : 'Assignment submission uploaded and recorded successfully.'),
      submission: chunked.completedResource,
      completedBeforeCancel: Boolean(chunked.completedBeforeCancel)
    };
  }

  onStatusChange?.('initializing');
  onProgress?.({ totalBytes: file.size, confirmedBytes: 0, percent: 0, indeterminate: true, phase: 'initializing' });

  const token = await getAuthToken();

  const formData = new FormData();
  formData.append('file', file);
  formData.append('assignmentId', assignmentId.trim());

  const headers = {
    Authorization: `Bearer ${token}`
  };

  if (idempotencyKey && typeof idempotencyKey === 'string' && idempotencyKey.trim()) {
    headers['X-Idempotency-Key'] = idempotencyKey.trim();
  }

  onStatusChange?.('uploading');
  onProgress?.({ totalBytes: file.size, confirmedBytes: 0, percent: 0, indeterminate: true, phase: 'uploading' });

  let response;
  try {
    response = await fetch(`${apiBase}/api/submissions/upload`, {
      method: 'POST',
      headers,
      body: formData,
      signal
    });
  } catch (netErr) {
    if (signal?.aborted || netErr?.name === 'AbortError') {
      const err = new Error('Upload cancelled.');
      err.code = 'UPLOAD_CANCELLED';
      err.status = 499;
      throw err;
    }
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({
      error: `HTTP ${response.status}`,
      code: 'INTERNAL_ERROR'
    }));
    const err = new Error(errorBody.error || `Submission failed (${response.status})`);
    err.code = errorBody.code || `HTTP_${response.status}`;
    err.status = response.status;
    throw err;
  }

  return await response.json();
}

/**
 * Fetches persisted submissions for the authenticated student.
 * Reaches GET /api/submissions/my-submissions.
 *
 * @returns {Promise<{ success: boolean, submissions: Array<Object> }>}
 */
export async function getStudentSubmissions() {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  let response;
  try {
    response = await fetch(`${apiBase}/api/submissions/my-submissions`, {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
  } catch (netErr) {
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    throw new Error(errorBody.error || `Failed to fetch submissions (${response.status})`);
  }

  return await response.json();
}

/**
 * Fetches a single submission for a specific assignment for the authenticated student.
 * Reaches GET /api/submissions/assignment/:assignmentId.
 *
 * @param {string} assignmentId
 * @returns {Promise<{ success: boolean, submission: Object|null }>}
 */
export async function getAssignmentSubmission(assignmentId) {
  if (!assignmentId) {
    throw new Error('assignmentId is required.');
  }
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  let response;
  try {
    response = await fetch(`${apiBase}/api/submissions/assignment/${encodeURIComponent(assignmentId)}`, {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
  } catch (netErr) {
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    throw new Error(errorBody.error || `Failed to fetch submission (${response.status})`);
  }

  return await response.json();
}

/**
 * Fetches assignments available to the authenticated student (or faculty).
 * Reaches GET /api/assignments.
 *
 * @returns {Promise<{ success: boolean, assignments: Array<Object> }>}
 */
export async function getStudentAssignments() {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  let response;
  try {
    response = await fetch(`${apiBase}/api/assignments`, {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
  } catch (netErr) {
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    throw new Error(errorBody.error || `Failed to fetch assignments (${response.status})`);
  }

  return await response.json();
}

/**
 * Downloads the original teacher-uploaded assignment PDF file.
 * Reaches GET /api/assignments/:assignmentId/file.
 * Triggers a secure browser download with the original filename.
 *
 * @param {string} assignmentId - The assignment ID
 * @param {string} [suggestedFileName='assignment.pdf'] - Suggested filename for download
 * @returns {Promise<{ success: boolean, blob: Blob }>}
 */
export async function downloadAssignmentPdf(assignmentId, suggestedFileName = 'assignment.pdf') {
  if (!assignmentId) {
    throw new Error('assignmentId is required.');
  }

  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  let response;
  try {
    response = await fetch(`${apiBase}/api/assignments/${encodeURIComponent(assignmentId)}/file`, {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
  } catch (netErr) {
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    const err = new Error(errorBody.error || `Failed to download assignment PDF (${response.status})`);
    err.code = errorBody.code || `HTTP_${response.status}`;
    err.status = response.status;
    throw err;
  }

  let blob;
  try {
    blob = await readResponseAsBlob(response, 'application/pdf');
    if (blob.size === 0) {
      const err = new Error('The downloaded PDF file is empty (0 bytes).');
      err.code = 'EMPTY_FILE';
      throw err;
    }
  } catch (readErr) {
    if (readErr?.code) throw readErr;
    const err = new Error('PDF download was interrupted before completing. Please retry.');
    err.code = 'STREAM_INTERRUPTED';
    throw err;
  }

  // If in browser environment with window.URL, trigger download
  if (typeof window !== 'undefined' && window.URL && typeof document !== 'undefined') {
    const blobUrl = window.URL.createObjectURL(blob);
    const downloadLink = document.createElement('a');
    downloadLink.href = blobUrl;
    downloadLink.download = suggestedFileName || 'assignment.pdf';
    document.body.appendChild(downloadLink);
    downloadLink.click();
    document.body.removeChild(downloadLink);
    setTimeout(() => window.URL.revokeObjectURL(blobUrl), 10000);
  }

  return { success: true, blob };
}

/**
 * Fetches submissions for a specific assignment created/managed by authorized faculty.
 * Reaches GET /api/assignments/:assignmentId/submissions.
 *
 * @param {string} assignmentId
 * @param {string} [overrideToken=null]
 * @returns {Promise<{ success: boolean, assignment: Object, submissions: Array<Object>, totalSubmissions: number }>}
 */
export async function getDirectorOversightSummary({ department = '', year = '', section = '', teacherUid = '' } = {}, overrideToken = null) {
  const token = await getAuthToken(overrideToken);
  const apiBase = getApiBaseUrl();
  const params = new URLSearchParams();
  if (department) params.set('department', department);
  if (year) params.set('year', year);
  if (section) params.set('section', section);
  if (teacherUid) params.set('teacherUid', teacherUid);
  const query = params.toString() ? `?${params.toString()}` : '';

  let response;
  try {
    response = await fetch(`${apiBase}/api/assignments/oversight-summary${query}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (netErr) {
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    const err = new Error(errorBody.error || `Failed to load assignment oversight (${response.status})`);
    err.code = errorBody.code || `HTTP_${response.status}`;
    err.status = response.status;
    throw err;
  }

  return await response.json();
}

export async function getAssignmentSubmissions(assignmentId, overrideToken = null, options = {}) {
  if (!assignmentId) {
    throw new Error('assignmentId is required.');
  }
  const token = await getAuthToken(overrideToken);
  const apiBase = getApiBaseUrl();
  const sectionQuery = options?.section ? `?section=${encodeURIComponent(String(options.section))}` : '';

  let response;
  try {
    response = await fetch(`${apiBase}/api/assignments/${encodeURIComponent(assignmentId)}/submissions${sectionQuery}`, {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
  } catch (netErr) {
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    const err = new Error(errorBody.error || `Failed to fetch submissions (${response.status})`);
    err.code = errorBody.code || `HTTP_${response.status}`;
    err.status = response.status;
    throw err;
  }

  return await response.json();
}

/**
 * Downloads an individual student submission PDF file from Google Drive.
 * Reaches GET /api/submissions/:submissionId/file.
 * Triggers a secure browser download with the submission filename.
 *
 * @param {string} submissionId
 * @param {string} [suggestedFileName='submission.pdf']
 * @param {string} [overrideToken=null]
 * @returns {Promise<{ success: boolean, blob: Blob }>}
 */
export async function downloadSubmissionPdf(submissionId, suggestedFileName = 'submission.pdf', overrideToken = null) {
  if (!submissionId) {
    throw new Error('submissionId is required.');
  }
  const token = await getAuthToken(overrideToken);
  const apiBase = getApiBaseUrl();

  let response;
  try {
    response = await fetch(`${apiBase}/api/submissions/${encodeURIComponent(submissionId)}/file`, {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
  } catch (netErr) {
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    const err = new Error(errorBody.error || `Failed to download submission PDF (${response.status})`);
    err.code = errorBody.code || `HTTP_${response.status}`;
    err.status = response.status;
    throw err;
  }

  let blob;
  try {
    blob = await readResponseAsBlob(response, 'application/pdf');
    if (blob.size === 0) {
      const err = new Error('The downloaded PDF file is empty (0 bytes).');
      err.code = 'EMPTY_FILE';
      throw err;
    }
  } catch (readErr) {
    if (readErr?.code) throw readErr;
    const err = new Error('PDF download was interrupted before completing. Please retry.');
    err.code = 'STREAM_INTERRUPTED';
    throw err;
  }

  if (typeof window !== 'undefined' && window.URL && typeof document !== 'undefined') {
    const blobUrl = window.URL.createObjectURL(blob);
    const downloadLink = document.createElement('a');
    downloadLink.href = blobUrl;
    downloadLink.download = suggestedFileName || 'submission.pdf';
    document.body.appendChild(downloadLink);
    downloadLink.click();
    document.body.removeChild(downloadLink);
    setTimeout(() => window.URL.revokeObjectURL(blobUrl), 10000);
  }

  return { success: true, blob };
}

/**
 * Fetches real active students for a section from the backend.
 * Reaches GET /api/students.
 *
 * @param {Object} params
 * @param {string} [params.department]
 * @param {string} [params.year]
 * @param {string} [params.section]
 * @param {string} [params.institution]
 * @param {string} [overrideToken=null]
 * @returns {Promise<{ success: boolean, students: Array<Object>, totalStudents: number }>}
 */
export async function getSectionStudents({ department, year, section, institution } = {}, overrideToken = null) {
  const token = await getAuthToken(overrideToken);
  const apiBase = getApiBaseUrl();

  const params = new URLSearchParams();
  if (department) params.set('department', department);
  if (year) params.set('year', year);
  if (section) params.set('section', section);
  if (institution) params.set('institution', institution);

  let response;
  try {
    response = await fetch(`${apiBase}/api/students?${params.toString()}`, {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
  } catch (netErr) {
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    const err = new Error(errorBody.error || `Failed to fetch section students (${response.status})`);
    err.code = errorBody.code || `HTTP_${response.status}`;
    err.status = response.status;
    throw err;
  }

  return await response.json();
}

/**
 * Fetches the authenticated teacher-uploaded assignment PDF as a Blob (for inline preview).
 * Reaches GET /api/assignments/:assignmentId/file.
 *
 * @param {string} assignmentId
 * @returns {Promise<Blob>}
 */
export async function fetchAssignmentPdfBlob(assignmentId, options = {}) {
  if (!assignmentId) {
    throw new Error('assignmentId is required.');
  }
  const signal = options?.signal || null;
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();

  let response;
  try {
    response = await fetch(`${apiBase}/api/assignments/${encodeURIComponent(assignmentId)}/file`, {
      headers: {
        Authorization: `Bearer ${token}`
      },
      ...(signal ? { signal } : {})
    });
  } catch (netErr) {
    if (signal?.aborted || netErr?.name === 'AbortError') {
      const err = new Error('Preview loading cancelled.');
      err.code = 'DOWNLOAD_CANCELLED';
      err.name = 'AbortError';
      throw err;
    }
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    const err = new Error(errorBody.error || `Failed to load assignment PDF (${response.status})`);
    err.code = errorBody.code || `HTTP_${response.status}`;
    err.status = response.status;
    throw err;
  }

  try {
    const blob = await readResponseAsBlob(response, 'application/pdf');
    if (blob.size === 0) {
      const err = new Error('The downloaded PDF file is empty (0 bytes).');
      err.code = 'EMPTY_FILE';
      throw err;
    }
    return blob;
  } catch (readErr) {
    if (signal?.aborted || readErr?.name === 'AbortError') {
      const err = new Error('Preview loading cancelled.');
      err.code = 'DOWNLOAD_CANCELLED';
      err.name = 'AbortError';
      throw err;
    }
    if (readErr?.code) throw readErr;
    const err = new Error('PDF download was interrupted before completing. Please click Retry.');
    err.code = 'STREAM_INTERRUPTED';
    throw err;
  }
}

/**
 * Fetches an authenticated student submission PDF as a Blob (for inline preview).
 * Reaches GET /api/submissions/:submissionId/file.
 *
 * @param {string} submissionId
 * @param {string} [overrideToken=null]
 * @returns {Promise<Blob>}
 */
export async function fetchSubmissionPdfBlob(submissionId, overrideToken = null, options = {}) {
  if (!submissionId) {
    throw new Error('submissionId is required.');
  }
  const signal = options?.signal || null;
  const token = await getAuthToken(overrideToken);
  const apiBase = getApiBaseUrl();

  let response;
  try {
    response = await fetch(`${apiBase}/api/submissions/${encodeURIComponent(submissionId)}/file`, {
      headers: {
        Authorization: `Bearer ${token}`
      },
      ...(signal ? { signal } : {})
    });
  } catch (netErr) {
    if (signal?.aborted || netErr?.name === 'AbortError') {
      const err = new Error('Preview loading cancelled.');
      err.code = 'DOWNLOAD_CANCELLED';
      err.name = 'AbortError';
      throw err;
    }
    const err = new Error(`Network error connecting to backend: ${netErr.message}`);
    err.code = 'SERVER_UNAVAILABLE';
    throw err;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    const err = new Error(errorBody.error || `Failed to load submission PDF (${response.status})`);
    err.code = errorBody.code || `HTTP_${response.status}`;
    err.status = response.status;
    throw err;
  }

  try {
    const blob = await readResponseAsBlob(response, 'application/pdf');
    if (blob.size === 0) {
      const err = new Error('The downloaded PDF file is empty (0 bytes).');
      err.code = 'EMPTY_FILE';
      throw err;
    }
    return blob;
  } catch (readErr) {
    if (signal?.aborted || readErr?.name === 'AbortError') {
      const err = new Error('Preview loading cancelled.');
      err.code = 'DOWNLOAD_CANCELLED';
      err.name = 'AbortError';
      throw err;
    }
    if (readErr?.code) throw readErr;
    const err = new Error('PDF download was interrupted before completing. Please click Retry.');
    err.code = 'STREAM_INTERRUPTED';
    throw err;
  }
}

export default {
  getApiBaseUrl,
  getStorageStatus,
  getGoogleAuthUrl,
  disconnectStorage,
  uploadAssignmentPdf,
  submitStudentAssignment,
  getStudentSubmissions,
  getAssignmentSubmission,
  getStudentAssignments,
  downloadAssignmentPdf,
  fetchAssignmentPdfBlob,
  getAssignmentSubmissions,
  downloadSubmissionPdf,
  fetchSubmissionPdfBlob,
  getSectionStudents
};

