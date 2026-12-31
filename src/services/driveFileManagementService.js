import { getApiBaseUrl, getAuthToken } from './studyMaterialService';

async function requestJson(url, options, fallbackMessage) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (err) {
    throw new Error('Unable to connect to the backend server. Please verify the Express backend is running.', { cause: err });
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    // Non-JSON response
  }

  if (!response.ok) {
    const error = new Error(data?.error || data?.message || `${fallbackMessage} (HTTP ${response.status})`);
    error.code = data?.code || 'API_ERROR';
    error.statusCode = response.status;
    error.data = data;
    throw error;
  }

  return data;
}

export async function renameDriveFolder(folderId, name) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  const data = await requestJson(
    `${apiBase}/api/study-materials/drive/folders/${encodeURIComponent(folderId)}/rename`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ name })
    },
    'Failed to rename folder.'
  );
  return data?.folder;
}

export async function moveDriveFolder(folderId, targetParentId) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  const data = await requestJson(
    `${apiBase}/api/study-materials/drive/folders/${encodeURIComponent(folderId)}/move`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ targetParentId: targetParentId || null })
    },
    'Failed to move folder.'
  );
  return data?.folder;
}

export async function trashDriveFolder(folderId) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  return await requestJson(
    `${apiBase}/api/study-materials/drive/folders/${encodeURIComponent(folderId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    },
    'Failed to move folder to trash.'
  );
}

export async function renameDriveFile(fileId, name) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  const data = await requestJson(
    `${apiBase}/api/study-materials/drive/files/${encodeURIComponent(fileId)}/rename`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ name })
    },
    'Failed to rename file.'
  );
  return data?.file;
}

export async function moveDriveFile(fileId, targetParentId) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  const data = await requestJson(
    `${apiBase}/api/study-materials/drive/files/${encodeURIComponent(fileId)}/move`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ targetParentId: targetParentId || null })
    },
    'Failed to move file.'
  );
  return data?.file;
}

export async function trashDriveFile(fileId) {
  const token = await getAuthToken();
  const apiBase = getApiBaseUrl();
  return await requestJson(
    `${apiBase}/api/study-materials/drive/files/${encodeURIComponent(fileId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    },
    'Failed to move file to trash.'
  );
}
