import {
  browseDriveTree,
  createDriveFolder,
  uploadDriveFile,
  uploadToDriveFolder,
  fetchDriveFileBlob,
  fetchStudyMaterials,
  fetchStudyMaterialBlob,
  uploadStudyMaterial,
  publishFromDriveFile,
  updateStudyMaterial,
  deleteStudyMaterial,
} from '../../../services/studyMaterialService.js';
import { fetchMyAssignedSubjects } from '../../../services/subjectService.js';
import defaultAvatarUrl from './profile.svg';

const normalize = (str) => String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const CANONICAL_DEPARTMENT_MAP = {
  'CSE AI': 'Computer Science',
  CSE: 'Computer Science',
  'Computer Science': 'Computer Science',
  IT: 'Information Technology',
  'Information Technology': 'Information Technology',
  ECE: 'Electronics & Communication',
  'Electronics & Communication': 'Electronics & Communication',
  EE: 'Electrical Engineering',
  'Electrical Engineering': 'Electrical Engineering',
  ME: 'Mechanical Engineering',
  'Mechanical Engineering': 'Mechanical Engineering',
  CE: 'Civil Engineering',
  'Civil Engineering': 'Civil Engineering',
  BT: 'Biotechnology',
  Biotechnology: 'Biotechnology',
  Management: 'Management',
};

function matchesDepartment(a, b) {
  if (!a || !b) return false;
  const c1 = CANONICAL_DEPARTMENT_MAP[a] || a;
  const c2 = CANONICAL_DEPARTMENT_MAP[b] || b;
  return normalize(c1) === normalize(c2);
}

function matchesYear(a, b) {
  if (!a || !b) return false;
  return normalize(a) === normalize(b);
}

function matchesSection(a, b) {
  if (!a || !b) return false;
  return normalize(a) === normalize(b);
}

export function buildStudyTeacherProfile(userProfile) {
  const id = userProfile?.uid || userProfile?.id || '';
  const name = (userProfile?.name || userProfile?.fullName || 'Faculty').trim();
  const email = (userProfile?.email || '').trim();
  const avatar =
    (userProfile?.avatar || userProfile?.avatarUrl || userProfile?.photoURL || '').trim() ||
    defaultAvatarUrl;
  return { id, name, email, avatar };
}

export function buildStudyClassContext(group, userProfile) {
  const path = Array.isArray(group?.path) ? group.path : [];
  const institution = (path[0] || userProfile?.institution || '').trim();
  const department = (group?.department || path[1] || userProfile?.department || '').trim();
  const year = (group?.year || path[2] || '').trim();
  const rawSection = group?.section || (path.length > 3 ? path[3] : '');
  const isYearWide = Boolean(
    group?.isYearWide ||
      !rawSection ||
      String(group?.scope || '').toLowerCase().includes('common')
  );
  const section = isYearWide ? 'All Sections' : String(rawSection).trim();
  const id = [institution, department, year, isYearWide ? 'ALL' : section].join('|');

  return {
    id,
    institution,
    program: (group?.program || '').trim(),
    department,
    specialization: (group?.specialization || '').trim(),
    year,
    section,
    isYearWide,
  };
}

/**
 * Creates a real Sangam Repository adapter scoped strictly to the authenticated teacher
 * and active class. Connects to Sangam's authenticated backend services (Google Drive in
 * production, isolated offline MockGoogleDriveAdapter in local demo mode).
 */
export function createSangamStudyRepository({ teacher, group, explicitSubjectId = null }) {
  const fileSources = new Map();
  let assignedSubjectsCache = [];
  let driveConnected = true;
  let driveMockOnly = false;

  const resolveSubjectId = async () => {
    if (explicitSubjectId) return explicitSubjectId;
    if (!assignedSubjectsCache.length) {
      try {
        const res = await fetchMyAssignedSubjects();
        assignedSubjectsCache = Array.isArray(res) ? res : (res?.subjects || []);
      } catch {
        assignedSubjectsCache = [];
      }
    }
    const matching = assignedSubjectsCache.filter((entry) => {
      const sub = entry?.subject || entry;
      return (
        matchesDepartment(sub?.department || entry?.department, group.department) &&
        matchesYear(sub?.year || entry?.year, group.year)
      );
    });
    const first = matching[0];
    const subId = first?.subjectId || first?.subject?.id || first?.id || '';
    if (!subId) {
      throw new Error(
        `No assigned subject found for ${group.department} ${group.year}. Ask your Director to assign a subject before publishing.`
      );
    }
    return subId;
  };

  return {
    async load() {
      fileSources.clear();
      const [driveRes, matsRes, subjectsRes] = await Promise.all([
        browseDriveTree().catch((err) => {
          if (err?.code === 'DRIVE_NOT_CONNECTED' || err?.statusCode === 424) {
            return { connected: false, mockOnly: false, folders: [], files: [] };
          }
          throw err;
        }),
        fetchStudyMaterials({
          department: group.department || undefined,
          year: group.year || undefined,
          section: group.isYearWide ? undefined : group.section,
          scope: group.isYearWide ? 'year' : undefined,
        }),
        fetchMyAssignedSubjects().catch(() => []),
      ]);

      driveConnected = driveRes?.connected !== false;
      driveMockOnly = Boolean(driveRes?.mockOnly);
      assignedSubjectsCache = Array.isArray(subjectsRes)
        ? subjectsRes
        : (subjectsRes?.subjects || []);

      const folders = Array.isArray(driveRes?.folders) ? driveRes.folders : [];
      const driveFiles = Array.isArray(driveRes?.files) ? driveRes.files : [];
      const filesById = new Map();

      for (const df of driveFiles) {
        filesById.set(df.id, df);
        fileSources.set(df.id, { kind: 'drive', driveFileId: df.id });
      }

      const rawMaterials = Array.isArray(matsRes) ? matsRes : [];
      const materials = [];

      for (const m of rawMaterials) {
        if (!m?.isPublished) continue;
        if (m.status === 'unavailable') continue;
        if (group.isYearWide) {
          if (!(m.isYearWide === true || m.scope === 'year')) continue;
        } else {
          const scopeMatches =
            m.isYearWide === true ||
            m.scope === 'year' ||
            matchesSection(m.section, group.section);
          if (!scopeMatches) continue;
        }

        const driveId = m.driveFileId || '';
        const linkedFileId = driveId && filesById.has(driveId) ? driveId : `mat-file:${m.id}`;

        if (!filesById.has(linkedFileId)) {
          const createdMs = new Date(m.uploadedAt || m.createdAt || Date.now()).getTime() || Date.now();
          filesById.set(linkedFileId, {
            id: linkedFileId,
            parent: null,
            name: m.fileName || m.driveFileName || m.title || 'document.pdf',
            type: m.mimeType || 'application/pdf',
            size: Number(m.fileSizeBytes || 0),
            created: createdMs,
            modified: createdMs,
            storageRef: driveId || m.id,
            inDrive: false,
          });
          fileSources.set(linkedFileId, {
            kind: 'material',
            materialId: m.id,
            driveFileId: driveId || null,
          });
        } else {
          const existing = fileSources.get(linkedFileId);
          fileSources.set(linkedFileId, { ...existing, materialId: m.id });
        }

        const publishedMs = new Date(m.publishedAt || m.createdAt || Date.now()).getTime() || Date.now();
        materials.push({
          id: m.id,
          classId: group.id,
          teacherId: m.teacherUid || teacher.id,
          teacher: {
            id: m.teacherUid || teacher.id,
            name: m.teacherName || teacher.name,
            email: m.teacherEmail || teacher.email,
            avatar: m.teacherUid === teacher.id ? teacher.avatar : defaultAvatarUrl,
          },
          fileId: linkedFileId,
          driveFileId: driveId || null,
          title: m.title || m.fileName || 'Untitled Material',
          description: m.description || '',
          published: publishedMs,
          date: new Date(publishedMs).toISOString(),
          course: m.subjectName || m.subjectCode || `${group.department} ${group.year}`,
          canManage: m.teacherUid === teacher.id,
          isYearWide: Boolean(m.isYearWide === true || m.scope === 'year'),
          section: m.section || null,
        });
      }

      return {
        folders,
        files: Array.from(filesById.values()),
        materials,
        driveConnected,
        driveMockOnly,
      };
    },

    async blob(file) {
      const source = fileSources.get(file.id);
      if (source?.kind === 'material' && source.materialId) {
        return await fetchStudyMaterialBlob(source.materialId);
      }
      const driveId = source?.driveFileId || file.storageRef || file.id;
      try {
        return await fetchDriveFileBlob(driveId);
      } catch (err) {
        if (source?.materialId) {
          return await fetchStudyMaterialBlob(source.materialId);
        }
        throw err;
      }
    },

    async createFolder(name, parent) {
      if (!driveConnected) {
        throw new Error('Google Drive is not connected. Connect Google Drive in Settings to create folders.');
      }
      return await createDriveFolder({ name, parentId: parent });
    },

    async uploadFiles(files, parent, asDirectory = false, transferOptions = {}) {
      if (!driveConnected) {
        throw new Error('Google Drive is not connected. Connect Google Drive in Settings to upload files.');
      }
      const added = [];
      const failed = [];
      for (const file of files) {
        const relativePath = asDirectory ? (file.webkitRelativePath || '') : '';
        try {
          const uploaded = await uploadDriveFile({
            file,
            parentId: parent,
            relativePath,
            signal: transferOptions.signal || null,
            onProgress: transferOptions.onProgress || null,
            onStatusChange: transferOptions.onStatusChange || null,
            existingSessionId: files.length === 1 ? (transferOptions.existingSessionId || null) : null,
            onSessionCreated: transferOptions.onSessionCreated || null,
          });
          fileSources.set(uploaded.id, { kind: 'drive', driveFileId: uploaded.id });
          added.push(uploaded);
        } catch (err) {
          failed.push({
            name: file.name,
            error: err?.message || 'Upload failed',
            code: err?.code || '',
            rawError: err,
          });
          if (err?.code === 'UPLOAD_CANCELLED' || transferOptions.signal?.aborted) {
            break;
          }
        }
      }
      return { added, failed };
    },

    /**
     * Uploads a single local file attached through the subject-specific Study Material
     * composer/edit modal directly into the authorized subject's managed `Study Materials`
     * subfolder — regardless of what folder the left-side My Drive browser is viewing.
     */
    async uploadMaterialFile(file, transferOptions = {}) {
      if (!driveConnected) {
        throw new Error('Google Drive is not connected. Connect Google Drive in Settings to upload files.');
      }
      if (!file) {
        throw new Error('Select a file to upload.');
      }
      const subjectId = await resolveSubjectId();
      const fileName = String(file.name || '').toLowerCase();
      const isPdf = file.type === 'application/pdf' || fileName.endsWith('.pdf');

      const uploaded = isPdf
        ? await uploadToDriveFolder(subjectId, file, transferOptions)
        : await uploadDriveFile({
            file,
            parentId: null,
            subjectId,
            relativePath: '',
            signal: transferOptions.signal || null,
            onProgress: transferOptions.onProgress || null,
            onStatusChange: transferOptions.onStatusChange || null,
            existingSessionId: transferOptions.existingSessionId || null,
            onSessionCreated: transferOptions.onSessionCreated || null,
          });

      if (!uploaded?.id) {
        throw new Error('Upload succeeded without a confirmed Drive file ID.');
      }
      const now = Date.now();
      const normalized = {
        ...uploaded,
        id: uploaded.id,
        parent: uploaded.parent || uploaded.folderId || null,
        name: uploaded.name || file.name || 'document',
        type: uploaded.type || uploaded.mimeType || file.type || (isPdf ? 'application/pdf' : 'application/octet-stream'),
        size: Number(uploaded.size ?? uploaded.fileSizeBytes ?? file.size ?? 0),
        created: uploaded.created || now,
        modified: uploaded.modified || now,
        storageRef: uploaded.storageRef || uploaded.id,
        inDrive: true,
      };
      fileSources.set(normalized.id, { kind: 'drive', driveFileId: normalized.id });
      return normalized;
    },

    async publish({ file, title, description }) {
      if (!driveConnected) {
        throw new Error('Google Drive is not connected. Connect Google Drive in Settings before publishing.');
      }
      const cleanTitle = String(title || '').trim();
      const cleanDesc = String(description || '').trim();
      if (!cleanTitle || !file) {
        throw new Error('Choose a file and enter a title.');
      }
      const subjectId = await resolveSubjectId();

      if (file.localBlob instanceof Blob) {
        return await uploadStudyMaterial({
          file: file.localBlob,
          title: cleanTitle,
          description: cleanDesc,
          subjectId,
          department: group.department,
          year: group.year,
          scope: group.isYearWide ? 'year' : 'section',
          section: group.isYearWide ? null : group.section,
          category: 'Lecture Notes',
          isPublished: true,
          uploadSource: 'device_upload',
        });
      }

      return await publishFromDriveFile({
        subjectId,
        driveFileId: file.id,
        title: cleanTitle,
        description: cleanDesc,
        scope: group.isYearWide ? 'year' : 'section',
        section: group.isYearWide ? null : group.section,
        category: 'Lecture Notes',
        isYearWide: Boolean(group.isYearWide),
        allowCourseworkSubtree: true,
      });
    },

    async update({ materialId, title, description, driveFileId = null }) {
      if (!materialId) throw new Error('Material ID is required.');
      return await updateStudyMaterial({
        materialId,
        title: String(title || '').trim(),
        description: String(description || '').trim(),
        driveFileId: driveFileId || null,
      });
    },

    async remove(materialId) {
      if (!materialId) throw new Error('Material ID is required.');
      return await deleteStudyMaterial(materialId);
    },
  };
}

