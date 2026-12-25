# Project Sangam — Production Data Compatibility Plan (ADR-3 Pre-Deployment Gate)

**Status:** MANDATORY PRE-DEPLOYMENT GATE — Do NOT deploy Batch 1 `firestore.rules` or Express API to production until executed and reviewed  
**Date:** 2026-12-24  
**Read-Only Audit Tool:** [scripts/audit_institution_data.mjs](scripts/audit_institution_data.mjs)

---

## 1. Why This Gate Is Mandatory

During Batch 0 baseline testing, `tests/timetable_backend.test.mjs` **Case 34** explicitly proved that Project Sangam historically permitted a Director profile (`<redacted-director-email>` / `<redacted-director-uid>`) **with no `institution` field** to read and write timetable slots.

Under approved **ADR-3 (strict fail-closed `institution` isolation)**:
- `firestore.rules` now requires `hasValidInstitution(...)` on all Director/Faculty reads & writes across `users`, `teacher_allocations`, `attendance_records`, `attendance_sessions`, and `timetables`.
- All Express backend services (`googleDriveService.js`, `subjectService.js`, `studyMaterialService.js`, `announcementService.js`) now reject any caller or target record with a missing, empty, or mismatched `institution` (`403 MISSING_INSTITUTION` / `MISSING_RESOURCE_INSTITUTION` / `FORBIDDEN_INSTITUTION`).
- `DEFAULT_INSTITUTION` is **never** used as an authorization fallback.

**Impact:** Any existing production document missing a valid trimmed `institution` string **will immediately lose access** once Batch 1 is deployed.

---

## 2. Read-Only Audit Procedure

> **Strict Safety Rule:** Use a **read-only** service account credential (`roles/datastore.viewer`). Never use an Admin/Owner key for auditing, and never run write/migration scripts automatically without explicit approval.

### Step 1 — Run the Read-Only Audit Script
```bash
GOOGLE_APPLICATION_CREDENTIALS=/path/to/readonly-viewer-key.json \
  node scripts/audit_institution_data.mjs --confirm-read-only \
  > institution_audit_output.json
```
*(Remember to delete `institution_audit_output.json` afterward or keep it outside the repo — never commit exported IDs or data!)*

### Step 2 — What the Script Inspects (12 Tenant-Scoped Collections)
1. `users` (flags missing/null/empty/whitespace/non-string `institution`, records `role` — zero PII/emails printed!)
2. `teacher_allocations`
3. `attendance_records`
4. `attendance_sessions`
5. `timetables`
6. `announcements`
7. `assignments`
8. `submissions`
9. `subjects`
10. `teacher_subject_assignments`
11. `study_materials`
12. `faculty_subject_folders`

### Step 3 — Exit Codes
- `0` — **`[GATE PASS]`**: Every scanned document has a valid trimmed `institution` string. Safe to proceed to deployment order in Section 4.
- `2` — **`[GATE WARNING]`**: One or more incompatible documents found (review `distinctValues` and `sampleFlaggedDocs` in JSON output). **Stop deployment and seek explicit remediation approval.**
- `1` — Configuration or runtime error.

### Step 4 — Also Check Inconsistent Institution Identifiers Manually
Review `summary.distinctInstitutions` in the JSON output for casing/whitespace/alias variants such as:
- `'UEMK'` vs `'uemk'` vs `'UEM Kolkata'` vs `'UEMK '`
Since fail-closed matching uses **exact trimmed string equality**, inconsistent variants across collections will cause false `403` denials.

### Step 5 — Check Legacy Department-Less Allocations
Also verify whether any `teacher_allocations` documents use the legacy ID format `{teacherUid}_{year}_{section}` (missing a `department` field), as future hardening will remove legacy fallback matching once all allocations carry explicit `department` and `institution`.

---

## 3. Remediation Policy (Requires Separate Approval!)

If the audit exits with code `2`:
1. **Do NOT** auto-backfill or weaken `firestore.rules`.
2. Export a timestamped **Firestore backup** before any data change.
3. Produce a targeted, reviewed list of exact document IDs + proposed canonical `institution` value (verified against actual institutional records by the project owner).
4. Execute any approved remediation via a dry-run-first script (`--dry-run` default, explicit `--apply` flag) and re-run `audit_institution_data.mjs --confirm-read-only` until exit code is `0`.

---

## 4. Safe Deployment Order (After Gate Passes!)

Deploying frontend queries and stricter rules in the wrong order causes temporary `permission-denied` errors. Always deploy in this exact order:

1. **Pre-check:** `audit_institution_data.mjs --confirm-read-only` exits `0`.
2. **Deploy Frontend First:** Updated `DirectorViews.jsx`, `DirectorSubjectsView.jsx`, `DirectorTimetableView.jsx`, and `attendanceService.js` queries (now passing `where('institution', '==', ...)`). *(100% compatible with BOTH old and new rules!)*
3. **Deploy Express Backend:** Updated `server.js`, `firebaseAdmin.js`, `academicMatchers.js`, routes, and services. *(Verify Vercel env vars `TOKEN_ENCRYPTION_KEY`, Firebase Admin creds, and `ALLOWED_ORIGINS` are set before deploying — prod now fails fast if missing!)*
4. **Deploy `firestore.rules`:** Strict fail-closed ADR-3 rules.
5. **Run Post-Deploy Smoke Checks:** Same-institution Director listing, faculty roster, student submission, cross-origin `PATCH`, disallowed-origin CORS `403`, unauth `/api/storage/google/auth-url` `401`, student `/api/storage/google/auth-url` `403`.

### Rollback Procedure
- If unexpected `permission-denied` occurs after Step 4: immediately revert `firestore.rules` to commit `48b577e` (via `git show 48b577e:firestore.rules`) while diagnosing affected doc IDs via the read-only audit script.
- If Express fails startup in Step 3: verify missing env vars in Vercel Dashboard (`TOKEN_ENCRYPTION_KEY`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` or `GOOGLE_APPLICATION_CREDENTIALS`). Never bypass the fail-fast check in production.
