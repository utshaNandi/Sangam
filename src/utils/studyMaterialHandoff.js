/**
 * Shared pure helpers for routing Faculty Drive files into the existing
 * root-level Study Material workflow (StudyMaterialHost -> StudyMaterialRef)
 * without blank pages, premature handoff unmounts, or silent section defaults.
 */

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

function norm(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function matchesDepartment(a, b) {
  if (!a || !b) return false;
  const c1 = CANONICAL_DEPARTMENT_MAP[a] || a;
  const c2 = CANONICAL_DEPARTMENT_MAP[b] || b;
  return norm(c1) === norm(c2);
}

function matchesYear(a, b) {
  if (!a || !b) return false;
  return norm(a) === norm(b);
}

/**
 * Returns unique authorized sections for a subject based on real teacher allocations.
 */
export function getAuthorizedSectionsForSubject(allocations = [], subject = null) {
  if (!Array.isArray(allocations) || !subject?.department || !subject?.year) {
    return [];
  }
  const seen = new Set();
  const sections = [];
  for (const alloc of allocations) {
    if (!alloc || alloc.authorized === false) continue;
    if (!matchesDepartment(alloc.department, subject.department)) continue;
    if (!matchesYear(alloc.year, subject.year)) continue;
    const sec = String(alloc.section || '').trim();
    if (!sec) continue;
    const key = norm(sec);
    if (!seen.has(key)) {
      seen.add(key);
      sections.push(sec);
    }
  }
  return sections.sort((a, b) => a.localeCompare(b));
}

/**
 * Normalizes publication entries attached to a Drive file from either
 * `file.publications` (array) or `browseDriveTree()`'s top-level fields
 * (`materialId`, `scope`, `section`, `isYearWide`, `subjectId`).
 */
export function getFilePublicationsList(file) {
  if (!file) return [];
  if (Array.isArray(file.publications) && file.publications.length > 0) {
    return file.publications.map((p) => ({
      id: p.id || p.materialId || null,
      title: p.title || file.name || 'Published Material',
      subjectId: p.subjectId || file.subjectId || null,
      department: p.department || null,
      year: p.year || null,
      scope: p.isYearWide || p.scope === 'year' ? 'year' : 'section',
      section: p.isYearWide || p.scope === 'year' ? null : (p.section || null),
      isYearWide: Boolean(p.isYearWide || p.scope === 'year'),
    }));
  }
  if (file.isPublished || file.materialId) {
    const isYearWide = Boolean(file.isYearWide || file.scope === 'year');
    return [
      {
        id: file.materialId || null,
        title: file.title || file.name || 'Published Material',
        subjectId: file.subjectId || null,
        department: file.department || null,
        year: file.year || null,
        scope: isYearWide ? 'year' : 'section',
        section: isYearWide ? null : (file.section || null),
        isYearWide,
      },
    ];
  }
  return [];
}

/**
 * Builds and validates a Study Material handoff payload for either
 * `publish` (private draft) or `manage` (already published file).
 * Never silently defaults to an arbitrary section when multiple exist.
 */
export function buildStudyMaterialHandoffPayload({
  file,
  subject,
  authorizedSections = [],
  selectedSection = '',
  selectedPublicationId = '',
}) {
  if (!file?.id) {
    return { payload: null, error: 'Select a valid Drive file before continuing.' };
  }

  const isPublished = Boolean(file.isPublished);
  const publications = getFilePublicationsList(file);

  if (isPublished) {
    const chosenPub =
      (selectedPublicationId && publications.find((p) => p.id === selectedPublicationId)) ||
      publications[0] ||
      null;
    const department = chosenPub?.department || subject?.department || '';
    const year = chosenPub?.year || subject?.year || '';
    const subjectId = chosenPub?.subjectId || subject?.id || file.subjectId || null;
    if (!department || !year) {
      return { payload: null, error: 'Select the subject for this published file before opening Study Material.' };
    }
    const isYearWide = Boolean(chosenPub?.isYearWide || (!chosenPub?.section && chosenPub?.scope === 'year'));
    const section = isYearWide ? null : (chosenPub?.section || null);
    return {
      error: null,
      payload: {
        preselectedSubjectId: subjectId,
        department,
        year,
        section,
        isYearWide,
        scope: isYearWide ? 'Common to all sections' : (section || 'Common to all sections'),
        preselectedDriveFile: {
          id: file.id,
          name: file.name || 'Document.pdf',
          type: file.type || file.mimeType || 'application/pdf',
          size: Number(file.size || 0),
          parent: file.parent || null,
          isPublished: true,
        },
        targetMaterialId: chosenPub?.id || null,
        mode: 'manage',
        sourceTab: 'Drive',
      },
    };
  }

  // Publish mode (private draft -> requires subject + explicit section choice)
  if (!subject?.department || !subject?.year) {
    return { payload: null, error: 'Choose an assigned subject for this file before publishing.' };
  }

  const cleanSelected = String(selectedSection || '').trim();
  const isYearWideChoice = cleanSelected === '__YEAR_WIDE__';
  let resolvedSection = null;
  let resolvedYearWide = false;

  if (isYearWideChoice) {
    resolvedYearWide = true;
  } else if (cleanSelected) {
    if (authorizedSections.length > 0 && !authorizedSections.includes(cleanSelected)) {
      return { payload: null, error: 'Selected section is not authorized for your account.' };
    }
    resolvedSection = cleanSelected;
  } else if (authorizedSections.length === 1) {
    resolvedSection = authorizedSections[0];
  } else if (authorizedSections.length > 1) {
    return { payload: null, error: 'Select a target section (or Year-Wide) before opening Study Material.' };
  } else {
    return { payload: null, error: 'No authorized class section is assigned for this subject yet.' };
  }

  return {
    error: null,
    payload: {
      preselectedSubjectId: subject.id || null,
      department: subject.department,
      year: subject.year,
      section: resolvedSection,
      isYearWide: resolvedYearWide,
      scope: resolvedYearWide ? 'Common to all sections' : resolvedSection,
      preselectedDriveFile: {
        id: file.id,
        name: file.name || 'Document.pdf',
        type: file.type || file.mimeType || 'application/pdf',
        size: Number(file.size || 0),
        parent: file.parent || null,
        isPublished: false,
      },
      targetMaterialId: null,
      mode: 'publish',
      sourceTab: 'Drive',
    },
  };
}

/**
 * Builds the root-level `fullscreenStudyMaterialGroup` object consumed by
 * `TeacherApp -> StudyMaterialHost -> StudyMaterialRef`.
 */
export function buildFullscreenStudyMaterialGroupFromHandoff(handoff, institution) {
  const inst = String(institution || '').trim();
  if (!handoff?.department || !handoff?.year || !inst) {
    return null;
  }
  const isYearWide = Boolean(handoff.isYearWide || (!handoff.section && handoff.mode !== 'section'));
  const section = isYearWide ? undefined : (String(handoff.section || '').trim() || undefined);
  const path = section
    ? [inst, handoff.department, handoff.year, section]
    : [inst, handoff.department, handoff.year];

  return {
    name: 'Study Material',
    isStudyMaterial: true,
    path,
    department: handoff.department,
    year: handoff.year,
    section,
    isYearWide: !section,
    scope: !section ? 'Common to all sections' : section,
    subjectId: handoff.preselectedSubjectId || null,
    handoff,
  };
}

/**
 * Produces a stable token identifying a single handoff request so
 * `StudyMaterialRef` consumes it exactly once without remount loops.
 */
export function buildHandoffToken(handoff) {
  if (!handoff || !handoff.mode) return '';
  return [
    handoff.mode,
    handoff.preselectedSubjectId || '',
    handoff.department || '',
    handoff.year || '',
    handoff.isYearWide ? 'ALL' : (handoff.section || ''),
    handoff.preselectedDriveFile?.id || '',
    handoff.targetMaterialId || '',
  ].join('|');
}

/**
 * Resolves the initial dialog action when `StudyMaterialRef` finishes loading
 * its catalog for a Faculty Drive handoff.
 */
export function resolveInitialHandoffAction({ handoff, catalog }) {
  if (!handoff || !catalog) return { type: 'none' };
  const files = Array.isArray(catalog.files) ? catalog.files : [];
  const materials = Array.isArray(catalog.materials) ? catalog.materials : [];
  const fileId = handoff.preselectedDriveFile?.id || '';

  if (handoff.mode === 'manage') {
    const matched =
      (handoff.targetMaterialId && materials.find((m) => m.id === handoff.targetMaterialId)) ||
      (fileId && materials.find((m) => m.driveFileId === fileId || m.fileId === fileId)) ||
      null;
    if (matched) {
      return { type: 'open_edit', post: matched, notice: '' };
    }
    return {
      type: 'not_found',
      notice: 'Selected publication was not found in this class view. You can review your materials below.',
    };
  }

  if (handoff.mode === 'publish' && fileId) {
    const existingMat = materials.find((m) => m.driveFileId === fileId || m.fileId === fileId) || null;
    if (existingMat) {
      return {
        type: 'open_edit',
        post: existingMat,
        notice: 'This file is already published in this class. Manage it below.',
      };
    }
    const foundFile = files.find((f) => f.id === fileId) || null;
    const targetFile = foundFile || {
      id: fileId,
      name: handoff.preselectedDriveFile?.name || 'Document.pdf',
      type: handoff.preselectedDriveFile?.type || 'application/pdf',
      size: Number(handoff.preselectedDriveFile?.size || 0),
      parent: handoff.preselectedDriveFile?.parent || null,
      inDrive: true,
    };
    return {
      type: 'open_composer',
      file: targetFile,
      folderId: targetFile.parent || '',
      notice: '',
    };
  }

  return { type: 'none' };
}
