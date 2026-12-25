# Project Sangam — Architectural Decisions Record (ADR)

**Status:** PROPOSED — Pending explicit user approval before implementation  
**Date:** 2026-12-24  
**Project Root:** `C:\Users\user\Downloads\Sangam-main\Sangam-main`  
**Source Audit:** [BACKEND_AUDIT_REPORT.md](BACKEND_AUDIT_REPORT.md)

This document analyzes the five core architectural decisions identified in Section 11 of the backend audit. No decision below is finalized until explicitly approved.

---

## ADR Summary Matrix

| ADR | Decision | Current State | Recommended Approach | Status |
|---|---|---|---|---|
| **ADR-1** | HOD Role & Permission Hierarchy | Half-implemented in `announcementService.js` only | **Option B:** Formalize `'hod'` cleanly as a department-scoped role **only if** needed for MVP; otherwise **Option A (recommended for stabilization):** feature-flag/defer `'hod'` provisioning and align schemas/rules cleanly | Pending Approval |
| **ADR-2** | Direct Firestore vs. Express API for Attendance & Timetables | Direct client→Firestore governed by `firestore.rules` | **Option A:** Keep real-time direct Firestore for Attendance & Timetables *for now*, harden rules & client transactions, and re-evaluate Express migration only if mobile/external clients or server-side conflict enforcement require it | Pending Approval |
| **ADR-3** | Single-Tenant vs. Multi-Tenant Architecture | Hybrid drift: `'UEMK'` defaults + partial `institution` checks (several fail-open) | **Option B:** Strict **institution-scoped multi-tenant isolation** (fail-closed on missing `institution`, zero silent cross-institution access) while supporting single-institution deployments via config (`DEFAULT_INSTITUTION`) | Pending Approval |
| **ADR-4** | Announcement Attachment Storage | Frontend (`AnnouncementPage.jsx`) base64-encodes files as `dataUrl` inside JSON → Firestore doc | **Option B:** Store announcement files in the author's connected **Google Drive** (matching Assignments & Study Materials) via multipart backend endpoint; allow safe `https://` external links; deprecate raw `dataUrl` blobs in Firestore | Pending Approval |
| **ADR-5** | Similarity Checking & AI Job Architecture | Unauthenticated sync `POST /api/similarity` uploading raw files, invalid model `'gemini-3.1-pro'`, fake 85% fallback; disconnected random UI | **Option C (Phased):** Immediate **P0** lockdown of `POST /api/similarity` (auth + validation + `gemini-3.1-pro-preview` + no fake fallback); **Phase 4** server-side Drive-fetch pairwise jobs with persisted Firestore results & async status polling | Pending Approval |

---

## ADR-1: HOD Role and Permission Hierarchy

### Current Implementation
- **`server/services/announcementService.js`** (lines 398–401, 760–790, 986–1033, 1091, 1167, 1266) normalizes `'hod'`, `'head_of_department'`, and `'head of department'` to `'hod'`, allows HODs to publish `branch`/`year`/`section` announcements within their own department (blocking `institution`), and includes `'hod'` in `GET /api/announcements/dashboard`.
- **`src/services/announcementService.js`** (lines 347–348, 417, 448, 498, 614) renders `'HOD'` badges and filters dashboard announcements for `'director'` and `'hod'`.
- **Everywhere else — `'hod'` does NOT exist:**
  - `firestore.rules`: `isValidUserSchema` (`line 103`) permits only `['student', 'faculty', 'director']`; `isValidWhitelistEntry` (`line 81`) permits only `'faculty'`, `'director'` (and `'admin'`→director).
  - `src/App.jsx` (`line 112`): coerces unknown roles to `'student'`.
  - `src/components/InteractiveBook.jsx`: no HOD book/portal.
  - `server/services/subjectService.js`, `studyMaterialService.js`, `googleDriveService.js`: no `'hod'` permission branches.

### Available Approaches
- **Option A — Keep `'director' | 'faculty' | 'student'` as the canonical role set (defer full HOD portal):** Preserve backward-compatible display support for historical `'hod'` announcement docs (read-only badge rendering), remove `'hod'` write paths until a real HOD portal/onboarding workflow is designed, or gate it behind explicit Admin API support later.
- **Option B — Full `'hod'` Role Rollout:** Add `'hod'` to `firestore.rules`, `App.jsx`, `InteractiveBook.jsx`, `subjectService.js`, `studyMaterialService.js`, `googleDriveService.js`, `attendanceService.js`, `timetableService.js`, and build an HOD portal/dashboard view.
- **Option C — Keep `'faculty'` as base role + `isHod: true` / `departmentHead` scoped flag/claim:** HODs log into the Teacher portal with elevated department-scoped permissions (announcements, read-only oversight of department attendance/materials/submissions).

### Trade-Offs Comparison

| Dimension | Option A (3-Role Stabilization) | Option B (Full 4th Role) | Option C (`faculty` + `isHod` flag) |
|---|---|---|---|
| **Complexity** | Low (no new portal/rules surface) | High (touches every file + new UI) | Medium (reuses Teacher portal) |
| **Security Surface** | Smallest (3 well-tested roles) | Largest (new privilege tier across 17 collections) | Moderate (additive department oversight) |
| **Scalability / Growth** | Revisit when HOD UX is requested | Native role hierarchy | Flexible (a professor can temporarily be HOD without changing core role) |
| **Operating Cost** | None | Same Firestore cost; higher dev/QA cost | Same Firestore cost |
| **Existing Functionality Impact** | Zero impact to current portals; preserves legacy `'hod'` announcement badge reads | Requires updating `firestore.rules`, `App.jsx`, `InteractiveBook.jsx`, all backend services, and existing rules tests | Keeps `role === 'faculty'` intact; zero disruption to login/portal routing |
| **Migration Complexity** | Trivial | High (schema + rules + UI + tests) | Low (optional boolean/custom claim on `users` + rules helper) |

### Recommendation & Justification
**Recommended: Option A during P0/Stabilization, evolving to Option C if/when HOD functionality is formally prioritized.**  
*Why:* Currently there is **no way to create, authenticate, or route an HOD user** anywhere in the UI or `firestore.rules` — so building out full HOD permissions across 6 services now would add unused privilege-escalation surface and delay P0 security stabilization. When HOD is actually needed on the roadmap, **Option C** (`role: 'faculty'` + `departmentRole: 'hod'` verified via `authorized_staff` / Admin API) lets a real faculty member keep their teaching classes and Drive integration while gaining department-level announcement/oversight authority without inventing a 4th portal.

*Decision Needed:* Do you confirm keeping 3 active roles (`director`, `faculty`, `student`) for stabilization (with read-only legacy `'hod'` announcement rendering preserved)?

---

## ADR-2: Direct Firestore Access vs. Express API for Attendance & Timetables

### Current Implementation
- **Direct client → Firestore (governed by `firestore.rules`):**
  - `src/services/attendanceService.js` (944 LOC): reads/writes `users` (roster query), `teacher_allocations` (Director CRUD, Faculty `onSnapshot`), `attendance_records` (chunked `writeBatch`), `attendance_sessions`, and real-time student `onSnapshot` subscriptions.
  - `src/services/timetableService.js` (405 LOC): reads/writes `timetables` (`setDoc`, `writeBatch`, `deleteDoc`, `onSnapshot`).
  - `src/pages/Director/DirectorViews.jsx` (lines 52–160): reads `users` and calls `updateDoc` directly to approve students.
- **Express API → Firebase Admin SDK:** Assignments, Submissions, Announcements, Subjects, Teacher-Subject Assignments, Study Materials, Google Drive OAuth, Section Student Directory.

### Available Approaches
- **Option A — Hybrid (Keep Attendance & Timetables Direct-to-Firestore, Hardened):** Keep real-time `onSnapshot` reads and direct writes for Attendance & Timetables; fix the client bugs (destructive rollback, exact dept query, non-transactional totals) and tighten `firestore.rules` + add `firestore.indexes.json`.
- **Option B — Full Migration to Express API:** Lock `attendance_records`, `attendance_sessions`, `timetables`, and `teacher_allocations` to `allow read, write: if false` and route all reads/writes through new Express routes (`attendanceRoutes.js`, `timetableRoutes.js`).
- **Option C — Hybrid CQRS (Reads via Firestore `onSnapshot`, Writes via Express API):** Keep real-time client reads protected by `firestore.rules`, but move *mutations* (saving attendance, modifying timetables, cross-class conflict checking) to Express Admin SDK endpoints.

### Trade-Offs Comparison

| Dimension | Option A (Harden Direct Firestore) | Option B (Full Express Migration) | Option C (Express Writes + Firestore Reads) |
|---|---|---|---|
| **Security & Validation** | Relies on `firestore.rules` (verbose, hard to express cross-doc conflict queries) | Single authoritative Node validation layer + rate limiting + audit logs | Strong write integrity + audit logs; rules only need to guard reads |
| **Real-Time UX** | Native `onSnapshot` push updates (already working) | Requires polling or SSE/WebSockets (harder on Vercel serverless!) | Preserves native `onSnapshot` with minimal refactor |
| **Vercel Serverless Cost & Latency** | Low (zero serverless cold starts for attendance ticks) | High (every attendance click hits a serverless function + Admin SDK cold start) | Moderate (writes hit Express, reads stay direct & instant) |
| **Cross-Class Conflict Detection** | Cannot enforce teacher/room double-booking atomically inside `firestore.rules` | Trivial server-side query/transaction | Trivial server-side query/transaction |
| **Migration Complexity** | Low (1.5 days to fix existing bugs + rules) | High (5–8 days + rewrite 7 rules tests + UI) | Medium (3–4 days) |
| **Existing Working Functionality Impact** | Zero breakage; keeps all 7 rules tests relevant | High risk of breaking working attendance/timetable UX | Low–medium risk; preserves real-time listeners |

### Recommendation & Justification
**Recommended: Option A now (P0/Phase 2), with targeted move to Option C in Phase 4 specifically for Timetable writes (and optionally Admin user approval).**  
*Why:* Vercel serverless functions are poorly suited for high-frequency real-time listeners (SSE/WebSockets aren't persistent). Project Sangam already has substantial working investment in `firestore.rules` (627 lines) and 7 emulator rules test files. Hardening `firestore.rules` and fixing the 3 bugs in `attendanceService.js` takes ~1.5 days with zero regression risk. Later, moving *only* write operations that truly need cross-document invariants (timetable teacher/room double-booking checks and Director staff-whitelist/user-approval auditing) to Express (`Option C`) gives the best security-to-effort ratio without sacrificing instant `onSnapshot` UX or increasing Vercel invocation costs.

*Decision Needed:* Do you approve keeping Attendance & Timetables direct-to-Firestore for stabilization (Option A), with Timetable/Admin writes evaluated for Express in Phase 4 (Option C)?

---

## ADR-3: Single-Tenant vs. Multi-Tenant Architecture

### Current Implementation
The codebase is **inconsistently multi-tenant**:
- Many places enforce `institution` matching: `announcementService.js` (requires `trustedInstitution`, line 690–697), `firestore.rules` (`teacher_allocations`, `attendance_records`, `attendance_sessions`, `timetables`, `users` `allow get`).
- Many places **hardcode `'UEMK'`** as default: `subjectService.js:169,455`, `studyMaterialService.js:562`, `InteractiveBook.jsx:163,210,238,291,319`, `DirectorViews.jsx:78,128,171`, `AcademicSpacesView.jsx:23,29,49`.
- Multiple places **fail open** when `institution` is absent (`if (caller.institution && doc.institution && caller.institution !== doc.institution)`) — across `googleDriveService.js`, `studyMaterialService.js`, and `subjectService.js`.
- Several critical places **completely omit** `institution` checks: `firestore.rules:399` (`users` `allow list`), `subjectService.js:869` (`deleteTeacherSubjectAssignment`), `studyMaterialService.js:1224,1346` (`setPublishStatus`, `deleteStudyMaterial`).

### Available Approaches
- **Option A — Strictly Single-Tenant:** Remove `institution` checks and treat the whole database as one college (`UEMK`). Deploy separate Firebase projects per college if ever needed.
- **Option B — Strict Multi-Tenant (Fail-Closed `institution` Isolation):** Treat `institution` as a mandatory, immutable tenant boundary on **every** user profile, resource document, Firestore query, backend mutation, and security rule — failing closed (`403 MISSING_INSTITUTION`) whenever `caller.institution` or `resource.institution` is missing/mismatched. Single-institution deployments simply configure `DEFAULT_INSTITUTION` via env var (removing scattered `'UEMK'` literals).
- **Option C — Full Database-Per-Tenant / Subcollections (`/institutions/{instId}/...`):** Restructure all 17 collections under a top-level `/institutions/{instId}` path.

### Trade-Offs Comparison

| Dimension | Option A (Single-Tenant) | Option B (Fail-Closed `institution` Field) | Option C (Subcollection Restructuring) |
|---|---|---|---|
| **Security / Isolation** | Cannot safely host >1 college | Strong logical isolation across shared Firestore | Strongest structural isolation |
| **Operating Cost** | High if spinning up separate Firebase/Vercel projects per college | Lowest (one Firebase project, one Vercel app, minimal index overhead) | Same infra cost as Option B |
| **Migration Complexity** | Low (delete checks — wasteful!) | Low–Medium (fix missing/fail-open checks + centralize `DEFAULT_INSTITUTION` env) | **Very High** (breaks all 17 collections, all queries, all rules, all 31 test files!) |
| **Future Growth** | Hard blocker for SaaS / multi-campus onboarding | Ready for multi-campus / multiple colleges out of the box | Ready for large enterprise multi-tenancy |
| **Compatibility with Current Data** | Fine | **High** — existing docs already have `institution: 'UEMK'` | Breaks 100% of existing docs (destructive migration) |

### Recommendation & Justification
**Recommended: Option B — Strict Fail-Closed `institution` Multi-Tenancy.**  
*Why:* Almost every collection and rule *already* carries an `institution` field (with `'UEMK'` on current data). Ripping it out (`Option A`) throws away existing work and blocks multi-campus expansion. Restructuring into subcollections (`Option C`) is unnecessary, destructive, and high-risk right now. Tightening every check to **fail closed** (matching the pattern `announcementService.js:690–697` already uses!) and removing hardcoded `'UEMK'` defaults in favor of a single configured `DEFAULT_INSTITUTION` gives safe multi-tenant readiness at very low effort.

*Note:* During P0 migration, confirm via a read-only script whether any existing documents in Firestore lack an `institution` field before removing `'UEMK'` fallbacks, so legitimate legacy records aren't locked out.

*Decision Needed:* Do you approve **Option B** (fail-closed `institution` field isolation) as the tenant model?

---

## ADR-4: Announcement Attachment Storage Architecture

### Current Implementation
- **`src/pages/Teacher/AnnouncementPage.jsx` (lines 679, 744–750):** Uses `FileReader.readAsDataURL(file)` to convert attached PDFs/images into **base64 data URIs** and sends them inline in the JSON body of `POST /api/announcements`.
- **`server/services/announcementService.js` (lines 643–657):** Accepts `att.url` or `att.dataUrl` as raw strings with **no URL scheme allowlist** and checks `att.size > 10MB` — even though:
  1. Express `express.json()` defaults to a **100 KB** body limit (so any attachment >~75 KB fails at Express parsing!).
  2. Firestore enforces a hard **1 MiB** document size limit (so base64 attachments break persistence even if Express limit is raised!).
  3. Unvalidated `url`/`dataUrl` strings allow `javascript:` or `data:text/html` / `data:image/svg+xml` XSS payloads if rendered as links/sources.

### Available Approaches
- **Option A — Keep Inline Base64 `dataUrl` in Firestore (Hardened):** Restrict to tiny thumbnails (<200 KB) and strict MIME allowlist (`image/png`, `image/jpeg`, `image/webp`).
- **Option B — Google Drive Storage (Consistent with Assignments & Study Materials):** Upload announcement attachments as multipart files via `POST /api/announcements/attachments` (or multipart `POST /api/announcements`) into the author's connected Google Drive (`Sangam Announcements` subfolder), storing only Drive metadata (`attachmentId`, `driveFileId`, `name`, `mimeType`, `size`) in Firestore and streaming downloads via an authenticated backend proxy (`GET /api/announcements/:id/attachments/:attId/download`).
- **Option C — Firebase Cloud Storage:** Upload announcement attachments to a Firebase Storage bucket with signed URLs / Storage Security Rules.

### Trade-Offs Comparison

| Dimension | Option A (Inline Base64) | Option B (Google Drive via Express) | Option C (Firebase Cloud Storage) |
|---|---|---|---|
| **Max File Size** | Fails past ~75 KB (`express.json`) / ~700 KB (Firestore 1 MiB cap) | Up to 10–25 MB (matches Assignments & Study Materials) | Up to GBs |
| **Operating Cost** | High Firestore read/bandwidth cost (loads base64 on every list fetch!) | **$0 storage cost** (uses faculty Drive quota, consistent with Sangam's design) | Free tier limited; requires Blaze billing + Storage bucket setup |
| **Security** | High XSS & payload risk | High — private Drive, backend-verified RBAC proxy download, magic-byte validation | Strong with Storage Rules, adds a second storage provider to secure |
| **Operational Caveat** | Broken for real PDFs | Requires author (Director/Faculty) to have Google Drive connected | Works even without Google Drive connected! |
| **Code Reuse** | None | **High** — reuses `googleDriveService`, `multer`, magic-byte validator, streaming download proxy | Low — new SDK, new rules file (`storage.rules`), new env/CORS setup |

### Recommendation & Justification
**Recommended: Option B (Google Drive via Backend Proxy) — with a safe P0 transitional rule.**  
*Why:* Project Sangam's entire coursework storage architecture is intentionally built around **teacher/staff-owned Google Drive + authenticated backend streaming proxy** to keep cloud storage costs at $0 and maintain strict RBAC with zero public URLs. Adding Firebase Cloud Storage (`Option C`) introduces Blaze-plan billing, a second storage provider, and `storage.rules` to maintain.
- **In P0 (immediate, zero UI break):** Immediately block dangerous schemes (`javascript:`, `vbscript:`, `data:text/html`, `data:image/svg+xml`) in `announcementService.js`, allow only `https://` URLs (and temporarily allow strictly allowlisted safe image/PDF base64 data URIs capped at ≤500 KB encoded length so existing small UI attachments keep working cleanly without risking XSS or hitting Firestore limits).
- **In Phase 4 (permanent fix):** Add `POST /api/announcements` multipart upload + `GET /api/announcements/:id/attachments/:attId/download` backed by Google Drive (and clearly prompt Directors/Faculty to connect Drive if attaching files), then remove `dataUrl` acceptance completely.

*Decision Needed:* Do you approve **Option B** (Google Drive via backend proxy, with transitional safe-MIME/size guard in P0)?

---

## ADR-5: Similarity Checking and AI Job Architecture

### Current Implementation
- **`server.js` (lines 97–218):**
  - `POST /api/similarity` has **no authentication**, **no rate limiting**, **no file size/MIME/magic-byte validation**, and **no `finally` cleanup** (leaks temp files on error).
  - Hardcodes invalid model code `'gemini-3.1-pro'` (line 144; the active Gemini API model code verified against official Gemini API docs is **`gemini-3.1-pro-preview`**; note that `gemini-2.5-pro` and `gemini-2.5-flash` are deprecated as of Dec 2026).
  - On *any* error or missing `GEMINI_API_KEY`, silently returns HTTP `200` with a **fabricated 85% similarity / "Review recommended" report** (`"The initial phase of microbial growth..."`).
  - Returns hardcoded placeholder strings for `extractedA`/`extractedB`.
- **`src/pages/Teacher/SimilarityCheckView.jsx` (lines 3–165):** Never calls `POST /api/similarity`; generates **deterministic fake random scores** client-side using character-code sums and hardcoded passages (`"The efficiency of the algorithm..."`).
- **`src/pages/Teacher/TeacherViews.jsx` (lines 932–990):** Expects the exact report schema:
  `{ overallSimilarity, textSimilarity, semanticSimilarity, visualSimilarity, structuralSimilarity, matchingSections, matchingPages, evidence: [{ sharedPassage, contentA, contentB }], recommendation }`.

### Available Approaches
- **Option A — Synchronous Request-Response (Raw File Uploads):** Keep `POST /api/similarity` accepting two uploaded PDFs, add auth + validation + real Gemini call, return JSON directly.
- **Option B — Full External Queue / Worker (Redis + BullMQ / Cloud Tasks):** Offload all comparisons to dedicated background workers with retries, webhooks, and persistent job state.
- **Option C — Phased: Hardened Sync Endpoint (P0) → Drive-Backed Persisted Comparison Jobs (Phase 4):**
  - **P0 (Immediate):** Lock down `POST /api/similarity` (auth + faculty/director role + rate limit + PDF validation + `finally` cleanup + `GEMINI_MODEL` env defaulting to `gemini-3.1-pro-preview` + remove fake fallback, return `503`/`502` on error). Keep it compatible with manual 2-PDF testing while stopping the open vulnerability.
  - **Phase 4 (Full Feature):** Add `POST /api/assignments/:assignmentId/similarity/compare` accepting `{ submissionIdA, submissionIdB }` (backend fetches both PDFs **directly from Google Drive** using teacher's token, verifies authorization, runs Gemini with structured JSON output schema, **caches & persists** the report in a `similarity_reports` Firestore collection keyed deterministically by `{assignmentId}_{subA}_{subB}` so repeated views never re-bill Gemini!). Use `status: 'pending' | 'processing' | 'completed' | 'failed'` in Firestore with idempotent client polling if Vercel function timeout becomes tight.

### Trade-Offs Comparison

| Dimension | Option A (Sync Raw Uploads) | Option B (External Queue / Worker) | Option C (Phased: Hardened Sync → Drive-Backed Persisted) |
|---|---|---|---|
| **Security** | Better with auth, but still trusts client-supplied files instead of canonical submissions | Strong | Strongest (compares authoritative Drive submissions, never spoofed uploads) |
| **Vercel Serverless Fit** | Risk of timeout on large PDFs (default hobby timeout: 10–60s) | Requires separate hosted Redis/worker infra | Good fit for P0; Phase 4 persists results so timeouts don't cause duplicate billing |
| **Operating Cost** | Re-bills Gemini on every view/refresh! | Extra infra cost (Redis + worker host) | Minimized — cached per submission pair in Firestore; zero extra infra |
| **Migration / Dev Complexity** | Low | High (premature for current scale) | Low in P0 (0.5–1 day); Medium in Phase 4 (2–3 days) |
| **Frontend Compatibility** | Preserves report JSON shape | Requires new polling UI | Preserves exact `report` JSON shape rendered by `TeacherViews.jsx:932–990` |

### Recommendation & Justification
**Recommended: Option C (Phased Hardened Sync → Drive-Backed Persisted Comparison).**  
*Why:* External queues (`Option B`) are over-engineered for Project Sangam's current classroom scale and add recurring hosting costs. Pure raw-upload sync (`Option A`) never solves caching, cost control, or tying reports to real student submissions. `Option C` eliminates the critical vulnerability **today** (P0) and cleanly evolves in Phase 4 into a cost-efficient, authoritative, cached pipeline that matches `TeacherViews.jsx`'s existing report UI contract.

*Important Note on Model Choice & Accuracy:* Configure `GEMINI_MODEL` via environment variable defaulting to `gemini-3.1-pro-preview` (verified active, supports PDF `inlineData`, 1M input tokens, and structured output). Always surface **honest failure states** (`503 AI_NOT_CONFIGURED` / `502 AI_ANALYSIS_FAILED`) and **never** emit fabricated similarity numbers. Also note Gemini's JSON output should be validated against a strict runtime schema before returning/storing.

*Decision Needed:* Do you approve **Option C**, including retiring the fake fallback and fake client-side random scores in `SimilarityCheckView.jsx`?

---

## Summary of Questions Requiring Approval

Please confirm or adjust each decision before implementation begins:

1. **ADR-1 (`'hod'` Role):** Keep 3 active roles (`director`, `faculty`, `student`) for stabilization; preserve read-only legacy `'hod'` announcement badge rendering; revisit as `faculty` + `departmentRole: 'hod'` later?
2. **ADR-2 (Attendance & Timetables):** Keep direct-to-Firestore with bug/rules hardening now; consider moving Timetable/Admin *writes* to Express in Phase 4?
3. **ADR-3 (Tenant Model):** Enforce strict fail-closed `institution` isolation across every backend route, service, and Firestore rule (with `DEFAULT_INSTITUTION` env var replacing scattered `'UEMK'` literals)?
4. **ADR-4 (Announcement Attachments):** Target Google Drive via backend proxy in Phase 4; apply safe URL/MIME/size transitional validation in P0?
5. **ADR-5 (Similarity Architecture):** Harden `POST /api/similarity` immediately in P0 (auth + limits + `gemini-3.1-pro-preview` + zero fake fallback), then move to Drive-backed cached `similarity_reports` in Phase 4?
