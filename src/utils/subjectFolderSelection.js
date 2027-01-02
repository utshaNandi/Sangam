/**
 * Pure async selection controller for Faculty Drive Library subject pills (F-07).
 * Separated from JSX so mount, account-switch, rapid-click, out-of-order response,
 * and unresolved-mapping behaviors can be tested directly without altering UI markup.
 */

export async function handleSubjectPillSelection({
  sub,
  isUploading,
  currentUid,
  isConnected,
  resolveSubjectFolderId,
  isMounted,
  getActiveUid,
  nextRequestId,
  isLatestRequest,
  ensureAttemptSet,
  isEnsuringRef,
  ensureMySubjectFolders,
  loadDriveTree,
  setSelectedSubjectId,
  setCurrentFolderId,
  setAssignedSubjects,
  setUploadError,
  setUploadSuccess,
  setViewError,
  resetUploadTracker
}) {
  if (!sub || isUploading) return { status: 'ignored' };

  setSelectedSubjectId(sub.id);
  setUploadError(null);
  setUploadSuccess(null);
  resetUploadTracker?.();

  const targetFid = resolveSubjectFolderId(sub);
  if (targetFid) {
    setCurrentFolderId(targetFid);
    return { status: 'navigated', driveFolderId: targetFid };
  }

  const label = `${sub.code ? `[${sub.code}] ` : ''}${sub.name}`;
  const attemptKey = `${currentUid || 'anon'}:${sub.id}`;

  if (!isConnected || isEnsuringRef.current || ensureAttemptSet.has(attemptKey)) {
    setViewError(
      `Folder for ${label} is not available in the active coursework root. If it resides in an older Google Drive root folder, administrator-approved reconciliation is required.`
    );
    return { status: 'unresolved_blocked' };
  }

  const requestUid = currentUid;
  const reqId = nextRequestId();
  const isStillValid = () =>
    Boolean(isMounted()) &&
    getActiveUid() === requestUid &&
    isLatestRequest(reqId);

  ensureAttemptSet.add(attemptKey);
  isEnsuringRef.current = true;
  try {
    const syncRes = await ensureMySubjectFolders();
    if (!isStillValid()) {
      return { status: 'stale_ignored' };
    }
    const matchProv = (syncRes?.provisioned || []).find((p) => p.subjectId === sub.id && p.driveFolderId);
    const matchDef = (syncRes?.deferred || []).find((d) => d.subjectId === sub.id);
    if (matchProv?.driveFolderId) {
      setAssignedSubjects((prev) =>
        prev.map((item) => (item.id === sub.id ? { ...item, driveFolderId: matchProv.driveFolderId } : item))
      );
      await loadDriveTree({ silent: false });
      if (!isStillValid()) {
        return { status: 'stale_ignored' };
      }
      setCurrentFolderId(matchProv.driveFolderId);
      return { status: 'provisioned_and_navigated', driveFolderId: matchProv.driveFolderId };
    }
    if (matchDef?.status === 'legacy_root') {
      setViewError(
        `The existing Drive folder for ${label} resides in a previous Sangam coursework root. It has been preserved intact without creating a duplicate.`
      );
      return { status: 'legacy_root' };
    }
    if (matchDef?.status === 'inaccessible') {
      setViewError(
        `The mapped Drive folder for ${label} could not be accessed in Google Drive. Existing metadata has been preserved without creating a duplicate.`
      );
      return { status: 'inaccessible' };
    }
    setViewError(`Folder for ${label} is currently unavailable in the active coursework root.`);
    return { status: 'unavailable' };
  } catch (err) {
    if (!isStillValid()) {
      return { status: 'stale_ignored' };
    }
    setViewError(err?.message || 'Unable to verify subject folder in Google Drive.');
    return { status: 'error' };
  } finally {
    if (isEnsuringRef.current) {
      isEnsuringRef.current = false;
    }
  }
}

export default {
  handleSubjectPillSelection
};
