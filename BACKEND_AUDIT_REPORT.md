# Project Sangam — Comprehensive Backend Audit & Development Roadmap

**Audit Date:** 2026-12-24  
**Repository / Project Root Audited:** `C:\Users\user\Downloads\Sangam-main\Sangam-main` (nested inside workspace folder `C:\Users\user\Downloads\Sangam-main`)  
**Audit Scope:** Full Express backend (`server.js`, `api/index.js`, `server/**`), Firestore security rules (`firestore.rules`), client-side direct-to-Firestore services (`src/services/attendanceService.js`, `src/services/timetableService.js`), frontend-to-backend integration layer (`src/services/*.js`, `src/App.jsx`, `src/components/InteractiveBook.jsx`, key views), dependency/build/deployment configs, secret-prevention tooling, and test suite (`tests/*`, `test_security_rules.mjs`).  
**Mode:** Read-only audit & planning — zero source, schema, dependency, or config files modified.

---

## Verification Constraints & Blockers

Before reviewing the findings, note three environment blockers that prevented full runtime verification:

1. **No `node_modules` installed (`Test-Path node_modules === False`):** Because this is an audit-only task that prohibits modifying dependencies/project state, `npm install` was not executed. Consequently, `npm run lint`, `npm run build`, `test_security_rules.mjs`, and the 31 test files in `tests/` (which import packages such as `express`, `firebase-admin`, `@firebase/rules-unit-testing`, etc.) **could not be executed** in this environment.
2. **No `.git` directory:** The workspace appears to be an extracted archive (`Sangam-main/Sangam-main`). Git history (`git log`) is unavailable, and `npm run audit:secrets` (`scripts/diff_audit.cjs --all`) exits with code `1` because it calls `git ls-files`. A standalone regex secret scan was run instead (zero real secrets found).
3. **No `.env` / `.env.local` / Firebase Emulator / live Google OAuth credentials:** Only `.env.example` exists. Live Firebase Auth token revocation, Firestore rules execution, Google Drive OAuth exchanges, and Gemini API calls could not be exercised end-to-end.

**What *was* verified directly:**
- `node --version` (`v24.21.0`), `npm --version` (`11.19.0`).
- `node --check` syntax validation on all **13** Express backend JS files: **13/13 passed**.
- `npm run audit:secrets:test` (`scripts/diff_audit.cjs --test`): **6/6 synthetic secret-detection vectors passed**.
- Full static regex scan for API keys, OAuth secrets, private key headers, PATs, Stripe keys, and 64-hex encryption keys across code/config files: **0 matches found**.
- Complete line-by-line review of all **10,597** lines of Express backend code, **627** lines of `firestore.rules`, **1,349** lines of direct-to-Firestore client services, and all frontend API client wrappers (`src/services/*.js`).

---

## 1. Executive Summary

Project Sangam is an academic institution management platform built on **React 19 + Vite 8 + Express 5 + Firebase (Auth & Cloud Firestore) + Google Drive OAuth 2.0 + Gemini AI**. Its backend uses a **hybrid architecture**:

1. **Trusted Express 5 API (Vercel serverless-compatible via `api/index.js`)** — **13 files, 10,597 LOC** — handling Firebase ID token verification, AES-256-GCM OAuth token encryption, Google Drive integration, coursework assignments, student submissions, section rosters, official announcements, curriculum subjects, teacher-subject assignments, Drive-backed study materials, and AI similarity detection.
2. **Direct Client-to-Firestore Layer** — governed by **`firestore.rules` (627 LOC)** — handling user registration/profile reads, student approvals, teacher class allocations (`teacher_allocations`), attendance (`attendance_records`, `attendance_sessions`), and timetables (`timetables`).

The backend exhibits **strong engineering intent in several core areas**: AES-256-GCM encryption with random 96-bit IVs and 128-bit tags, Firestore-transactional single-use OAuth state tokens, fail-closed `setTestDb` guards in services, idempotency coordination for uploads/submissions, magic-byte PDF verification on assignment/submission uploads, canonical Drive single-source-of-truth reconciliation for study materials, and a substantial secret-prevention pipeline.

However, the audit uncovered **serious security loopholes, broken cross-origin behavior, disconnected mock/placeholder modules, and scalability bottlenecks** that prevent production sign-off today:

- **Unauthenticated, unrestricted AI endpoint (`POST /api/similarity`):** No auth middleware, no file size/MIME limits, leaks temp files on error, uses an unverified model string (`gemini-3.1-pro`), silently returns a **hardcoded fake 85% "Review recommended" plagiarism report** on failure, and is completely disconnected from the frontend (which generates seeded random fake similarity scores!).
- **Missing `PATCH` in CORS `allowedMethods` (`server.js:67`):** Breaks cross-origin browser calls to `PATCH /api/study-materials/:materialId/publish` and `PATCH /api/subjects/:subjectId`.
- **Authorization bypass in `isTeacherAuthorizedForAssignment` (`server/services/googleDriveService.js:2685`):** When a faculty member has **0** active `teacher_allocations` (including immediately after a Director revokes their allocations), authorization silently falls back to department-wide matching, granting access to section rosters, assignment submission lists, and student submission PDFs.
- **Cross-institution authorization gaps:** Missing `institution` checks in `firestore.rules:399` (`users` `allow list`), `subjectService.js:869` (`deleteTeacherSubjectAssignment`), and `studyMaterialService.js:1224,1346` (`setPublishStatus`, `deleteStudyMaterial`).
- **Missing file validation & upload security:** `studyMaterialRoutes.js` lacks MIME allowlisting and `%PDF-` magic-byte checks (and `/drive/upload` uses `||` instead of `&&` on extension vs MIME); `announcementService.js` accepts unvalidated `url` / `dataUrl` attachment strings (stored XSS / 1 MiB doc limit risk).
- **Silent downgrade of token revocation checking:** `authMiddleware.js:56-68` falls back from `verifyIdToken(idToken, true)` to `verifyIdToken(idToken, false)` on credential errors.
- **Undeclared direct dependency:** `server/services/googleDriveService.js:2` imports `google-auth-library` directly, yet it is **missing** from `package.json` `dependencies`.
- **Performance / scaling gaps:** Full-collection scans (`assignmentsColl.get()`, `teacher_allocations` fallback scan, `users` student scan), N+1 sequential Google Drive metadata API calls on every study-material listing, and no `firestore.indexes.json` despite numerous composite queries.

### Key Metrics Snapshot

| Metric | Assessment |
|---|---|
| **Estimated Implementation Completeness** | **~70%** (`69.9%` weighted average across 14 backend modules) |
| **Estimated Verified Production Readiness** | **~53%** (`52.8%` weighted across completeness, security, verification, ops) |
| **Express Backend Codebase** | 13 files, 10,597 LOC, 69 registered route handlers (including aliases) |
| **Firestore Rules / Direct Client Services** | `firestore.rules` (627 LOC) + `attendanceService.js` (944 LOC) + `timetableService.js` (405 LOC) |
| **Test Files Present (Unrun due to missing `node_modules`)** | 31 files in `tests/` (26,242 LOC) + `test_security_rules.mjs` (188 LOC) |
| **Critical (P0) Issues Identified** | 10 distinct P0 security, auth, CORS, validation & integrity issues |

---

## 2. Current Backend Architecture

### 2.1 High-Level Architecture Diagram

```mermaid
flowchart TB
  subgraph Client["React 19 + Vite Frontend (src/)"]
    UI["Role Portals: Director / Teacher / Student"]
    API_SVC["REST Wrappers: storageService, announcementService, studyMaterialService, subjectService"]
    FS_SVC["Direct Firestore Services: InteractiveBook, DirectorViews, attendanceService, timetableService"]
  end

  subgraph Express["Express 5 Backend (server.js / api/index.js on Vercel)"]
    CORS["CORS + express.json()"]
    AUTH["verifyFirebaseToken (authMiddleware.js)"]
    SIM["POST /api/similarity (UNAUTHENTICATED)"]
    R_ST["storageRoutes (/api/storage, /api/assignments, /api/submissions, /api/students)"]
    R_AN["announcementRoutes (/api/announcements)"]
    R_SM["studyMaterialRoutes (/api/study-materials)"]
    R_SB["subjectRoutes (/api/subjects)"]
  end

  subgraph Services["Backend Domain Services (server/services/)"]
    ENC["encryptionService.js (AES-256-GCM)"]
    GD["googleDriveService.js (OAuth2, Drive REST, Assignments, Submissions, Roster)"]
    AN["announcementService.js"]
    SM["studyMaterialService.js"]
    SB["subjectService.js"]
  end

  subgraph External["External Services & Storage"]
    FA["Firebase Auth (Admin + Client SDK)"]
    FS[("Cloud Firestore (16 collections)")]
    GDRIVE["Google Drive API v3 & OAuth 2.0"]
    GEMINI["Google Gemini AI (@google/genai)"]
  end

  UI --> API_SVC --> CORS
  UI --> FS_SVC -->|"governed by firestore.rules"| FS
  CORS --> SIM --> GEMINI
  CORS --> AUTH --> R_ST & R_AN & R_SM & R_SB
  AUTH --> FA
  R_ST --> GD
  R_AN --> AN
  R_SM --> SM
  R_SB --> SB
  GD --> ENC
  GD --> GDRIVE
  GD --> FS
  AN --> FS
  SM --> GD & SB & FS
  SB --> GD & FS
```

### 2.2 Technology Stack & Deployment Topology

- **Runtime:** Node.js (ESM `"type": "module"`), tested locally on Node `v24.21.0`.
- **Web Framework:** Express `^5.2.1`, `cors ^2.8.6`, `multer ^2.4.0`, `dotenv ^18.0.4`.
- **Identity & Database:** `firebase-admin ^14.5.0` (server), `firebase ^13.0.0` (client), Cloud Firestore (NoSQL document store), `firestore.rules` (v2).
- **Cloud Storage & OAuth:** Google Drive REST API v3 via `fetch` + `OAuth2Client` from `google-auth-library` (⚠️ transitive dependency, not listed in `package.json`), tokens encrypted with Node `node:crypto` AES-256-GCM.
- **AI Integration:** `@google/genai ^2.24.0` (used only in `server.js` `/api/similarity`).
- **Deployment Target:** Vercel (`vercel.json` rewrites `/api/:match*` → `/api/index.js`, SPA fallback `/(.*)` → `/index.html`). Local dev runs Vite on `:5173` proxying `/api` → `http://localhost:3001` (`vite.config.js`).
- **Security Tooling:** Custom scanner `scripts/diff_audit.cjs`, `.githooks/pre-commit`, `.gitleaks.toml`, `.github/workflows/secret-scan.yml`.
- **Dependency Note:** `package.json` includes an `overrides` pin `{ "jwks-rsa": { "jose": "4.15.9" } }`. No `npm audit` could be executed without network/install permission.

### 2.3 Firestore Collections Inventory (16 Collections)

| Collection | Written By | Read By | Explicitly in `firestore.rules`? | Security Model |
|---|---|---|---|---|
| `users` | Client (`InteractiveBook.jsx`, `DirectorViews.jsx`) | Client & Server | Yes (lines 393-422) | Owner read/limited update; Director approve/academic update; Faculty list dept students |
| `authorized_staff` | Admin / Out-of-band | Client (`InteractiveBook.jsx`) & Rules | Yes (lines 572-578) | Self `get` only; no list/write |
| `authorized_roles` | Admin / Out-of-band | Client (`InteractiveBook.jsx`) & Rules | Yes (lines 584-590) | Self `get` only; no list/write |
| `teacher_allocations` | Client (`attendanceService.js`) | Client & Server | Yes (lines 427-467) | Director CRUD (inst-scoped); Faculty read own |
| `attendance_records` | Client (`attendanceService.js`) | Client | Yes (lines 472-502) | Student read own; Faculty read/create/update allocated; no delete |
| `attendance_sessions` | Client (`attendanceService.js`) | Client | Yes (lines 507-533) | Faculty read/create/update allocated; Director read inst; no delete |
| `timetables` | Client (`timetableService.js`) | Client | Yes (lines 538-566) | Student own class; Faculty allocated; Director CRUD inst-scoped |
| `faculty_storage_integrations` | Server (`googleDriveService.js`) | Server | Yes (lines 615-617) | Explicit `allow read, write: if false` |
| `announcements` | Server (`announcementService.js`) | Server | Yes (lines 624-626) | Explicit `allow read, write: if false` |
| `oauth_states` | Server (`googleDriveService.js`) | Server | Default deny only | Undocumented in rules; Admin SDK only |
| `assignments` | Server (`googleDriveService.js`) | Server | Default deny only | Undocumented in rules; Admin SDK only |
| `submissions` | Server (`googleDriveService.js`) | Server | Default deny only | Undocumented in rules; Admin SDK only |
| `upload_idempotency` | Server (`googleDriveService.js`) | Server | Default deny only | Undocumented in rules; Admin SDK only |
| `submission_idempotency` | Server (`googleDriveService.js`) | Server | Default deny only | Undocumented in rules; Admin SDK only |
| `subjects` | Server (`subjectService.js`) | Server | Default deny only | Undocumented in rules; Admin SDK only |
| `teacher_subject_assignments` | Server (`subjectService.js`) | Server | Default deny only | Undocumented in rules; Admin SDK only |
| `faculty_subject_folders` | Server (`subjectService.js`) | Server | Default deny only | Undocumented in rules; Admin SDK only |

*(Note: 17 distinct collections total: 9 explicitly declared in `firestore.rules`, 8 protected only by the default-deny rule at line 36.)*

### 2.4 Express API Endpoint Map

| Mount / Path | Method(s) | Auth | Role Check | Backing Service | Frontend Connected? |
|---|---|---|---|---|---|
| `/api/health` | GET | None | None | Inline (`server.js:223`) | No |
| `/api/auth/verify` | GET | `verifyFirebaseToken` | Any authenticated | Inline (`server.js:233`) | No |
| `/api/similarity` | POST | **None** | **None** | `SimilarityEngine` (`server.js:196`) | **No** |
| `/api/storage/google/auth-url` | GET | `verifyFirebaseToken` | Any (no faculty check!) | `googleDriveService`, `stateManager` | Yes (`storageService.js:69`) |
| `/api/storage/google/callback` | GET | OAuth `state` token | Bound `teacherUid` | `googleDriveService`, `stateManager` | Browser redirect |
| `/api/storage/status` | GET | `verifyFirebaseToken` | Any | `googleDriveService` | Yes (`storageService.js:45`) |
| `/api/storage/google/init-folder` | POST | `verifyFirebaseToken` | faculty/teacher/director | `googleDriveService` | No |
| `/api/storage/disconnect` | POST | `verifyFirebaseToken` | Any | `googleDriveService` | Yes (`storageService.js:93`) |
| `/api/assignments`, `/my-assignments` (+ `/api/storage/assignments`) | GET | `verifyFirebaseToken` | Scoped by role | `googleDriveService` | Yes (`storageService.js:408`) |
| `/api/assignments/upload`, `/upload-assignment`, `/google/upload-assignment` (+ `/api/storage/...`) | POST | `verifyFirebaseToken` | faculty/teacher/director + allocation | `googleDriveService` | Yes (`storageService.js:215`) |
| `/api/assignments/:assignmentId/file`, `/download` (+ `/api/storage/...`) | GET | `verifyFirebaseToken` | Owner/Director/scoped Student | `googleDriveService` | Yes (`storageService.js:446`) |
| `/api/assignments/:assignmentId/submissions` (+ `/api/storage/...`) | GET | `verifyFirebaseToken` | Owner/allocated Faculty/Director | `googleDriveService` | Yes (`storageService.js:499`) |
| `/api/assignments/:assignmentId/submissions/:submissionId/file`, `/download` | GET | `verifyFirebaseToken` | Owner Student/allocated Faculty/Director | `googleDriveService` | No (uses `/api/submissions/:id/file`) |
| `/api/submissions/upload`, `/upload-submission`, `/submissions/upload` | POST | `verifyFirebaseToken` | Active Student + scope + due date | `googleDriveService` | Yes (`storageService.js:305`) |
| `/api/submissions`, `/my-submissions`, `/submissions/my-submissions` | GET | `verifyFirebaseToken` | Own submissions | `googleDriveService` | Yes (`storageService.js:342`) |
| `/api/submissions/assignment/:assignmentId`, `/submissions/assignment/:assignmentId` | GET | `verifyFirebaseToken` | Own submission | `googleDriveService` | Yes (`storageService.js:377`) |
| `/api/submissions/:submissionId/file`, `/download` (+ `/api/storage/...`) | GET | `verifyFirebaseToken` | Student owner/allocated Faculty/Director | `googleDriveService` | Yes (`storageService.js:540`) |
| `/api/students`, `/section` (+ `/api/storage/students...`) | GET | `verifyFirebaseToken` | Faculty/Director (no students) | `googleDriveService` | Yes (`storageService.js:599`) |
| `/api/announcements` | POST | `verifyFirebaseToken` | Director/HOD/allocated Faculty | `announcementService` | Yes (`announcementService.js:217`) |
| `/api/announcements` | GET | `verifyFirebaseToken` | Scoped by role + pagination | `announcementService` | Yes (`announcementService.js:81`) |
| `/api/announcements/dashboard` | GET | `verifyFirebaseToken` | Scoped (director/hod only) | `announcementService` | Yes (`announcementService.js:133`) |
| `/api/announcements/:id` | GET | `verifyFirebaseToken` | Scoped read | `announcementService` | Yes (`announcementService.js:280`) |
| `/api/study-materials`, `/upload` | POST | `verifyFirebaseToken` | faculty/teacher/director + alloc | `studyMaterialService` | Yes (`studyMaterialService.js:222`) |
| `/api/study-materials/drive/files` | GET | `verifyFirebaseToken` | Assigned faculty | `studyMaterialService` | Yes (`studyMaterialService.js:375`) |
| `/api/study-materials/drive/upload` | POST | `verifyFirebaseToken` | Assigned faculty | `studyMaterialService` | Yes (`studyMaterialService.js:432`) |
| `/api/study-materials/publish-from-drive` | POST | `verifyFirebaseToken` | Assigned faculty + alloc | `studyMaterialService` | Yes (`studyMaterialService.js:499`) |
| `/api/study-materials` | GET | `verifyFirebaseToken` | Scoped by role + Drive check | `studyMaterialService` | Yes (`studyMaterialService.js:122`) |
| `/api/study-materials/history` | GET | `verifyFirebaseToken` | Faculty/Director | `studyMaterialService` | Yes (`studyMaterialService.js:582`) |
| `/api/study-materials/student-history` | GET | `verifyFirebaseToken` | Student (sanitized) | `studyMaterialService` | Yes (`studyMaterialService.js:629`) |
| `/api/study-materials/:materialId` | GET | `verifyFirebaseToken` | Scoped + live Drive check | `studyMaterialService` | No |
| `/api/study-materials/:materialId/download`, `/file` | GET | `verifyFirebaseToken` | Scoped + live Drive check | `studyMaterialService` | Yes (`studyMaterialService.js:257`) |
| `/api/study-materials/:materialId/publish` | PATCH, POST | `verifyFirebaseToken` | Owner/Director | `studyMaterialService` | Yes (`PATCH`, line 296) |
| `/api/study-materials/:materialId/unpublish` | POST | `verifyFirebaseToken` | Owner/Director | `studyMaterialService` | No (uses `PATCH /publish`) |
| `/api/study-materials/:materialId` | DELETE | `verifyFirebaseToken` | Owner/Director | `studyMaterialService` | Yes (`studyMaterialService.js:339`) |
| `/api/subjects` | POST | `verifyFirebaseToken` | Director/Admin | `subjectService` | Yes (`subjectService.js:143`) |
| `/api/subjects` | GET | `verifyFirebaseToken` | Scoped by role | `subjectService` | Yes (`subjectService.js:107`) |
| `/api/subjects/my-subjects` | GET | `verifyFirebaseToken` | Authenticated | `subjectService` | Yes (`subjectService.js:362`) |
| `/api/subjects/assignments` | GET | `verifyFirebaseToken` | Scoped by role | `subjectService` | Yes (`subjectService.js:265`) |
| `/api/subjects/assignments`, `/:subjectId/assignments` | POST | `verifyFirebaseToken` | Director/Admin + pre-alloc check | `subjectService` | Yes (`subjectService.js:298`) |
| `/api/subjects/assignments/:assignmentId` | DELETE | `verifyFirebaseToken` | Director/Admin | `subjectService` | Yes (`subjectService.js:334`) |
| `/api/subjects/:subjectId` | GET | `verifyFirebaseToken` | Inst-scoped | `subjectService` | No |
| `/api/subjects/:subjectId` | PATCH, PUT | `verifyFirebaseToken` | Director/Admin | `subjectService` | Yes (`PATCH`, line 186) |
| `/api/subjects/:subjectId` | DELETE | `verifyFirebaseToken` | Director/Admin + dep check | `subjectService` | Yes (`subjectService.js:222`) |

---

## 3. Completed Implementations

Because `node_modules` and live credentials are absent in this environment, **no backend module can be rated 🟢 Completed and verified** — runtime/integration tests could not be executed. The strongest modules are classified as 🔵 **Implemented but not fully verified**:

- 🔵 **Secret Encryption Service (`server/services/encryptionService.js`, 208 LOC):**
  - Implements AES-256-GCM with unique 96-bit random IVs (`crypto.randomBytes(12)`), 128-bit auth tags, strict 32-byte key validation (64-hex, 44/43-char Base64, or raw 32-byte Buffer/UTF-8), `serializeCipher()`, and `FALLBACK_ENCRYPTION_KEYS` rotation support.
  - Syntax checked; unit-testable without live external services (still needs `FALLBACK_ENCRYPTION_KEYS` documented and raw ASCII passphrase guard tightened).
- 🔵 **Google OAuth 2.0 & Drive Core Integration (`server/routes/storageRoutes.js:19-286`, `server/services/googleDriveService.js:1-1315`):**
  - Genuine OAuth 2.0 authorization-code flow with `access_type: 'offline'`, `prompt: 'consent select_account'`, and least-privilege `drive.file` scope.
  - `OAuthStateManager` stores 64-hex single-use state tokens in Firestore `oauth_states` with 10-minute TTL and atomic transactional consumption (`runTransaction`).
  - Callback authoritatively checks granted scopes for `drive.file` / `drive` (`storageRoutes.js:116-129`), fetches verified Google userinfo, encrypts access & refresh tokens with AES-256-GCM, and saves to server-only `faculty_storage_integrations`.
  - Token refresh (`getValidAccessToken`, `googleDriveService.js:488-654`) uses in-process `refreshLocks` plus a 15s Firestore lease (`refreshLockUntil`) and transactional write guard against stale overwrites.
  - Root coursework folder provisioning (`getOrCreateCourseworkFolder`, lines 1068-1230) uses in-process `folderLocks` + Firestore lease (`folderLockUntil`) and checks trashed status.
  - Disconnect endpoint revokes tokens with Google and deletes Firestore integration records.
  - *Caveat:* `google-auth-library` is undeclared in `package.json`; `/google/auth-url` lacks a faculty role check; periodic `stateManager.cleanup()` relies on `setInterval` (ineffective on serverless Vercel); `/google/init-folder` is unused by the frontend.
- 🔵 **Subjects & Teacher-Subject Assignments (`server/routes/subjectRoutes.js`, `server/services/subjectService.js`):**
  - Full CRUD for `subjects` with Director/Admin authorization, canonical duplicate checks, safe deletion blocking when active assignments or study materials exist (`409 SUBJECT_IN_USE`), and rename propagation to `teacher_subject_assignments`, `faculty_subject_folders`, and Google Drive folders.
  - Assignment creation requires an existing active `teacher_allocations` record (`ALLOCATION_REQUIRED`) and triggers idempotent subject subfolder provisioning (deferring cleanly when Drive is disconnected).
  - *Caveat:* `deleteTeacherSubjectAssignment` misses institution boundary verification (see Section 6/7); `subjectFolderLocks` is in-memory only (no Firestore lease like `folderLockUntil`).
- 🔵 **Automated Secret Prevention Pipeline (`scripts/diff_audit.cjs`, `.githooks/pre-commit`, `.gitleaks.toml`, `.github/workflows/secret-scan.yml`):**
  - Self-test suite verified **6/6 passing**. Covers Google API keys, OAuth secrets, PEM headers, 256-bit hex keys, forbidden filenames, and CI Gitleaks scanning.
  - *Caveat:* Fails in non-git archives (`git ls-files`), and no CI workflow runs tests/lint/build.

---

## 4. Partially Completed Implementations

- 🟠 **Express App Infrastructure & Deployment (`server.js`, `api/index.js`, `vercel.json`):**
  - Vercel serverless wrapper works cleanly and temp dirs use `os.tmpdir()` when `process.env.VERCEL` is set.
  - **Requires improvement:** `PATCH` missing from `corsOptions.methods` (`server.js:67`); no `helmet`/security headers; no rate limiting; no generic JSON error handler (`server.js:255-263`); no explicit `express.json({ limit })`; no graceful shutdown; server boots even when `TOKEN_ENCRYPTION_KEY` is missing (`server.js:32-34`).
- 🟠 **Firebase Admin Configuration (`server/config/firebaseAdmin.js`):**
  - Supports `GOOGLE_APPLICATION_CREDENTIALS`, individual env vars (with quote/newline normalization), and GCP ADC.
  - **Requires improvement:** Option 4 (`firebaseAdmin.js:126-129`) silently falls back to `initializeApp({ projectId })` without credentials even in production/Vercel if env vars are missing; defaults project ID to `'sangam-30ac8'` hardcoded.
- 🟠 **Auth Middleware (`server/middleware/authMiddleware.js`):**
  - Enforces Bearer header format, verifies Firebase ID tokens with `checkRevoked = true`, attaches `req.user`, `req.userId`, `req.userEmail`, and maps Firebase error codes cleanly.
  - **Requires improvement:** Lines 56-68 silently downgrade revocation checking (`verifyIdToken(idToken, false)`) on credential errors; anti-spoofing check (`lines 76-84`) only inspects `req.body` (misses `req.query` and runs *before* `multer` populates `req.body` on multipart routes!); `setCustomAuthService` (`line 16`) lacks the `NODE_ENV === 'test'` guard present in other services.
- 🟠 **Firestore Security Rules (`firestore.rules`):**
  - Strong default-deny posture, immutable identity fields, pre-authorized staff whitelist checks, atomic student approval diffs, strict class/allocation validation for attendance and timetables, and explicit client locks on `faculty_storage_integrations` and `announcements`.
  - **Requires improvement:** `users` `allow list` (`line 399`) omits `institution` checks for both Director and Faculty (unlike `allow get`) and uses exact department match; `isValidUserSchema` (`line 96`) omits `roll`, `enrollmentNo`, `studentId` (fields expected by `googleDriveService.js`); `hod` role is missing; 8 server-only collections rely silently on default deny without explicit comments/matches; no `firestore.indexes.json` exists.
- 🟠 **Assignment & Submission Pipelines (`server/routes/storageRoutes.js`, `server/services/googleDriveService.js`):**
  - Complete end-to-end upload, idempotency, streaming download, due-date enforcement, and student-scoped listing.
  - **Requires improvement:** `isTeacherAuthorizedForAssignment` (`line 2685`) has a serious department-wide fallback bypass when `userAllocations.length === 0`; `isMatchingSection` (`line 3216`) uses dangerous `.endsWith()` matching; `getAssignmentsForUser` (`line 2423`) does a full-collection scan; year matching uses exact string equality (`lines 1942, 2382`) instead of `isMatchingYear`; `handleUploadAssignment` omits `.pdf` extension check; client enforces 10MB vs backend 15MB; `storageService.js` doesn't send `subject` or `checkSimilarity` on assignment upload; route duplication creates 3+ aliases per action.
- 🟠 **Announcements Backend (`server/routes/announcementRoutes.js`, `server/services/announcementService.js`):**
  - Server-enforced role/scope publishing, canonical department/year/section matching, pagination, timestamp normalization, and Director/HOD dashboard endpoint.
  - **Requires improvement:** `attachments` accepts unvalidated `url`/`dataUrl` strings (`line 643`, XSS & 1 MiB doc limit risk); `verifyTeacherAllocation` (`line 514`) and `getAnnouncementsForUser` (`line 1006`) fall back to full-collection scans; `getAnnouncementsForUser` loads all institution announcements into memory before filtering/paginating; `'hod'` role is unaligned with the rest of the system; `announcementRoutes.js` has no delete/edit endpoints.
- 🟠 **Study Materials & Faculty Drive Library (`server/routes/studyMaterialRoutes.js`, `server/services/studyMaterialService.js`):**
  - Rich feature set: direct upload, Drive folder browsing, draft upload, publish-from-Drive deduplication, publish/unpublish toggle, single-source-of-truth stale-file reconciliation, faculty lifecycle archive, and sanitized student history.
  - **Requires improvement:** `handleUploadStudyMaterial` (`studyMaterialRoutes.js:69-125`) lacks MIME allowlist & `%PDF-` magic-byte checks; `/drive/upload` (`studyMaterialService.js:1559`) uses `||` instead of `&&` and lacks magic bytes; `setPublishStatus` (`line 1224`) and `deleteStudyMaterial` (`line 1346`) lack `institution` check for Directors; `getStudyMaterialsForUser` (`lines 728-747`) and `getStudyMaterialHistory` (`lines 830-842`) trigger N+1 serial Google Drive API calls; `deleteStudyMaterial` permanently deletes metadata without preserving archive history or cleaning up Drive.
- 🟡 **Attendance Backend (`src/services/attendanceService.js` + `firestore.rules`):**
  - Working client-to-Firestore implementation with period validation (Period 5 lunch break guard), batch chunking (200 ops), whole-day calculation (`getDayAttendanceStatus`), and real-time student subscriptions.
  - **Partially implemented:** No Express backend API; `savePeriodAttendance` rollback (`lines 294-298`) calls `delete()` on committed refs (can wipe pre-existing records on failed overwrite!); `fetchStudentsForSection` (`line 113`) queries exact `canonicalDept` (misses `'CSE AI'`/`'CSE'`); `saveSingleStudentAttendance` calculates totals non-transactionally (race condition); `deduplicateStudentRoster` / `isMatchingSection` rely on `.endsWith()` matching.
- 🟡 **Timetables Backend (`src/services/timetableService.js` + `firestore.rules`):**
  - Working client-to-Firestore CRUD, real-time subscriptions, canonical slot IDs, and day batch writes.
  - **Partially implemented:** No Express backend API; zero cross-class **teacher double-booking** or **room double-booking** conflict checks; `DEPARTMENTS`, `YEARS`, `SECTIONS` hardcoded in code; no integration with `subjects` collection (subject is free text).
- 🟡 **AI Similarity Detection (`server.js:97-218` + `src/pages/Teacher/SimilarityCheckView.jsx`):**
  - **Critically incomplete:** Unauthenticated endpoint, no upload limits/validation, leaks temp files on error, unverified model `'gemini-3.1-pro'`, hardcoded fake 85% fallback response on error, hardcoded `extractedA`/`extractedB` strings, `GEMINI_API_KEY` missing from `.env.example`, and frontend `SimilarityCheckView.jsx` never calls the API (computes fake seeded random numbers client-side!).

---

## 5. Missing Features and Pending Work

1. **Real AI Similarity Pipeline & Persistence:** Authenticated `POST /api/similarity` tied to Firestore submission IDs (pulling PDFs from Drive server-side rather than trusting arbitrary uploads), real Gemini model name (`gemini-2.5-pro` / configurable via env), real error responses (never fake 85% scores!), persisted similarity reports, and frontend wiring in `SimilarityCheckView.jsx`.
2. **Announcement Management Lifecycle:** Missing `PATCH /api/announcements/:id` (edit) and `DELETE /api/announcements/:id` (soft/hard delete), plus real file storage for announcement attachments (currently accepts raw `url`/`dataUrl` JSON strings instead of Drive/Cloud Storage uploads).
3. **Assignment Management Lifecycle:** Missing `PATCH /api/assignments/:assignmentId` (edit title/dueDate/description) and `DELETE /api/assignments/:assignmentId` (safe delete / archive), plus grading/marks/feedback fields and endpoints on `submissions` (`PATCH /api/submissions/:submissionId/grade`).
4. **Faculty & Student Admin APIs (Backend-Controlled):** User approval (`DirectorViews.jsx:157`), role assignment/whitelist management (`authorized_staff`, `authorized_roles`), and HOD role provisioning have **no backend Admin API endpoints**. Currently there is no UI or API to manage `authorized_staff` / `authorized_roles` at all (must be edited manually in Firebase Console!).
5. **Account/Profile & Roll Number Management:** Missing backend/UI support for `roll`, `enrollmentNo`, `studentId` in `firestore.rules:96` (`isValidUserSchema`), causing roster displays and submission names to fall back to UID prefixes (`googleDriveService.js:2179`).
6. **Frontend Still Using Mock Data / Disconnected From Backend:**
   - `src/pages/Student/StudentDashboard.jsx:5,182-186` — displays **mock assignments** from `src/pages/Teacher/mockData.js` instead of calling `getStudentAssignments()`.
   - `src/pages/Teacher/SimilarityCheckView.jsx:39-48` — generates **fake deterministic random similarity scores** and hardcoded fake passages (`"The efficiency of the algorithm..."`).
   - `src/pages/Teacher/TeacherViews.jsx:885-903` — `handleSaveFallback()` silently inserts fake `local-${Date.now()}` assignments into React state when Drive upload fails.
   - `src/pages/Teacher/AcademicSpacesView.jsx:6`, `DashboardHome.jsx:4`, `TeacherApp.jsx:3`, `announcementsData.js:1`, `TeacherViews.jsx:12` — still import from `mockData.js`.
   - `src/components/OfficialGroupView.jsx:6-30` — completely local React state with mock announcement (`"Upcoming Lab"`), never calls backend.
   - `src/pages/Teacher/AnnouncementPage.jsx:66-68` — reads `localStorage` fallback keys (`sangam_auth_user`, `sangam_faculty_profile`, `user`).
7. **Disconnected Backend Endpoints (Implemented, Never Called by Frontend):**
   - `GET /api/health`
   - `GET /api/auth/verify`
   - `POST /api/storage/google/init-folder`
   - `POST /api/similarity`
   - `POST /api/study-materials/:materialId/unpublish` (UI uses `PATCH /:materialId/publish`)
   - `GET /api/study-materials/:materialId`
   - `GET /api/subjects/:subjectId`
   - `GET /api/assignments/:assignmentId/submissions/:submissionId/file` (UI uses `/api/submissions/:id/file`)
8. **Missing Operational Artifacts:**
   - `firestore.indexes.json` (and reference in `firebase.json`) for composite queries.
   - OpenAPI / Swagger API specification.
   - Structured logging, request correlation IDs, audit trail collection, error tracking (e.g., Sentry).
   - Automated CI workflow for tests, ESLint, and Vite build (only `secret-scan.yml` exists).
   - Automated test coverage reporting (`c8` / Node `--experimental-test-coverage`).
   - `README.md` is still the stock React+Vite template with no backend setup, architecture, or API docs.
   - Root directory contains scratch/debug artifacts (`fix.js`, `out.txt`, `out2.txt`, `out3.txt`, `eye_shapes.txt`, `face_map.txt`, `precise.txt`, `sclera.txt`, `sclera_full.txt`, `recolor.html`, `test_eyes.html`, `screenshot*.png`, `face_crop.png`, `director.png`).

---

## 6. Bugs and Technical Debt

### 6.1 Confirmed Bugs

| # | Severity | Location | Description |
|---|---|---|---|
| B1 | **Critical** | `server.js:67` | **`PATCH` missing from `corsOptions.methods`.** Cross-origin browser preflights fail for `PATCH /api/study-materials/:materialId/publish` (`src/services/studyMaterialService.js:297`) and `PATCH /api/subjects/:subjectId` (`src/services/subjectService.js:187`). |
| B2 | **Critical** | `server.js:144,171-190` | **Invalid/unverified Gemini model (`'gemini-3.1-pro'`) + silent fake fallback.** Any failure (or missing `GEMINI_API_KEY`) returns HTTP `200` with a hardcoded `85%` `"Review recommended"` report claiming microbial growth overlap. |
| B3 | **Critical** | `server.js:196-218` | **Temp file leak on error + crash on missing files.** `req.files['fileA'][0]` throws if missing; `fs.unlinkSync` is not in a `finally` block. |
| B4 | **Critical** | `server/services/googleDriveService.js:2685` | **Allocation revocation bypass in `isTeacherAuthorizedForAssignment`.** If `userAllocations.length === 0`, falls back to department-wide match, allowing unallocated or revoked teachers to view students and submissions in their department. |
| B5 | **High** | `server/services/googleDriveService.js:3216` | **Unsafe `.endsWith()` matching in `isMatchingSection`.** `n1.endsWith(n2) \|\| n2.endsWith(n1)` allows `'Sec AB'` to match `'Sec B'` or `'Sec 1A'` to match `'Sec A'`, causing cross-section access leakage. Similar pattern in `src/services/attendanceService.js:132-133`. |
| B6 | **High** | `server/routes/storageRoutes.js:307-308,484-485` vs `src/services/storageService.js:154,275` | **File size limit mismatch:** Frontend rejects >10 MB; backend allows 15 MB. |
| B7 | **High** | `src/services/storageService.js:195-202` vs `server/routes/storageRoutes.js:419-429` | **`uploadAssignmentPdf` drops `subject` and `checkSimilarity` fields** — never appended to `FormData`, so backend always saves `subject: ''` (or allocation fallback) and `checkSimilarity: false`. |
| B8 | **High** | `src/services/storageService.js:27,494,535,588` | **`getAuthToken(overrideToken)` signature mismatch:** `getAuthToken()` accepts zero parameters, silently ignoring `overrideToken` passed by 3 exported functions. |
| B9 | **High** | `server/services/googleDriveService.js:1942,2382` | **Inconsistent year matching:** Assignments & submissions use strict `studentData.year !== assignment.year`, whereas announcements, subjects, and study materials use canonical `isMatchingYear()` (`'2nd'` vs `'2nd Year'`). |
| B10 | **High** | `firestore.rules:96` vs `server/services/googleDriveService.js:2179,2809` | **Schema mismatch:** `isValidUserSchema` does not permit `roll`, `enrollmentNo`, or `studentId`, so those fields cannot be written via client SDK. |
| B11 | **High** | `src/services/attendanceService.js:294-298` | **Destructive rollback on partial batch failure:** `rollbackBatch.delete(ref)` deletes committed refs even if they overwrote **pre-existing** attendance records. |
| B12 | **Medium** | `src/services/attendanceService.js:113` | **Exact department query misses aliases:** `where('department', '==', canonicalDept)` misses students stored under `'CSE AI'` or `'CSE'`. |
| B13 | **Medium** | `src/services/attendanceService.js:465-483` | **Non-atomic session totals in `saveSingleStudentAttendance`:** Read-then-write without a Firestore transaction can lose concurrent updates to `presentCount`/`absentCount`. |
| B14 | **Medium** | `server/services/studyMaterialService.js:1346` | **`deleteStudyMaterial` erases Firestore doc without audit history or Drive deletion**, unlike `reconcileStaleDrivePublications`, creating orphan Drive files and broken history continuity. |
| B15 | **Medium** | `server/services/googleDriveService.js:244` | **`setInterval` cleanup on serverless:** `stateManager.cleanup()` runs on a 15-min timer that rarely executes on ephemeral Vercel functions, allowing expired `oauth_states` docs to accumulate. |
| B16 | **Medium** | `server/services/subjectService.js:50` | **In-memory-only `subjectFolderLocks`:** Unlike `googleDriveService.folderLocks` (which pairs with Firestore `folderLockUntil`), concurrent multi-instance requests can race when creating subject subfolders. |
| B17 | **Medium** | `server.js:144` / `.env.example` | **Missing env documentation:** `GEMINI_API_KEY`, `FALLBACK_ENCRYPTION_KEYS`, `MAX_ASSIGNMENT_FILE_SIZE`, `MAX_SUBMISSION_FILE_SIZE`, `MAX_STUDY_MATERIAL_FILE_SIZE`, and `TEST_MODE` are undocumented in `.env.example`. |
| B18 | **Low** | `package.json` vs `server/services/googleDriveService.js:2` | **Phantom dependency:** `google-auth-library` is directly imported without being declared in `package.json` `dependencies` (currently satisfied transitively by `firebase-admin`/`@google/genai` with conflicting lockfile ranges `10.5.0`, `^10.3.0`, `^11.0.0`, `^11.1.0`). |

### 6.2 Technical Debt & Architectural Inconsistencies

- **Massive Service File:** `server/services/googleDriveService.js` is **3,231 lines**, mixing OAuth state management, token lifecycle, Drive REST client, allocation checking, assignment CRUD, student submissions, roster queries, and string normalization helpers. Should be split into focused modules (`oauthStateManager.js`, `driveClient.js`, `assignmentService.js`, `submissionService.js`, `studentDirectoryService.js`, `academicMatchers.js`).
- **Duplicated Helpers With Drift:**
  - `CANONICAL_DEPARTMENT_MAP`, `isMatchingDepartment`, `isMatchingSection` duplicated across `googleDriveService.js`, `announcementService.js`, `attendanceService.js`, and `firestore.rules` (with different normalization rules!).
  - `getValidatedUserProfile` duplicated in `announcementService.js`, `subjectService.js`, and `studyMaterialService.js` (with subtle differences: e.g. `announcementService` normalizes `'hod'`/`'admin'`/`'teacher'`, the others don't!).
  - `getApiBaseUrl`, `getAuthToken`, `handleApiError` duplicated across all 4 frontend REST service files (`storageService.js` differs in `getApiBaseUrl` dev behavior vs the other 3!).
- **Route Alias Sprawl:** `storageRoutes.js` mounts duplicate routes across `/api/assignments`, `/api/submissions`, `/api/students`, AND `/api/storage/*` (including odd paths like `/api/submissions/submissions/upload` at line 941).
- **Split Persistence Paradigm:** Attendance & Timetables go directly client→Firestore while Assignments, Submissions, Announcements, Subjects & Study Materials go through Express→Admin SDK. This forces duplicated business logic and validation rules between `firestore.rules` and JS services.
- **Role Model Drift:** `'hod'` / `'head_of_department'` is implemented in `announcementService.js` (backend + frontend) only — unsupported in `firestore.rules`, `App.jsx`, `InteractiveBook.jsx`, `subjectService.js`, `studyMaterialService.js`, and `googleDriveService.js`.
- **Inconsistent `multer` Config & Hardcoded Origin Fallbacks:** Hardcoded `'esangam.vercel.app'` fallback in `googleDriveService.js:285` and `storageRoutes.js:59`; hardcoded `'UEMK'` default institution across `subjectService.js`, `studyMaterialService.js`, `InteractiveBook.jsx`, `AcademicSpacesView.jsx`.
- **ESLint Blind Spot:** `eslint.config.js` configures only `globals.browser` — Node backend files (`server.js`, `server/**`, `scripts/**`) are not configured with `globals.node`.

---

## 7. Security Assessment

### 7.1 Positive Security Controls Observed

- AES-256-GCM encryption for Google OAuth access & refresh tokens with unique 96-bit random IVs and authentication tags (`encryptionService.js`).
- Single-use 256-bit CSPRNG OAuth `state` tokens persisted and consumed atomically via Firestore transactions (`googleDriveService.js:122-186`).
- Zero public Drive sharing links; all file downloads proxy privately through the authenticated Express backend.
- Strict fail-closed guards on `setTestDb`, `setTestDriveApi`, `setCustomDriveService`, `setTestDriveService`, and `OAuthStateManager` test double (throw unless `NODE_ENV === 'test' || TEST_MODE === 'true'`).
- Magic-byte `%PDF-` validation on both assignment and submission uploads (`storageRoutes.js:380-398,568-586`).
- Server-only Firestore lockdown (`allow read, write: if false`) on `faculty_storage_integrations` and `announcements`, plus global default-deny.
- Strong anti-privilege-escalation rules in `firestore.rules` (`canCreateRole`, `isValidStudentApproval`, `areImmutableFieldsUnchanged`).
- Active secret-prevention tooling (`.githooks/pre-commit`, `diff_audit.cjs`, Gitleaks GitHub Action); static scan found **zero committed secrets**.

### 7.2 Security Vulnerabilities & Risks

| ID | Severity | Category | Location | Issue & Impact |
|---|---|---|---|---|
| **S1** | **CRITICAL** | Missing Authentication / DoS | `server.js:196` | `POST /api/similarity` has **no `verifyFirebaseToken`**, no rate limit, no file size limit, and no MIME/magic-byte check. Anyone on the internet can upload arbitrary multi-GB files to exhaust server disk/memory and trigger billed Gemini API calls. |
| **S2** | **HIGH** | Broken Access Control (Privilege Escalation after Revocation) | `server/services/googleDriveService.js:2685` | `isTeacherAuthorizedForAssignment` falls back to department-wide access when a teacher has `0` allocations. Revoking a teacher's last allocation **expands** their access instead of revoking it (exposing section student PII and submissions). |
| **S3** | **HIGH** | Cross-Institution Access (Multi-Tenant Isolation) | `firestore.rules:399` | `users` `allow list` lacks `institution` matching for Directors and Faculty. A Director in Institution A can list all users across Institution B (and Faculty across institutions within the same department name). |
| **S4** | **HIGH** | Cross-Institution IDOR | `server/services/subjectService.js:869`; `server/services/studyMaterialService.js:1224,1346` | `deleteTeacherSubjectAssignment`, `setPublishStatus`, and `deleteStudyMaterial` do **not** verify `caller.institution === resource.institution` for Directors/Admins. |
| **S5** | **HIGH** | Unrestricted File Upload | `server/routes/studyMaterialRoutes.js:69-125,211-256`; `server/services/studyMaterialService.js:1559` | Study material uploads skip MIME allowlisting and `%PDF-` magic-byte checks. `/drive/upload` uses `endsWith('.pdf') \|\| mime.includes('pdf')`, letting arbitrary files (HTML, SVG, JS, executables) pass into Google Drive. |
| **S6** | **HIGH** | Potential Stored XSS & Doc Exhaustion | `server/services/announcementService.js:643-657` | Announcement `attachments` accept arbitrary `url` or `dataUrl` strings without protocol allowlisting (`https://` only) — allowing `javascript:` or `data:text/html` URIs if rendered as links, plus oversized base64 payloads hitting Firestore's 1 MiB document cap. |
| **S7** | **MEDIUM** | Fail-Open Token Revocation Check | `server/middleware/authMiddleware.js:56-68` | Credential errors during `verifyIdToken(idToken, true)` silently fall back to `verifyIdToken(idToken, false)`, allowing revoked tokens to remain valid if server creds misconfigure. |
| **S8** | **MEDIUM** | Incomplete Anti-Spoofing Check | `server/middleware/authMiddleware.js:76-84` | Identity mismatch check only runs on `req.body`, which is `undefined` before `multer` runs on multipart upload routes and doesn't cover `req.query` on GET routes. |
| **S9** | **MEDIUM** | Missing Rate Limiting & Security Headers | `server.js` | No `helmet` (no CSP, HSTS, X-Content-Type-Options, X-Frame-Options) and no rate limiting on OAuth, upload, download, AI, or read endpoints. |
| **S10** | **MEDIUM** | Missing Role Check on OAuth Initiation | `server/routes/storageRoutes.js:19` | `GET /api/storage/google/auth-url` allows *any* authenticated user (including `student` or `pending_approval`) to initiate Google OAuth and store encrypted tokens in `faculty_storage_integrations`. |
| **S11** | **MEDIUM** | Cross-Section Auth Bypass via `.endsWith()` | `server/services/googleDriveService.js:3216`; `src/services/attendanceService.js:132-133` | Substring suffix matching allows `'Sec AB'` / `'Sec 1A'` to match `'Sec B'` / `'Sec A'`. |
| **S12** | **LOW** | Unguarded Test Hook | `server/middleware/authMiddleware.js:16` | `setCustomAuthService` lacks the `NODE_ENV === 'test' \|\| TEST_MODE === 'true'` guard used by other services. |
| **S13** | **LOW** | No Production Boot Guard | `server.js:32-34`; `server/config/firebaseAdmin.js:126-129` | Server boots with missing `TOKEN_ENCRYPTION_KEY` or missing Firebase Admin credentials instead of failing fast when `NODE_ENV === 'production'`. |
| **S14** | **LOW** | Error Info Disclosure | `server.js:255-263`; `authMiddleware.js:122` | Auth middleware embeds raw `error.message` in `401` JSON; missing final generic JSON error handler lets Express emit default HTML error pages. |
| **S15** | **LOW** | Raw UTF-8 Key Acceptance | `server/services/encryptionService.js:53-57` | `validateKey` accepts any 32-byte UTF-8 passphrase, which can have far lower entropy than 32 random bytes (hex/base64). |

---

## 8. Testing and Production Readiness

### 8.1 Existing Test Inventory

The repository contains an impressive **31 test files** in `tests/` (**26,242 LOC**) plus `test_security_rules.mjs` (**188 LOC**):
- **Backend / Security:** `backend_security.test.mjs`, `google_oauth.test.mjs`, `announcements_backend.test.mjs`, `study_materials_backend.test.mjs`, `subject_folder_provisioning.test.mjs`, `subject_editing_and_hierarchy.test.mjs`, `drive_single_source_of_truth.test.mjs`, `study_material_drive_publication.test.mjs`, `study_material_history_archive.test.mjs`, `faculty_drive_library.test.mjs`, `submission_route_e2e.test.mjs`, `teacher_assignment_upload.test.mjs`, `student_assignment_submission.test.mjs`, `student_assignment_pdf_access.test.mjs`, `faculty_submissions_persistence.test.mjs`.
- **Rules / Direct Firestore:** `test_security_rules.mjs`, `student_approval_rules.test.mjs`, `attendance_rules.test.mjs`, `attendance_daily_logic.test.mjs`, `faculty_allocation_system.test.mjs`, `timetable_backend.test.mjs`, `timetable_e2e_verification.test.mjs`, `timetable_live_integration.test.mjs`.
- **UI / Integration:** `announcement_migration_parity.test.mjs`, `dashboard_announcements_filter.test.mjs`, `director_people_filtering.test.mjs`, `director_timetable_management.test.mjs`, `faculty_drive_ui.test.mjs`, `hierarchy_announcements_functional.test.mjs`, `teacher_assignment_form_integration.test.mjs`, `teacher_attendance_roster.test.mjs`, `teacher_settings_storage.test.mjs`.

### 8.2 Verification & Production Readiness Gaps

- **No `test` script in `package.json`:** Developers must manually run `node --test tests/...` or individual scripts.
- **No CI workflow for tests/lint/build:** `.github/workflows/` only runs `secret-scan.yml`.
- **Tests could not be executed in this audit** (`node_modules` missing).
- **Heavy reliance on in-memory mocks:** Backend tests inject `setTestDb` / `setTestDriveApi` / `setCustomAuthService`, which is great for unit speed but did **not** catch: missing `PATCH` in CORS, `google-auth-library` missing from `package.json`, `isTeacherAuthorizedForAssignment` fallback bypass, or missing `firestore.indexes.json`.
- **No coverage reporting** (`c8` / `--experimental-test-coverage`).
- **No observability stack:** Console `console.log`/`console.warn`/`console.error` only — no structured JSON logger (e.g., `pino`), no request IDs, no latency/error metrics, no alerting.
- **No Firestore composite indexes file (`firestore.indexes.json`):** Multiple composite `.where()` queries in `timetableService.js`, `subjectService.js`, `studyMaterialService.js`, and `attendanceService.js` risk runtime `FAILED_PRECONDITION` errors on a fresh Firebase project.
- **No backup / disaster recovery or orphan-file reconciliation job** (e.g., for expired `oauth_states`, `upload_idempotency`, `submission_idempotency`, and Drive files uploaded right before a Firestore write failure).

---

## 9. Overall Backend Completion Assessment

### 9.1 Module-by-Module Assessment Table

| Module/Feature | Current Status | Completion % | Existing Issues | Remaining Work | Priority |
|---|---|---:|---|---|---|
| Express App Infrastructure & Deployment (`server.js`, `api/index.js`, `vercel.json`) | 🟠 Implemented but requires improvement | 65% | Missing `PATCH` in CORS; no `helmet`, rate limiting, body size cap, global JSON error handler, or prod boot checks | Add `PATCH` to CORS, security headers, rate limiting, global error handler, startup env validation, graceful shutdown | P0 |
| Firebase Admin SDK & Config (`server/config/firebaseAdmin.js`, `.env.example`) | 🟠 Implemented but requires improvement | 70% | Silent Option 4 fallback without creds; incomplete `.env.example`; hardcoded `'sangam-30ac8'` | Fail fast in production when creds missing; document all env vars in `.env.example` | P0 |
| Auth Middleware (`server/middleware/authMiddleware.js`) | 🟠 Implemented but requires improvement | 75% | Silent revocation check downgrade; anti-spoofing skips `req.query` & multipart; unguarded `setCustomAuthService` | Fail closed on revocation check in prod; move anti-spoofing post-multer; guard test hook | P0 |
| Firestore Security Rules & RBAC (`firestore.rules`, `test_security_rules.mjs`) | 🟠 Implemented but requires improvement | 72% | `users` `allow list` misses `institution`; missing `roll`/`enrollmentNo`/`studentId`; no `hod`; no `firestore.indexes.json` | Patch `users` `allow list`; extend schema for roll numbers; add explicit rules for 8 collections; add `firestore.indexes.json` | P0 |
| Secret Encryption Service (`server/services/encryptionService.js`) | 🔵 Implemented but not fully verified | 85% | Accepts raw UTF-8 32-byte passphrases; `FALLBACK_ENCRYPTION_KEYS` undocumented | Prefer hex/base64; document key rotation; run tests once deps installed | P2 |
| Google OAuth 2.0 & Drive Core (`storageRoutes.js`, `googleDriveService.js`) | 🔵 Implemented but not fully verified | 78% | `google-auth-library` undeclared; `/auth-url` lacks role check; `setInterval` cleanup ineffective on Vercel; monolithic file | Declare dep; add faculty role check; add TTL/cron cleanup; split `googleDriveService.js` | P1 |
| Assignments API (`storageRoutes.js`, `googleDriveService.js`) | 🟠 Implemented but requires improvement | 70% | Full-collection scan; exact year comparison; missing `.pdf` ext check; 10MB vs 15MB mismatch; missing edit/delete; `storageService.js` drops `subject`/`checkSimilarity` | Add scoped Firestore query + pagination; use `isMatchingYear`; add `.pdf` check; align size limits; add edit/delete; fix frontend FormData | P1 |
| Student Submissions & Review (`storageRoutes.js`, `googleDriveService.js`) | 🟠 Implemented but requires improvement | 72% | `isTeacherAuthorizedForAssignment` fallback bypass (S2); `.endsWith()` section bypass (S11); no grading/feedback API | Fix S2 & S11 immediately; add grading/remarks endpoints; fix `getAuthToken(overrideToken)` | P0 |
| Announcements API (`announcementRoutes.js`, `announcementService.js`) | 🟠 Implemented but requires improvement | 72% | Unvalidated `url`/`dataUrl` attachments (S6); full-collection scans; missing edit/delete; `'hod'` role drift | Validate attachment URLs / move files to storage; index/query cleanly; add edit/delete; resolve `'hod'` role | P0 |
| Subjects & Assignments (`subjectRoutes.js`, `subjectService.js`) | 🔵 Implemented but not fully verified | 78% | `deleteTeacherSubjectAssignment` misses institution check (S4); in-memory-only `subjectFolderLocks` | Add institution boundary check; add Firestore lock lease for subject folder provisioning | P0 |
| Study Materials & Drive Library (`studyMaterialRoutes.js`, `studyMaterialService.js`) | 🟠 Implemented but requires improvement | 68% | Missing MIME/magic-byte validation (S5); missing Director institution check (S4); N+1 serial Drive API calls; hard delete loses history | Add strict file validation; enforce institution check; parallelize/cache Drive verification; soft-delete/archive option | P0 |
| Attendance Backend (`src/services/attendanceService.js` + `firestore.rules`) | 🟡 Partially implemented | 60% | Destructive rollback `delete()`; exact dept query; non-transactional single-student totals; `.endsWith()` matching; no Express API | Fix rollback & transaction race; handle dept aliases; evaluate moving to Express API | P1 |
| Timetables Backend (`src/services/timetableService.js` + `firestore.rules`) | 🟡 Partially implemented | 55% | No teacher/room double-booking checks; hardcoded dept/year/section arrays; free-text subject | Add cross-class conflict validation; link slots to `subjects` collection | P2 |
| AI Similarity Engine (`server.js` + `SimilarityCheckView.jsx`) | 🟡 Partially implemented | 20% | Unauthenticated; no upload limits; temp file leak; invalid model `'gemini-3.1-pro'`; fake 85% fallback; disconnected mock UI | Secure w/ auth + limits; pull PDFs from Drive; real Gemini model + error handling; persist reports; wire UI | P0 |

### 9.2 Transparent Assessment Methodology

**1. Feature Implementation Completeness (Weighted Average = 69.9% ≈ 70%):**

$$\text{Weighted Completion} = \sum_{i=1}^{14} (w_i \times c_i)$$

| Module | Weight ($w_i$) | Completion ($c_i$) | Contribution |
|---|---:|---:|---:|
| Express App Infrastructure & Deployment | 7% | 65% | 4.55% |
| Firebase Admin SDK & Config | 5% | 70% | 3.50% |
| Auth Middleware | 8% | 75% | 6.00% |
| Firestore Security Rules & RBAC | 10% | 72% | 7.20% |
| Secret Encryption Service | 5% | 85% | 4.25% |
| Google OAuth 2.0 & Drive Core | 12% | 78% | 9.36% |
| Assignments API | 9% | 70% | 6.30% |
| Student Submissions & Review | 9% | 72% | 6.48% |
| Announcements API | 8% | 72% | 5.76% |
| Subjects & Assignments | 8% | 78% | 6.24% |
| Study Materials & Drive Library | 8% | 68% | 5.44% |
| Attendance Backend | 4% | 60% | 2.40% |
| Timetables Backend | 3% | 55% | 1.65% |
| AI Similarity Engine | 4% | 20% | 0.80% |
| **Total** | **100%** | — | **69.93%** |

**2. Verified Production Readiness (Weighted Score = 52.8% ≈ 53%):**

| Dimension | Weight | Score | Contribution | Rationale |
|---|---:|---:|---:|---|
| Feature Completeness | 50% | 69.9% | 34.97% | Core academic workflows exist; similarity, grading, admin APIs, edits/deletes incomplete |
| Security & Auth Hardening | 25% | 40.0% | 10.00% | Good encryption/OAuth base, offset by S1–S8 (unauth AI, revocation bypass, multi-tenant IDOR, upload/XSS gaps) |
| Testing & Verification | 15% | 35.0% | 5.25% | 31 test files exist, but unrun here, mock-heavy, no `npm test`, no CI test pipeline, no coverage |
| Ops, Scalability & Observability | 10% | 25.0% | 2.50% | No `firestore.indexes.json`, N+1 Drive calls, full-collection scans, no structured logging/monitoring |
| **Total** | **100%** | — | **52.72%** | **Not production-ready yet** |

---

## 10. Prioritized Development Roadmap

### P0 — Critical (Blockers, Serious Bugs & Security Vulnerabilities)

#### P0.1 — Fix Critical Security & CORS Blockers in `server.js`
- **What:** Add `'PATCH'` to `corsOptions.methods` (`server.js:67`), add `helmet` + rate limiting (`express-rate-limit`), add explicit `express.json({ limit: '1mb' })`, add a final generic JSON error handler (masking stack traces in prod), and fail fast at startup if `NODE_ENV === 'production'` and `TOKEN_ENCRYPTION_KEY` / Firebase Admin credentials are missing.
- **Why:** Currently `PATCH` calls break cross-origin; all endpoints lack DoS/header protections; prod can silently boot misconfigured.
- **Files:** `server.js`, `server/config/firebaseAdmin.js`, `package.json`, `.env.example`.
- **Dependencies:** Install `helmet` and `express-rate-limit` (requires user approval).
- **Effort:** 0.5–1 day.
- **Outcome:** Safe cross-origin `PATCH`, hardened HTTP defaults, fail-fast production startup.
- **Acceptance Criteria:** Cross-origin `OPTIONS`/`PATCH` returns `200`/`204`; security headers present; rate limiter returns `429`; prod boot exits non-zero when required secrets are missing.

#### P0.2 — Lock Down & Repair `POST /api/similarity`
- **What:** Protect with `verifyFirebaseToken` + faculty/director role check + rate limiter; enforce PDF MIME, `.pdf` extension, `%PDF-` magic bytes, and size limit (`15MB`); guarantee temp file cleanup in `finally`; validate `req.files` existence; replace hardcoded `'gemini-3.1-pro'` with configurable env var (`GEMINI_MODEL`, defaulting to a valid Gemini model); remove the fake `85%` fallback response (return `503` / `502` on failure); document `GEMINI_API_KEY` in `.env.example`.
- **Why:** Eliminates an unauthenticated arbitrary-file-upload / API-billing DoS vector (S1) and prevents false academic-misconduct accusations from hardcoded fake fallback reports (B2).
- **Files:** `server.js:97-218`, `.env.example`.
- **Dependencies:** Valid `GEMINI_API_KEY` for live verification.
- **Effort:** 0.5–1 day.
- **Outcome:** Safe, truthful AI similarity endpoint.
- **Acceptance Criteria:** Unauth request returns `401`; non-PDF or oversized upload returns `400`/`413`; missing key returns `503` (never fake `85%`); temp files always deleted on error/success.

#### P0.3 — Close Authorization & Multi-Tenant Isolation Loopholes
- **What:**
  1. Remove the `userAllocations.length === 0` department-wide fallback in `isTeacherAuthorizedForAssignment` (`googleDriveService.js:2685`) — deny when allocations are empty (unless owner or Director).
  2. Replace `.endsWith()` suffix matching in `isMatchingSection` (`googleDriveService.js:3216`, `attendanceService.js:132-133`) with exact canonical section-identifier parsing (e.g. `extractSectionCode()`).
  3. Add `caller.institution === resource.institution` checks for Directors in `subjectService.js:869` (`deleteTeacherSubjectAssignment`) and `studyMaterialService.js:1224,1346` (`setPublishStatus`, `deleteStudyMaterial`).
  4. Add `institution` scoping to `users` `allow list` in `firestore.rules:399` for both Directors and Faculty.
  5. Restrict `GET /api/storage/google/auth-url` (`storageRoutes.js:19`) to active `faculty`/`teacher`/`director` roles.
- **Why:** Fixes S2, S3, S4, S10, S11 — prevents revoked-teacher data leaks, cross-section leaks, and cross-institution IDORs.
- **Files:** `server/services/googleDriveService.js`, `server/services/subjectService.js`, `server/services/studyMaterialService.js`, `server/routes/storageRoutes.js`, `firestore.rules`, `src/services/attendanceService.js`.
- **Dependencies:** None (extract shared `academicMatchers.js` first or in parallel).
- **Effort:** 1–2 days.
- **Outcome:** Strict fail-closed, multi-tenant-isolated authorization across Express and Firestore.
- **Acceptance Criteria:** Unit + emulator tests prove: revoked faculty with 0 allocations get `403`; `'Sec AB'` ≠ `'Sec B'`; Director A cannot mutate Institution B subjects/materials/users; students get `403` on `/auth-url`.

#### P0.4 — Harden File Upload & Announcement Attachment Validation
- **What:**
  1. Add MIME allowlist, `.pdf` extension check, and `%PDF-` magic-byte validation to `handleUploadStudyMaterial` (`studyMaterialRoutes.js`) and `/drive/upload` (`studyMaterialRoutes.js:211`, changing `||` to `&&` in `studyMaterialService.js:1559`). Also add `.pdf` extension check to `handleUploadAssignment` (`storageRoutes.js:370`).
  2. Validate announcement `attachments[].url` to allow only `https://` URLs (reject `javascript:`, `data:`, `http:` except explicit localhost dev) and disallow inline raw `dataUrl` blobs exceeding safe caps (or reject `dataUrl` in favor of real uploads).
  3. Align max file size limits (`10MB` vs `15MB`) between frontend (`storageService.js`) and backend (`storageRoutes.js`).
- **Why:** Mitigates S5 (unrestricted upload) and S6 (stored XSS / Firestore doc limit failures).
- **Files:** `server/routes/studyMaterialRoutes.js`, `server/services/studyMaterialService.js`, `server/routes/storageRoutes.js`, `server/services/announcementService.js`, `src/services/storageService.js`.
- **Dependencies:** None.
- **Effort:** 1 day.
- **Outcome:** Consistent, strict content validation across all upload/attachment endpoints.
- **Acceptance Criteria:** Renamed `.html`/`.exe` fails magic-byte check with `400`; `javascript:` attachment URL returns `400`; size limits match client↔server.

#### P0.5 — Harden `authMiddleware.js` & Declare `google-auth-library`
- **What:** In `authMiddleware.js`, fail closed (return `503`) instead of downgrading `checkRevoked` from `true` to `false` in production (`NODE_ENV === 'production'`); guard `setCustomAuthService` with `NODE_ENV === 'test' || TEST_MODE === 'true'`; run anti-spoofing checks on `req.query` and post-`multer` `req.body` (e.g. reusable `verifyBodyIdentity` middleware). Add `google-auth-library` explicitly to `package.json` `dependencies`.
- **Why:** Prevents silent revocation bypass (S7), multipart UID spoofing (S8), unguarded test hooks (S12), and broken builds when transitive deps shift (B18).
- **Files:** `server/middleware/authMiddleware.js`, `server/routes/storageRoutes.js`, `server/routes/studyMaterialRoutes.js`, `package.json`.
- **Dependencies:** User approval before modifying `package.json`.
- **Effort:** 0.5 day.
- **Outcome:** Fail-closed authentication middleware and reproducible dependency graph.
- **Acceptance Criteria:** Revoked-check credential failure returns `503` in prod; `setCustomAuthService` throws outside test mode; `google-auth-library` is in `package.json`.

---

### P1 — High Priority (Core Backend Gaps & Reliability)

#### P1.1 — Add `firestore.indexes.json` & Eliminate Full-Collection Scans
- **What:** Define composite indexes in `firestore.indexes.json` and wire into `firebase.json`. Replace `assignmentsColl.get()` (`googleDriveService.js:2423`) with scoped `.where('institution', '==', ...)` (plus `teacherUid` or `department`+`year` filters) and pagination. Remove full-collection scan fallback in `announcementService.js:514,559,1009`. Add institution/department filters to `getStudentsForSection` (`googleDriveService.js:3069`).
- **Why:** Prevents production `FAILED_PRECONDITION` errors, cuts Firestore read billing by orders of magnitude, and avoids memory exhaustion as data grows.
- **Files:** `firestore.indexes.json` (new), `firebase.json`, `server/services/googleDriveService.js`, `server/services/announcementService.js`.
- **Dependencies:** P0.3.
- **Effort:** 2 days.
- **Outcome:** Indexed, bounded, paginated Firestore queries everywhere.
- **Acceptance Criteria:** All composite queries execute cleanly on Firestore Emulator with zero unindexed full scans.

#### P1.2 — Fix Attendance Rollback, Aliases & Concurrency Bugs
- **What:** In `attendanceService.js`, snapshot prior records before chunked writes (or restore instead of `delete()` on rollback), query canonical + alias departments (or normalize `department` on student writes), and move `saveSingleStudentAttendance` totals update into `runTransaction`. Add `roll`, `enrollmentNo`, `studentId` to `isValidUserSchema` in `firestore.rules:96`.
- **Why:** Prevents accidental deletion of historical attendance (B11), missing students in rosters (B12), race-condition totals (B13), and missing roll numbers (B10).
- **Files:** `src/services/attendanceService.js`, `firestore.rules`.
- **Dependencies:** P0.3.
- **Effort:** 1.5 days.
- **Outcome:** Safe, accurate, race-free attendance persistence.
- **Acceptance Criteria:** Failed multi-chunk overwrite leaves pre-existing records intact; concurrent single-student marks produce exact totals; roll numbers persist and validate.

#### P1.3 — Complete Assignment, Submission Grading & Announcement CRUD + Fix Frontend Wiring
- **What:**
  1. Fix `src/services/storageService.js` to pass `subject` & `checkSimilarity` in `uploadAssignmentPdf` FormData (B7) and accept `overrideToken` in `getAuthToken` (B8).
  2. Standardize `isMatchingYear()` in `googleDriveService.js:1942,2382` (B9).
  3. Add `PATCH`/`DELETE` endpoints for assignments and announcements, plus `PATCH /api/submissions/:submissionId/grade` for marks & feedback.
  4. Replace `mockData` in `StudentDashboard.jsx` and `OfficialGroupView.jsx` with live API calls; remove `handleSaveFallback()` fake local assignment insertion in `TeacherViews.jsx:885`.
  5. Wire `SimilarityCheckView.jsx` to the repaired backend endpoint (using `assignmentId` + `submissionIdA` + `submissionIdB` pulled from Drive server-side) and persist reports in Firestore.
- **Why:** Closes the remaining core functional gaps and eliminates misleading mock data presented to real users.
- **Files:** `src/services/storageService.js`, `server/routes/storageRoutes.js`, `server/routes/announcementRoutes.js`, `server/services/googleDriveService.js`, `server/services/announcementService.js`, `src/pages/Student/StudentDashboard.jsx`, `src/pages/Teacher/SimilarityCheckView.jsx`, `src/pages/Teacher/TeacherViews.jsx`, `src/components/OfficialGroupView.jsx`.
- **Dependencies:** P0.1, P0.2, P0.3, P0.4.
- **Effort:** 4–5 days.
- **Outcome:** 100% live backend-driven assignments, submissions, grading, announcements, and similarity reports.
- **Acceptance Criteria:** Zero mock data displayed in student/teacher assignment, announcement, or similarity flows; edits/deletes/grades persist and respect RBAC.

#### P1.4 — Build Admin User & Staff Whitelist Management APIs + Resolve `'hod'` Role
- **What:** Add Express endpoints under `/api/admin/staff-whitelist` and `/api/admin/users` (Director-only, institution-scoped) to manage `authorized_staff` / `authorized_roles`, approve students (updating `roll`/`department`/`year`/`section`), and activate/deactivate accounts. Decide formally whether `'hod'` is an active role — if yes, add it to `firestore.rules`, `App.jsx`, `InteractiveBook.jsx`, `subjectService.js`, `studyMaterialService.js`, and `googleDriveService.js`; if not, remove dead `'hod'` branches.
- **Why:** Removes manual Firebase Console edits for onboarding faculty/directors and resolves role-model drift.
- **Files:** New `server/routes/adminRoutes.js`, `server/services/adminService.js`, `firestore.rules`, `src/App.jsx`, `src/components/InteractiveBook.jsx`.
- **Dependencies:** P0.3.
- **Effort:** 2–3 days.
- **Outcome:** Self-contained institution administration with consistent RBAC.
- **Acceptance Criteria:** Director can whitelist faculty, approve students with roll numbers, and deactivate accounts via audited API endpoints; role enums match across all files.

#### P1.5 — Fix N+1 Google Drive API Calls & Add Serverless Cleanup
- **What:** In `studyMaterialService.js` (`getStudyMaterialsForUser`, `getStudyMaterialHistory`), replace serial `for`-loop Drive checks with bounded-concurrency batching (`p-limit` / Promise pool) and short-TTL caching (e.g., 60s in-memory + Firestore `lastVerifiedAt` timestamp) so every page load doesn't hammer Drive API. Replace `setInterval` (`googleDriveService.js:244`) with a Vercel Cron endpoint (`GET /api/internal/cleanup`, protected by `CRON_SECRET`) to purge expired `oauth_states`, `upload_idempotency`, and `submission_idempotency` docs.
- **Why:** Prevents Google Drive rate-limit exhaustion (`429`), slashes listing latency, and stops unbounded growth of ephemeral Firestore collections.
- **Files:** `server/services/studyMaterialService.js`, `server/services/googleDriveService.js`, `server/routes/storageRoutes.js`, `vercel.json`.
- **Dependencies:** P0.3.
- **Effort:** 1.5–2 days.
- **Outcome:** Fast study material listings and bounded ephemeral collection storage.
- **Acceptance Criteria:** Listing 30 materials takes <2s (cached) and bounded concurrency on cold checks; cron endpoint requires valid `CRON_SECRET` and deletes expired state docs.

---

### P2 — Medium Priority (Architecture, Testing, Observability)

#### P2.1 — Refactor `googleDriveService.js` & Deduplicate Shared Helpers
- **What:** Split the 3,231-line `googleDriveService.js` into `oauthStateManager.js`, `driveClient.js`, `assignmentService.js`, `submissionService.js`, and `studentDirectoryService.js`. Centralize `academicMatchers.js` (`getCanonicalDepartment`, `isMatchingDepartment`, `isMatchingYear`, `isMatchingSection`), `userProfileGuard.js` (`getValidatedUserProfile`), and a single frontend `apiClient.js` (removing duplication across `storageService.js`, `announcementService.js`, `studyMaterialService.js`, `subjectService.js`). Add a Firestore distributed lease for `subjectFolderLocks` (`subjectService.js:50`).
- **Why:** Cuts maintenance burden, prevents rule drift, and ensures multi-instance folder provisioning safety.
- **Effort:** 3–4 days.
- **Dependencies:** P0.3, P1.1.
- **Outcome:** Modular, cohesive service architecture with zero duplicate matchers.
- **Acceptance Criteria:** Each service file <500–700 lines; all existing tests updated and passing.

#### P2.2 — Establish Automated Test & CI Verification Pipeline
- **What:** Add `"test"`, `"test:backend"`, and `"test:rules"` scripts in `package.json`; add `globals.node` overrides for `server.js`, `server/**`, `scripts/**`, and `tests/**` in `eslint.config.js`; create `.github/workflows/ci.yml` running `npm ci`, `npm run lint`, `npm run build`, backend unit tests, and Firestore Emulator rules tests (`test_security_rules.mjs`) with coverage output.
- **Why:** Catches regressions, lint issues, and phantom dependencies automatically on every PR.
- **Effort:** 1–2 days.
- **Dependencies:** Install deps; P0.5.
- **Outcome:** Reproducible CI gate verifying code quality, build, backend logic, and security rules.
- **Acceptance Criteria:** Green GitHub Actions CI run across lint, build, unit tests, and emulator rules tests.

#### P2.3 — Structured Logging, Audit Trail & Soft-Delete History
- **What:** Replace ad-hoc `console.*` with structured JSON logging (e.g., `pino`) including request IDs and user UIDs (never tokens/secrets). Record sensitive actions (student approval, allocation grant/revoke, material publish/delete, whitelist changes) in an append-only `audit_logs` collection. Update `studyMaterialService.deleteStudyMaterial` to support soft-delete/archiving so lifecycle history isn't lost.
- **Why:** Essential for diagnosing production incidents, academic compliance, and forensic review.
- **Effort:** 2 days.
- **Dependencies:** P0.1.
- **Outcome:** Searchable, redacted operational logs and immutable academic audit trail.
- **Acceptance Criteria:** Every HTTP request logs JSON with `requestId`, `statusCode`, `durationMs`; sensitive mutations write `audit_logs` entries.

#### P2.4 — Timetable Cross-Class Conflict Detection & Subject Linking
- **What:** Add conflict checks (teacher double-booking and room double-booking across classes for the same day/period) and link timetable slots to `subjects` IDs rather than free-text subject strings. Move hardcoded `DEPARTMENTS`/`YEARS`/`SECTIONS` into an institution config document.
- **Why:** Prevents invalid schedules and keeps curriculum data normalized.
- **Effort:** 2 days.
- **Dependencies:** P1.4.
- **Outcome:** Validated, conflict-free timetables tied to real curriculum subjects.
- **Acceptance Criteria:** Attempting to book the same teacher or room in two classes at the same day/period returns a clear conflict error.

---

### P3 — Low Priority (Enhancements & Housekeeping)

#### P3.1 — Clean Up Repo Artifacts, Consolidate Route Aliases & Add API Docs
- **What:** Remove root scratch files (`fix.js`, `out*.txt`, `eye_shapes.txt`, `face_map.txt`, `precise.txt`, `sclera*.txt`, `recolor.html`, `test_eyes.html`, `screenshot*.png`, `face_crop.png`, `director.png`), flatten nested `Sangam-main/Sangam-main` structure if unintended, remove redundant legacy route aliases after frontend audit (e.g. `/api/submissions/submissions/upload`), author a real `README.md` with setup/architecture docs, and publish an OpenAPI 3.1 spec.
- **Effort:** 1–2 days.
- **Acceptance Criteria:** Clean repo root, accurate onboarding `README.md`, browsable OpenAPI spec.

#### P3.2 — Server-Side PDF Validation & Key Rotation Tooling
- **What:** Tighten `encryptionService.validateKey` to reject low-entropy raw ASCII strings (or require hex/base64), document `FALLBACK_ENCRYPTION_KEYS` rotation workflow, and add a CLI script to re-encrypt `faculty_storage_integrations` records during key rotation.
- **Effort:** 1 day.
- **Acceptance Criteria:** Documented, tested zero-downtime encryption key rotation script.

#### P3.3 — Optional Express Migration for Attendance & Timetables
- **What:** Evaluate migrating direct Firestore writes (`attendanceService.js`, `timetableService.js`) behind Express endpoints for unified logging, rate limiting, and single-source-of-truth validation (if multi-client/mobile apps are planned).
- **Effort:** 3–5 days.
- **Acceptance Criteria:** Single validation/authorization path in Express with Firestore rules locked down for those collections.

---

## 11. Recommended Immediate Next Steps

### Top 5 Most Important Tasks to Work on Next

1. **Close Authorization & Multi-Tenant Loopholes (P0.3)** — Highest real-world data exposure risk (revoked faculty bypass, cross-section `.endsWith()`, cross-institution IDORs).
2. **Fix CORS `PATCH`, Security Headers, Rate Limiting & Prod Boot Guard (P0.1)** — Fixes broken production `PATCH` calls and hardens the Express perimeter.
3. **Lock Down & Repair `POST /api/similarity` (P0.2)** — Removes the unauthenticated upload/AI-billing DoS hole and stops fake 85% plagiarism scores.
4. **Harden File Uploads & Announcement Attachments (P0.4)** — Prevents arbitrary file uploads and stored XSS / oversized Firestore attachment payloads.
5. **Install Dependencies, Fix `google-auth-library` & Run Full Existing Test Suite + Add CI (P0.5 + P2.2)** — Establishes a verified green baseline before refactoring or adding new features.

### Single Best Task to Start Immediately

**Start with `P0.3` — Authorization & Multi-Tenant Isolation Fixes** (paired quickly with `P0.1` CORS `PATCH` + `P0.2` auth on `/api/similarity` in the same security-hardening PR batch).

**Why this takes precedence:**
- Every other feature (new APIs, refactoring, UI wiring) builds on top of the trust boundary. Right now, Project Sangam has **active authorization bypasses** where revoking a faculty member's allocations actually *grants* broader department access (`googleDriveService.js:2685`), a Director can mutate another institution's subjects/materials (`subjectService.js:869`, `studyMaterialService.js:1224,1346`), `firestore.rules:399` omits institution checks on `users` `allow list`, and `.endsWith()` enables cross-section matches (`googleDriveService.js:3216`).
- All of these fixes are **small, surgical, zero-new-dependency changes** that immediately raise the backend's security posture without altering frontend UX.

### Step-by-Step Implementation Plan for `P0.3`

1. **Confirm baseline test execution:** Run `npm install` (outside audit mode, once approved) and run the existing relevant tests (`tests/faculty_submissions_persistence.test.mjs`, `tests/teacher_attendance_roster.test.mjs`, `tests/study_materials_backend.test.mjs`, `tests/subject_editing_and_hierarchy.test.mjs`) to record current behavior.
2. **Create canonical `extractSectionCode()` / strict `isMatchingSection()`:** Reject suffix matches like `'Sec AB'` vs `'Sec B'`; only allow explicit normalized formats (`A`, `Sec A`, `Section A`, `CSE-A`).
3. **Fix `isTeacherAuthorizedForAssignment` (`googleDriveService.js:2685`):** Remove the `if (userAllocations.length === 0)` department fallback so teachers with zero active allocations return `false`.
4. **Add institution checks for Directors:** Check `caller.institution && doc.institution && caller.institution !== doc.institution` in `subjectService.deleteTeacherSubjectAssignment` and `studyMaterialService.setPublishStatus` / `deleteStudyMaterial`.
5. **Restrict `/api/storage/google/auth-url` (`storageRoutes.js:19`):** Load user profile from Firestore and reject `student` or non-active accounts with `403`.
6. **Harden `firestore.rules:399`:** Add institution matching for Directors and Faculty in `users` `allow list`.
7. **Add targeted regression tests** for every one of those 5 loopholes and run both unit tests and `test_security_rules.mjs` against the Firestore Emulator.

### Architectural Decisions Required Before Further Development

1. **Is `'hod'` (Head of Department) an official role?** Currently half-built only in announcements. Confirm whether to roll it out across rules/auth/UI/all services or remove it.
2. **Backend Boundary Strategy:** Keep **Attendance & Timetables** as direct client→Firestore (fast real-time `onSnapshot`, dual maintenance with `firestore.rules`), or migrate them behind Express APIs (single validation layer, needed if building mobile apps)?
3. **Single-Tenant vs Multi-Tenant (Institution Isolation):** Multiple `'UEMK'` defaults exist alongside multi-institution checks. Decide whether Sangam is strictly single-institution or multi-tenant SaaS — if multi-tenant, remove all `'UEMK'` defaults and enforce `institution` on every query and rule.
4. **Announcement Attachment Storage:** Store announcement attachments via Google Drive (matching assignments/study materials) or Firebase Cloud Storage, rather than inline URLs/dataUrls in Firestore documents.
5. **Similarity Analysis Architecture:** Confirm synchronous request-response vs async background job (persisted in Firestore) for comparing PDFs pulled directly from Google Drive, plus which Gemini model tier to standardize on.

---

## 12. Final Verdict

Project Sangam's backend is **substantially built (~70% feature-complete)** and demonstrates thoughtful security engineering in its foundational primitives (AES-256-GCM token encryption, transactional single-use OAuth states, fail-closed test guards, magic-byte PDF verification on assignments/submissions, and Drive single-source-of-truth reconciliation).

However, at **~53% estimated production readiness**, it is **not ready for production deployment** today due to:
1. Unauthenticated, unvalidated, fake-fallback AI similarity endpoint (`POST /api/similarity`).
2. Cross-origin `PATCH` breakage in CORS (`server.js:67`).
3. High-severity authorization/multi-tenant loopholes (allocation-revocation fallback bypass, `.endsWith()` section matching, missing institution checks).
4. Missing upload/attachment validation on study materials and announcements.
5. Operational gaps (`node_modules`/CI tests unverified, undeclared `google-auth-library`, no `firestore.indexes.json`, N+1 Drive API calls, full-collection scans, no structured logging/monitoring).

Focusing a **1–2 week stabilization sprint** on the **P0 items (P0.1–P0.5)** and **foundational P1 items (P1.1, P1.2, P1.5)** will close every confirmed security vulnerability, make cross-origin API calls and Firestore queries reliable, and establish a verified CI-backed baseline — putting Project Sangam cleanly on track for a safe pilot/production launch.
