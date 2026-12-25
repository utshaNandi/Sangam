# Project Sangam — Master Backend Development Roadmap

**Status:** IN PROGRESS — Phases 0, 1, 1.5, and Phase 2 P0.2/P0.4 COMPLETE & VERIFIED  
**Last Updated:** 2026-12-24 (Post-Batch 2)  
**Project Root:** `C:\Users\user\Downloads\Sangam-main\Sangam-main`  
**Related Docs:** [BACKEND_AUDIT_REPORT.md](BACKEND_AUDIT_REPORT.md) | [ARCHITECTURAL_DECISIONS.md](ARCHITECTURAL_DECISIONS.md) | [P0_IMPLEMENTATION_PLAN.md](P0_IMPLEMENTATION_PLAN.md) | [BACKEND_PROGRESS_TRACKER.md](BACKEND_PROGRESS_TRACKER.md) | [BATCH_1_IMPLEMENTATION_REPORT.md](BATCH_1_IMPLEMENTATION_REPORT.md) | [BATCH_1_5_IMPLEMENTATION_REPORT.md](BATCH_1_5_IMPLEMENTATION_REPORT.md) | [BATCH_2_IMPLEMENTATION_REPORT.md](BATCH_2_IMPLEMENTATION_REPORT.md)

---

## Roadmap Overview

```mermaid
flowchart LR
  P0["Phase 0: Env Recovery & Baseline (0.5-1d)"] --> P1["Phase 1: P0 Security & Auth Isolation (2-3d)"]
  P1 --> P2["Phase 2: Input, Upload & Auth Hardening (1.5-2d)"]
  P2 --> P3["Phase 3: DB Indexes & API Performance (3-4d)"]
  P3 --> P4["Phase 4: Pending Core Features (7-10d)"]
  P2 --> P5["Phase 5: Testing, CI & Observability (3-4d)"]
  P4 --> P6["Phase 6: Deployment & Prod Readiness (2-3d)"]
  P5 --> P6
```

**Estimated Total Stabilization-to-Production Timeline:** **~19–27 engineering days** (~4–5.5 weeks for 1 engineer; faster with parallel work after Phase 2).  
*MVP Pilot Milestone (secure, verified, indexed, existing features working reliably):* achievable at **end of Phase 3 + minimal Phase 5 CI (~7–10 days)**.

---

## Phase 0 — Development Environment & Verification Baseline ✅ COMPLETE (`48b577e`, `c98fda7`)
**Estimated Effort:** 0.5–1 day  
**Dependencies:** User confirmation on Git setup & installing dependencies (`npm ci`).

### Tasks
1. Confirm/restore version control safely (check if remote repo exists before `git init`; keep `.githooks/pre-commit` active).
2. Run `npm ci` (never production creds); run `npm audit --omit=dev` (report only).
3. Create local untracked `.env.local` using fresh local `TOKEN_ENCRYPTION_KEY` and test project ID (`sangam-30ac8-test`).
4. Update `.env.example` with all undocumented backend env vars (`GEMINI_API_KEY`, `GEMINI_MODEL`, `FALLBACK_ENCRYPTION_KEYS`, `MAX_*_FILE_SIZE`, `DEFAULT_INSTITUTION`, `TEST_MODE`).
5. Verify Java + Firebase Emulator Suite (`127.0.0.1:8080`).
6. Run & record baseline results for:
   - 23 pure-Node tests in `tests/`
   - 8 Firestore rules tests (`test_security_rules.mjs` + 7 in `tests/`)
   - `npm run lint` (recording backend `globals.node` gap)
   - `npm run build`
   - `npm run audit:secrets:test` & `npm run audit:secrets`

### Measurable Completion Criteria
- `npm ci` completes cleanly.
- Baseline report documents exact pass/fail count across all 32 test files, lint, and Vite build.
- Zero production credentials or production database connections used locally.

### Expected Outcome
Reproducible, safe local development and testing baseline enabling regression-free security fixes.

---

## Phase 1 — Critical Security Fixes (P0.1, P0.2, P0.3) ✅ COMPLETE (`8065138`, `d0dcaa6`, `d1f4514`, `5bbd796`)
**Estimated Effort:** 2–3 days  
**Dependencies:** Phase 0; approval of ADR-3 (multi-tenant model) & ADR-5 (similarity direction).

### Tasks
1. **P0.1 — Express Perimeter:** Add `'PATCH'` to `corsOptions.methods` (`server.js:67`); add `helmet`, `express-rate-limit`, `express.json({ limit: '1mb' })`, global JSON error handler, prod fail-fast startup validation (`server.js`, `firebaseAdmin.js`), and graceful shutdown.
2. **P0.2 — Similarity Lockdown:** Put `verifyFirebaseToken` + faculty/director role check + rate limit on `POST /api/similarity`; enforce PDF limits/MIME/ext/`%PDF-` magic bytes; guarantee `finally` cleanup; switch to `GEMINI_MODEL || 'gemini-3.1-pro-preview'`; remove fabricated `85%` fallback (return `503`/`502`).
3. **P0.3 — Auth & Multi-Tenant Isolation:**
   - Extract `server/utils/academicMatchers.js` with strict non-substring `extractSectionCode()` / `isMatchingSection()`.
   - Remove `.endsWith()` matching in `googleDriveService.js:3216` & `attendanceService.js:135-136`.
   - Remove `userAllocations.length === 0` department-wide fallback bypass in `googleDriveService.js:2685`.
   - Enforce fail-closed `institution` checks in `subjectService.js`, `studyMaterialService.js`, `googleDriveService.js`, `storageRoutes.js:894-899`, `subjectRoutes.js:23-31,66-72`, and `firestore.rules:399` (`users` `allow list`).
   - Update `DirectorViews.jsx`, `DirectorSubjectsView.jsx`, `DirectorTimetableView.jsx` to include `where('institution', '==', inst)` before tightening rules.
   - Fix `studyMaterialService.js:1071-1084` (`getStudyMaterialById` dept check for non-owner faculty).
   - Restrict `GET /api/storage/google/auth-url` to active `faculty`/`teacher`/`director`.
   - Explicitly declare default-deny blocks in `firestore.rules` for the 8 undocumented server-only collections.
   - Standardize `isMatchingYear()` in `googleDriveService.js:1942,2382`.

### Measurable Completion Criteria
- Cross-origin `OPTIONS`/`PATCH` preflight returns `204` with `PATCH` allowed.
- Unauthenticated `/api/similarity` returns `401`; missing `GEMINI_API_KEY` returns `503` (zero fake `85%`).
- 100% of new negative security regression tests pass (revoked faculty `403`, `'Sec AB' ≠ 'Sec B'`, cross-institution `403`, student `/auth-url` `403`).
- All baseline passing tests remain green.

### Expected Outcome
Closes all critical and high-severity unauthorized-access, CORS, and AI-abuse vulnerabilities.

---

## Phase 2 — Authentication, Input Validation & Data Integrity (P0.4 + P1.2) — 🟡 P0.4 COMPLETE (`792a474`, `0d8aba1`); P1.2 PENDING
**Estimated Effort:** 1.5–2 days  
**Dependencies:** Phase 1; approval of ADR-4 (attachment storage transitional rule).

### Tasks
1. **Auth Middleware (`authMiddleware.js`):** Fail closed (`503`) on revocation-check credential errors in production; add `NODE_ENV === 'test' || TEST_MODE === 'true'` guard on `setCustomAuthService`; sanitize prod `401` error messages; move anti-spoofing checks post-`multer` and cover `req.query`.
2. **Dependency Fix:** Add `google-auth-library` directly to `package.json` `dependencies`.
3. **File Validation (`server/utils/fileValidation.js`):** Strict MIME + ext + `%PDF-` magic-byte checks across assignments, submissions, Drive draft uploads (fix `||` bug at `studyMaterialService.js:1559`), and study material uploads (with explicit safe allowlist if non-PDFs are supported); align client/server max upload limits (`storageService.js` vs `storageRoutes.js`).
4. **Announcement Attachments (`announcementService.js`):** Block `javascript:`, `vbscript:`, `data:text/html`, `data:image/svg+xml`; allow `https://` URLs; cap transitional safe image/PDF `dataUrl` at ≤500 KB until Phase 4 Drive migration; validate `category` allowlist.
5. **Attendance & Schema Bug Fixes (`attendanceService.js`, `firestore.rules`):**
   - Fix destructive `rollbackBatch.delete()` overwrite bug (`attendanceService.js:294-298`).
   - Fix `fetchStudentsForSection` department alias query (`attendanceService.js:113`).
   - Make `saveSingleStudentAttendance` session-total updates transactional (`runTransaction`).
   - Add `roll`, `enrollmentNo`, `studentId` to `isValidUserSchema` (`firestore.rules:96`).
6. **Frontend Wrapper Fixes (`src/services/storageService.js`):** Pass `subject` & `checkSimilarity` in `uploadAssignmentPdf` FormData; accept `overrideToken` in `getAuthToken`.

### Measurable Completion Criteria
- Spoofed `.html`/`.svg`/`.exe` uploads rejected with `400` on every upload endpoint.
- `javascript:` / oversized `dataUrl` attachments rejected with `400`/`413`.
- Revocation credential failure returns `503` in prod.
- `attendanceService` rollback test preserves pre-existing records; concurrent single-student marks produce exact counts.
- `google-auth-library` declared explicitly in `package.json`.

### Expected Outcome
Fail-closed auth, hardened upload/input validation, and safe attendance writes.

---

## Phase 3 — Database Indexing, Scalability & API Performance (P1.1 + P1.5)
**Estimated Effort:** 3–4 days  
**Dependencies:** Phase 1 & Phase 2.

### Tasks
1. Create **`firestore.indexes.json`** and wire it into `firebase.json` covering all composite queries (`timetables`, `subjects`, `teacher_subject_assignments`, `study_materials`, `attendance_records`, `users`, `announcements`).
2. **Eliminate Full-Collection Scans:**
   - Scope `getAssignmentsForUser` (`googleDriveService.js:2423`) with `.where('institution', '==', ...)` + role-specific filters & pagination.
   - Scope `getStudentsForSection` (`googleDriveService.js:3069`) by `institution` + `department` (or normalized canonical field).
   - Remove full-collection fallback scan in `announcementService.js:514,559,1009`; paginate directly via Firestore queries/cursors.
3. **Eliminate N+1 Drive API Calls (`studyMaterialService.js:728-747,830-842`):**
   - Replace serial `for`-loop Drive checks with bounded concurrency (e.g., pool of 5) + short-TTL verification cache (`lastVerifiedAt`, 60–120s) to avoid Drive `429` rate limits and cut latency.
4. **Serverless TTL Cleanup:** Replace `setInterval` (`googleDriveService.js:244`) with a protected cron endpoint (`GET /api/internal/cleanup`, `CRON_SECRET` bearer header) configured in `vercel.json` to purge expired `oauth_states`, `upload_idempotency`, and `submission_idempotency` docs.
5. **Distributed Lock for Subject Folders:** Add Firestore lease (`subjectFolderLockUntil`) alongside in-memory `subjectFolderLocks` (`subjectService.js:50`).
6. **Optional Read-Only Check Script:** Utility to flag any orphaned Drive files or legacy docs missing `institution` / `department`.

### Measurable Completion Criteria
- Zero full-collection scans on `assignments`, `announcements`, `teacher_allocations`, or `users` in hot request paths.
- `firestore.indexes.json` validated against Firestore Emulator and ready for `firebase deploy --only firestore:indexes`.
- Listing 30 cached study materials executes in <2s with 0 unnecessary Drive metadata calls.
- Cleanup endpoint rejects unauth calls with `401` and deletes expired state docs safely.

### Expected Outcome
Predictable Firestore costs, fast API response times, and safe multi-instance Vercel serverless operation.

---

## Phase 4 — Pending Core Backend Features & Refactoring (P1.3, P1.4, P2.1, P2.4)
**Estimated Effort:** 7–10 days  
**Dependencies:** Phase 3; approval of ADR-1, ADR-2, ADR-4, ADR-5.

### Tasks
1. **Announcement Drive Attachments (ADR-4):** Multipart upload to connected Google Drive + authenticated download proxy; remove transitional `dataUrl` support from `AnnouncementPage.jsx` and `announcementService.js`.
2. **Lifecycle CRUD & Grading:**
   - `PATCH`/`DELETE /api/assignments/:assignmentId` (edit / soft-archive).
   - `PATCH /api/submissions/:submissionId/grade` (marks, feedback, gradedAt, gradedBy).
   - `PATCH`/`DELETE /api/announcements/:id` (edit / soft-delete).
   - Soft-delete/archive option for `studyMaterialService.deleteStudyMaterial` (preserving lifecycle history).
3. **Remove Remaining Frontend Mock Fallbacks:**
   - Connect `StudentDashboard.jsx` to `getStudentAssignments()`.
   - Connect `OfficialGroupView.jsx` to live announcements API (or retire if superseded).
   - Remove `handleSaveFallback()` fake local assignment creation in `TeacherViews.jsx:885`.
   - Remove `localStorage` fallback keys from `AnnouncementPage.jsx:66-68`.
4. **Drive-Backed Similarity Jobs (ADR-5 Phase 4):**
   - `POST /api/assignments/:assignmentId/similarity/compare` pulling PDFs directly from Google Drive.
   - Persist/cache results in `similarity_reports` keyed by `{assignmentId}_{subA}_{subB}` (avoid duplicate Gemini billing).
   - Replace seeded random scores in `SimilarityCheckView.jsx` with real API integration and honest empty/error/loading states.
5. **Admin APIs & Role Alignment (ADR-1):**
   - Build `/api/admin/staff-whitelist` and `/api/admin/users` (Director-only, institution-scoped, audited) to manage `authorized_staff`/`authorized_roles`, student approvals (including `roll`/`enrollmentNo`), and account activation/deactivation.
   - Implement approved `'hod'` decision consistently across rules, auth, and services.
6. **Timetable Conflict Detection (ADR-2):** Cross-class teacher & room double-booking validation (via Express write endpoint if ADR-2 Option C approved) + linking slots to `subjects` collection + externalizing hardcoded `DEPARTMENTS`/`YEARS`/`SECTIONS`.
7. **Service Decomposition (P2.1):** Split 3,231-line `googleDriveService.js` into `oauthStateManager.js`, `driveClient.js`, `assignmentService.js`, `submissionService.js`, `studentDirectoryService.js`; centralize `userProfileGuard.js` and a single frontend `apiClient.js`; consolidate redundant route aliases (e.g., `/api/submissions/submissions/upload`).

### Measurable Completion Criteria
- Zero mock/random data displayed in any active Student/Teacher/Director workflow.
- Admin can onboard/whitelist staff and approve students without touching Firebase Console.
- Repeated similarity pair requests hit Firestore cache without re-invoking Gemini.
- Every backend service file <600–700 lines with zero duplicated matchers or API clients.

### Expected Outcome
Feature-complete, maintainable, cohesive backend with 100% live data flows.

---

## Phase 5 — Testing, CI/CD & Observability (P2.2 + P2.3)
**Estimated Effort:** 3–4 days  
**Dependencies:** Can begin CI basics right after Phase 2; full observability & coverage wrap up alongside Phase 4.

### Tasks
1. Add `"test"`, `"test:backend"`, `"test:rules"`, and `"test:coverage"` scripts to `package.json`.
2. Update `eslint.config.js` with `globals.node` for `server.js`, `server/**`, `scripts/**`, `tests/**`, and resolve all backend lint errors.
3. Add **`.github/workflows/ci.yml`** running on push/PR: `npm ci`, `npm run lint`, `npm run build`, backend unit/integration tests with coverage, Firestore Emulator rules tests, and `npm audit --omit=dev` (non-blocking warning or high/critical gate).
4. **Structured Logging & Audit Trail:** Integrate `pino` (JSON logs with `requestId`, `method`, `path`, `statusCode`, `durationMs`, redacted headers/tokens) + append-only `audit_logs` collection for privileged mutations (whitelist edits, approvals, allocation changes, material publish/delete, grading).
5. **Error Monitoring:** Wire Sentry (or equivalent) optional DSN integration for unhandled exceptions & 5xx spikes.
6. **Encryption Key Rotation CLI (P3.2):** Document `FALLBACK_ENCRYPTION_KEYS` workflow, restrict `validateKey` against low-entropy UTF-8 passphrases, and add a dry-run-capable re-encryption script for `faculty_storage_integrations`.

### Measurable Completion Criteria
- Green CI pipeline on every PR (lint + build + unit tests + Firestore rules tests).
- Target backend test coverage: **≥80% line coverage** on `server/middleware/`, `server/utils/`, `server/services/`.
- Sensitive mutations emit immutable `audit_logs` records; zero tokens/secrets appear in logs.

### Expected Outcome
Continuous regression protection, production visibility, and compliance-ready audit trail.

---

## Phase 6 — Deployment, Documentation & Production Readiness (P3.1 + Launch)
**Estimated Effort:** 2–3 days  
**Dependencies:** Phases 1–5 complete.

### Tasks
1. **Production Environment Checklist:** Verify separate Firebase project (`prod` vs `staging`), Vercel env vars (`TOKEN_ENCRYPTION_KEY`, Firebase Admin cert, `GOOGLE_CLIENT_ID/SECRET/REDIRECT_URI`, `ALLOWED_ORIGINS`, `FRONTEND_URL`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `CRON_SECRET`, `DEFAULT_INSTITUTION`), Google OAuth verification status & authorized redirect URIs, and Firebase App Check evaluation.
2. **Deploy Order:** (1) `firestore.indexes.json` → (2) backup/check existing Firestore docs → (3) deploy Express API (`api/index.js`) & frontend bundle → (4) deploy `firestore.rules` → (5) run smoke tests against staging/prod (`GET /api/health`, auth verify, OAuth connect, assignment upload/download, submission, announcement, study material, rate limit check, disallowed-origin CORS check).
3. **Repo Cleanup & Documentation:** Remove root scratch files (`fix.js`, `out*.txt`, `eye_shapes.txt`, `face_map.txt`, `precise.txt`, `sclera*.txt`, `recolor.html`, `test_eyes.html`, `screenshot*.png`, `face_crop.png`, `director.png`); replace boilerplate `README.md` with setup, architecture, env vars, and deployment docs; publish OpenAPI 3.1 spec (`docs/openapi.yaml`).
4. **Incident Response & Backup Runbook:** Enable scheduled Firestore backups (PITR / daily exports) and document secret rotation + rollback steps.
5. **Re-Audit Gate:** Re-run full security & load smoke test before opening to full institution traffic.

### Measurable Completion Criteria
- All staging & production smoke tests pass with zero 5xx errors and zero CORS/index errors.
- Scheduled Firestore exports verified; rollback runbook tested once on staging.
- Clean repo root, up-to-date `README.md`, and complete OpenAPI spec.

### Expected Outcome
Verified, monitored, documented, production-ready Project Sangam backend.
