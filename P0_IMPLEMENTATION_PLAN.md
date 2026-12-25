# Project Sangam — P0 Security Implementation & Environment Recovery Plan

**Status:** PLANNING ONLY — Pending explicit user approval before modifying any code, dependencies, or configs  
**Date:** 2026-12-24  
**Project Root:** `C:\Users\user\Downloads\Sangam-main\Sangam-main`  
**Prerequisites:** [BACKEND_AUDIT_REPORT.md](BACKEND_AUDIT_REPORT.md) and approved choices from [ARCHITECTURAL_DECISIONS.md](ARCHITECTURAL_DECISIONS.md)

---

## Part 1: Safe Local Development Environment Recovery (Phase 0)

> **Golden Rule:** Never use production Firebase credentials, production Firestore databases, real Google OAuth client secrets, or live user data during local recovery and testing.

### Step 0.1 — Version Control Recovery (Non-Destructive)
The workspace currently has **no `.git` directory** (extracted ZIP archive).
1. **First verify** whether a real Git repository exists elsewhere on the machine (e.g., another clone or GitHub remote) — **do not** run `git init` blindly if you intend to copy/connect back to the existing history!
2. **If reconnecting to an existing GitHub remote:** Clone into a separate folder, check `git log`, and diff against `Sangam-main/Sangam-main` before copying anything, so zero remote commit history is overwritten.
3. **If no prior history needs merging (or creating a fresh local tracking repo for safe rollbacks):**
   - Run `git init` inside `C:\Users\user\Downloads\Sangam-main\Sangam-main`
   - Verify `.gitignore` covers `.env`, `.env.local`, `*.pem`, `*.key`, `*serviceAccountKey*.json`, `node_modules`, `dist`, `uploads`
   - Create a baseline snapshot commit **only after** running a manual secret check (`node scripts/diff_audit.cjs --test` and verifying no `.env*` files other than `.env.example` are staged)
   - Re-enable the pre-commit hook: `git config core.hooksPath .githooks`
   - Verify `npm run audit:secrets` now exits `0`

### Step 0.2 — Dependency Installation & Missing Direct Dependencies
1. Inspect `package.json` & `package-lock.json` integrity without mutating yet.
2. Run **`npm ci`** (not `npm install`) to reproduce the exact lockfile tree cleanly.
   - Check Node compatibility: Node `v24.21.0` is installed locally; confirm no native addon build failures.
   - If `npm ci` fails due to lockfile/Node version mismatch, capture the exact error before falling back.
3. Add **missing direct dependency** explicitly (requires approval):
   - `google-auth-library` (imported directly at `server/services/googleDriveService.js:2`, currently only transitive with conflicting ranges `10.5.0`, `^10.3.0`, `^11.0.0`, `^11.1.0` in `package-lock.json`). Pin cleanly to match `firebase-admin`/`@google/genai` resolution (check `npm ls google-auth-library` first).
4. Optional security dependencies for P0.1 (requires approval):
   - `helmet` (HTTP security headers)
   - `express-rate-limit` (rate limiting; note: works per-instance in serverless Vercel — document that limitation clearly; upgrade to Redis/Upstash only if distributed throttling becomes necessary).
5. Run read-only vulnerability check: `npm audit --omit=dev` (log findings; do **not** run `npm audit fix --force`).

### Step 0.3 — Safe Local Environment Variables (`.env.local`)
Create an untracked `.env.local` **using test/dummy/emulator values only**:
- `NODE_ENV=development`
- `PORT=3001`
- `ALLOWED_ORIGINS=http://localhost:5173,http://127.0.0.1:5173`
- `FRONTEND_URL=http://localhost:5173`
- `TOKEN_ENCRYPTION_KEY=` — generate a **fresh local-only** 32-byte hex key: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
- `FIREBASE_PROJECT_ID=sangam-30ac8-test` (use a **test/emulator project ID**, never prod!)
- `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080`
- `GEMINI_API_KEY=` (leave blank initially so we can verify honest `503 AI_NOT_CONFIGURED` behavior!)
- `GEMINI_MODEL=gemini-3.1-pro-preview`
- `DEFAULT_INSTITUTION=UEMK` (if ADR-3 Option B is approved)
- Leave `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` blank unless testing against a **dedicated dev/sandbox OAuth client** with localhost redirect URI.
- Update `.env.example` with placeholders for `GEMINI_API_KEY`, `GEMINI_MODEL`, `FALLBACK_ENCRYPTION_KEYS`, `MAX_ASSIGNMENT_FILE_SIZE`, `MAX_SUBMISSION_FILE_SIZE`, `MAX_STUDY_MATERIAL_FILE_SIZE`, `DEFAULT_INSTITUTION`, `TEST_MODE`.

### Step 0.4 — Firebase Emulator Suite Setup
1. `firebase.json` already configures the Firestore Emulator on `127.0.0.1:8080`.
2. Verify Java runtime availability (required by Firebase Emulator Suite): `java -version`.
3. Verify Firebase CLI availability: `npx -y firebase-tools@latest --version`.
4. Start Firestore Emulator locally (in a separate terminal or via `emulators:exec`):
   `npx -y firebase-tools@latest emulators:exec --only firestore --project sangam-30ac8-test "node test_security_rules.mjs"`
5. Notice `test_security_rules.mjs` and the 7 `@firebase/rules-unit-testing` files in `tests/` (`attendance_rules`, `director_timetable_management`, `faculty_allocation_system`, `student_approval_rules`, `timetable_backend`, `timetable_e2e_verification`, `timetable_live_integration`) target `127.0.0.1:8080` safely without touching production.

### Step 0.5 — Baseline Verification Run (Record Before Touching Code!)
Run and capture baseline results into a local log before any P0 edits:
1. **Pure Node Backend Unit/Integration Tests (23 files):**  
   Run each via `NODE_ENV=test TEST_MODE=true node --test <file>` (or PowerShell `$env:NODE_ENV='test'; $env:TEST_MODE='true'; node --test tests/<file>`).  
   *(Check `announcement_migration_parity.test.mjs`, which imports `react` — verify it runs after `npm ci`.)*
2. **Firestore Security Rules Tests (8 files):**  
   Run inside `firebase emulators:exec --only firestore --project sangam-30ac8-test "..."`.
3. **Lint & Build:**
   - `npm run lint` *(expect errors on backend files because `eslint.config.js` only configures `globals.browser` — log exact baseline!)*
   - `npm run build` *(verify clean Vite production bundle)*
4. **Secret Scanner:**
   - `npm run audit:secrets:test`
   - `npm run audit:secrets` (once `.git` is restored/initialized)

---

## Part 2: Complete Sweep for Similar Authorization Vulnerabilities

Before designing P0.3, a systematic codebase scan was run across `server/`, `src/services/`, and `firestore.rules`. Beyond the bugs originally reported in `BACKEND_AUDIT_REPORT.md`, **four additional related authorization flaws** were found and are included in this plan:

| Finding | Location | Issue |
|---|---|---|
| **NEW-1: Fail-open `institution` comparisons** | `googleDriveService.js:1928,2370,2468,2600,2665,2955,3063`; `studyMaterialService.js:496,656,677,947,1046,1078,1087`; `subjectService.js:310,522` | Pattern `if (caller.institution && doc.institution && caller.institution !== doc.institution)` **silently permits cross-tenant access** whenever *either* `caller.institution` or `doc.institution` is empty/missing. |
| **NEW-2: Client-supplied `institution` query fallback** | `server/routes/storageRoutes.js:894-899` (`GET /api/students`); `server/routes/subjectRoutes.js:23-31,66-72` | Accepts `req.query.institution` / `req.body.institution` when `userData.institution` is absent instead of deriving tenant strictly from the verified profile. |
| **NEW-3: Missing `department` check on non-owner faculty single-material fetch** | `server/services/studyMaterialService.js:1071-1084` (`getStudyMaterialById`) | Non-owner faculty can fetch any *published* material in the same institution regardless of department, whereas `getStudyMaterialsForUser` (line 678) restricts to matching department. |
| **NEW-4: Client & server PDF check bypass on `/drive/upload`** | `server/services/studyMaterialService.js:1559`; `src/services/studyMaterialService.js:410` | Backend uses `endsWith('.pdf') \|\| mimeType.includes('pdf')` (allowing `evil.html` with spoofed MIME or `fake.pdf` without `%PDF-` magic bytes). Frontend mirrors the same weakness. |
| *(Pre-existing Note)* Legacy department-less allocations | `googleDriveService.js:1410,1436`; `announcementService.js:445,1215,1245` | `!data.department \|\| isMatchingDepartment(...)` allows legacy `{teacherUid}_{year}_{section}` docs without a `department` field to match **any** department. Keep scoped compatibility only when verifying `facultyProfile.department` matches, matching `firestore.rules:188`. |

---

## Part 3: Detailed P0 Implementation Plan

> **Implementation Order:** `P0.1` → `P0.3` → `P0.4` → `P0.2` (or batch `P0.1`+`P0.3` as PR 1, `P0.4`+`P0.2` as PR 2 so each batch is small, reviewable, and easy to roll back).

---

### P0.1 — CORS, Security Headers, Rate Limiting & Global Error Handling

#### Scope
1. **Fix missing `PATCH` in CORS (`server.js:67`):**
   - Change `methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']` → `['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']`.
   - Review `allowedOrigins` (`server.js:38-55`): confirm local dev origins stay allowed only outside production (`NODE_ENV !== 'production'`), and trim trailing slashes on configured `ALLOWED_ORIGINS` / `FRONTEND_URL`.
   - Confirm `allowedHeaders` (`server.js:68-74`) covers `Content-Type`, `Authorization`, `X-Requested-With`, `X-Idempotency-Key` (note: HTTP header matching is case-insensitive in CORS, keep clean deduplicated casing).
   - Confirm `credentials: true` is paired with strict explicit origin allowlist (never `*`!).
   - Return clean `403` JSON for disallowed origins (already handled at lines 256–261; keep).
   - Explicitly add `optionsSuccessStatus: 204` and `maxAge: 600` (caches preflight for 10 min).
2. **Add Security Headers (`helmet`):**
   - `app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }))` (API serves PDFs/JSON cross-origin to Vite/Vercel frontends).
3. **Add Baseline Rate Limiting (`express-rate-limit`):**
   - General API limiter: e.g., `120 req / min / IP` (skip `/api/health`).
   - Strict limiter for expensive/auth-sensitive endpoints:
     - `/api/similarity`: `10 req / 15 min / user` (keyed by verified `req.userId`!)
     - `/api/storage/google/auth-url`: `10 req / 15 min / user`
     - Upload routes (`/api/assignments/upload*`, `/api/submissions/upload*`, `/api/study-materials/upload*`, `/api/study-materials/drive/upload`): `20 req / 15 min / user`
   - *Serverless caveat:* Document that in-memory rate-limit stores are per-instance on Vercel; still mitigates burst abuse and protects local/single-container deployments.
4. **Explicit JSON Body Size Limit & Global Error Handler:**
   - Replace `app.use(express.json())` (`server.js:79`) with `app.use(express.json({ limit: '1mb' }))` (note: if transitional small `dataUrl` attachments up to 500 KB remain in P0, `1mb` accommodates them safely).
   - Replace the CORS-only error handler (`server.js:255-263`) with a full 4-arg JSON error handler that handles CORS (`403`), malformed JSON `SyntaxError` (`400`), `MulterError` (`400`/`413`), and fallback `500` (returning generic message in `NODE_ENV === 'production'`, never leaking stack traces).
5. **Production Startup Validation:**
   - In `server.js` (lines 25–35) and `server/config/firebaseAdmin.js` (lines 126–129): when `NODE_ENV === 'production'` (or `process.env.VERCEL === '1'`), refuse to boot (or throw on init) if `TOKEN_ENCRYPTION_KEY` is missing/invalid or if no Firebase Admin credentials (`GOOGLE_APPLICATION_CREDENTIALS`, `FIREBASE_CLIENT_EMAIL`+`FIREBASE_PRIVATE_KEY`, or GCP ADC) are configured.
   - Add `SIGTERM`/`SIGINT` graceful shutdown handler for non-serverless `serverInstance`.

#### Regression Analysis
- **Affected Files & Functions:** `server.js` (`corsOptions`, middleware stack, error handler, startup), `server/config/firebaseAdmin.js` (`getFirebaseAdmin`), `package.json` (`helmet`, `express-rate-limit`).
- **Existing Functionality Impacted:** Cross-origin `PATCH` calls (`PATCH /api/study-materials/:materialId/publish`, `PATCH /api/subjects/:subjectId`) are *fixed*. Local dev (`localhost:5173`, `127.0.0.1:5173`, `localhost:3000`) continues working unchanged.
- **Database / Schema Changes:** None.
- **Frontend Compatibility:** 100% backward-compatible. Verify PDF downloads still succeed with `crossOriginResourcePolicy: 'cross-origin'`.
- **Positive Tests:**
  - `OPTIONS /api/study-materials/123/publish` from allowed origin with `Access-Control-Request-Method: PATCH` → `204` with `PATCH` in `Access-Control-Allow-Methods`.
  - `GET /api/health` returns `200` with `helmet` headers (`X-Content-Type-Options: nosniff`, etc.).
  - Valid `100KB` JSON body succeeds.
- **Negative / Security Regression Tests:**
  - `OPTIONS` / `GET` from `https://evil.example.com` → `403` JSON error.
  - Malformed JSON body → `400` JSON (not HTML stack trace).
  - Exceeding rate limit → `429`.
  - `NODE_ENV=production` without `TOKEN_ENCRYPTION_KEY` → fails fast.
  - `NODE_ENV=production` with `Origin: http://localhost:5173` → rejected unless explicitly listed in `ALLOWED_ORIGINS`.
- **Rollback Strategy:** Revert `server.js` & `firebaseAdmin.js` commit; remove added middleware packages if needed. No DB state to undo.
- **Acceptance Criteria:** All preflight tests pass including `PATCH`; zero HTML error pages emitted; prod boot fails cleanly on missing secrets; existing backend tests remain green.

---

### P0.2 — Similarity Endpoint Security & Integrity (`POST /api/similarity`)

#### Scope
1. **Authentication & Role Authorization:**
   - Apply `verifyFirebaseToken` BEFORE `multer` so unauthenticated callers cannot even stream multipart payloads to disk!
   - Add role guard: only active `faculty`, `teacher`, or `director` users (loaded authoritatively from Firestore `users/{uid}`) may call `POST /api/similarity`; students & pending users get `403`.
2. **Upload Validation & Safe Limits:**
   - Add `limits: { fileSize: MAX_SIMILARITY_FILE_SIZE (default 10–15MB), files: 2 }` to `similarityMulter`.
   - Wrap `upload.fields(...)` in a dedicated error-handling middleware mapping `LIMIT_FILE_SIZE` → `413`, unexpected fields/count → `400`.
   - Verify both `req.files?.fileA?.[0]` and `req.files?.fileB?.[0]` exist (return `400` cleanly if missing).
   - For **both** files, validate: non-empty (`size > 0`), MIME in `['application/pdf', 'application/x-pdf']`, `.pdf` extension, and `%PDF-` magic bytes (matching `handleUploadSubmission`).
3. **Guaranteed Temporary File Cleanup:**
   - Wrap reading, validation, and `engine.analyze()` in `try { ... } finally { ... }`, deleting **both** `fileA.path` and `fileB.path` (if present and existing) on every success, validation failure, and exception path.
4. **Rate Limiting:**
   - Apply dedicated per-user limiter (`10 req / 15 min / req.userId`) after `verifyFirebaseToken`.
5. **Eliminate Fabricated Fallback & Verify AI Model Configuration:**
   - Remove the hardcoded fake `85%` / `"microbial growth"` fallback in `SimilarityEngine.analyze()` (`server.js:171-190`).
   - Check `process.env.GEMINI_API_KEY` explicitly before calling Gemini: if absent, throw a typed error returning HTTP `503` (`code: 'AI_NOT_CONFIGURED'`).
   - Replace hardcoded `'gemini-3.1-pro'` (`server.js:144`) with `process.env.GEMINI_MODEL || 'gemini-3.1-pro-preview'` (verified active model code in Gemini API docs supporting PDF `inlineData` and structured output).
   - Validate the parsed JSON output has finite numeric scores `0–100`, string `matchingPages`, integer `matchingSections`, array `evidence`, and string `recommendation`; if Gemini errors or returns invalid JSON, return HTTP `502` (`code: 'AI_ANALYSIS_FAILED'`).
   - Do **not** return fake strings `'Extracted content from A (processed server-side)'` — omit or return `null` with clear metadata (`model`, `analyzedAt`, `fileAName`, `fileBName`).
   - Document `GEMINI_API_KEY`, `GEMINI_MODEL`, and `MAX_SIMILARITY_FILE_SIZE` in `.env.example`.
6. **Frontend Integration Assessment (No Big Rewrite in P0):**
   - `SimilarityCheckView.jsx` currently never calls `/api/similarity` and fabricates deterministic random scores client-side.
   - **Recommended P0 action:** Do **not** build the full Drive-comparison UI inside P0; keep `P0.2` focused on securing `POST /api/similarity` and add a **minimal safety label/guard** (or defer UI switch to Phase 4 when `POST /api/assignments/:id/similarity/compare` pulls PDFs from Drive per ADR-5 Option C). Explicitly confirm whether you want the fake random scores in `SimilarityCheckView.jsx` hidden/flagged with a "Demo preview / AI analysis unavailable" banner in P0.

#### Regression Analysis
- **Affected Files & Functions:** `server.js` (`SimilarityEngine`, `POST /api/similarity`), `.env.example`.
- **Existing Functionality Impacted:** No current frontend flow calls `POST /api/similarity`, so **zero regression** to active student/teacher/director UI flows.
- **Database / Schema Changes:** None in P0 (persisted `similarity_reports` collection deferred to Phase 4 per ADR-5).
- **Frontend Compatibility:** Response `report` object preserves the exact keys consumed by `TeacherViews.jsx:932–990` (`overallSimilarity`, `textSimilarity`, `semanticSimilarity`, `visualSimilarity`, `structuralSimilarity`, `matchingSections`, `matchingPages`, `evidence[]`, `recommendation`).
- **Positive Tests:**
  - Authenticated faculty with 2 valid PDFs + mocked Gemini client returning valid JSON → `200` with schema-validated `report` and temp files deleted.
- **Negative / Security Regression Tests:**
  - No `Authorization` header → `401`, no files created on disk.
  - Authenticated `student` or `pending_approval` → `403`, no files created on disk.
  - Missing `fileB` → `400`, `fileA` temp file deleted.
  - Non-PDF renamed to `.pdf` → `400 INVALID_PDF_SIGNATURE`, both temp files deleted.
  - File > max size → `413 FILE_TOO_LARGE`.
  - Missing `GEMINI_API_KEY` → `503 AI_NOT_CONFIGURED` (assert response does NOT contain `85` or `"microbial growth"`).
  - Gemini throws / returns malformed JSON → `502 AI_ANALYSIS_FAILED` (assert temp files deleted).
  - 11th request in 15 min from same user → `429`.
- **Rollback Strategy:** Revert `server.js` change (or disable route with `503` feature flag if Gemini API experiences issues).
- **Acceptance Criteria:** Endpoint is authenticated, role-restricted, rate-limited, validates PDFs strictly, never leaks temp files, uses `gemini-3.1-pro-preview`, and never emits fabricated similarity scores.

---

### P0.3 — Authorization & Multi-Tenant Isolation

#### Scope
1. **Create Shared Canonical Matcher Utility (`server/utils/academicMatchers.js`):**
   - Consolidate `CANONICAL_DEPARTMENT_MAP`, `getCanonicalDepartment`, `getDepartmentAliases`, `isMatchingDepartment`, `isMatchingYear`, and a **strict, non-substring `isMatchingSection`** (no `.endsWith()`!).
   - **Strict `extractSectionCode(raw)` design:**
     - Trim & uppercase, collapse internal whitespace/punctuation.
     - Accept exact forms:
       - `'A'`, `'B'`, `'C'`, `'D'` (single letter or alphanumeric code like `'A1'` if explicitly after prefix)
       - `'SEC A'`, `'SECTION A'`, `'SECA'`, `'SECTIONA'`
       - `'<DEPT>-A'` only when prefix matches a known department code (`CSE`, `IT`, `ECE`, `EE`, `ME`, `CE`, `BT`) — e.g. `CSE-A` → `A`.
     - Extract normalized code and compare **strict equality (`code1 === code2`)**.
     - Reject ambiguous cross-section matches: `'Sec AB'` vs `'Sec B'` → `false`; `'Section 1A'` vs `'Section A'` → `false`; `'Sec A1'` vs `'Sec 1'` → `false`.
     - Mirror the exact same logic in `src/services/attendanceService.js:132-136` (remove `.endsWith()`!).
2. **Eliminate Allocation-Revocation Bypass (`server/services/googleDriveService.js:2685`):**
   - In `isTeacherAuthorizedForAssignment`, **delete** lines 2684–2687 (`if (userAllocations.length === 0 && teacherUserData.department && assignment.department) return isMatchingDepartment(...)`).
   - Result: A teacher who is NOT the assignment owner and has **0** active matching `teacher_allocations` returns `false` (`403 FORBIDDEN_SCOPE`).
   - Also check `alloc.institution` inside `allocMatch` (when present, fail closed if it mismatches `assignment.institution`), and ensure `alloc.status` isn't `'revoked'`/`'inactive'` (reuse `isValidActiveAllocation` from `announcementService.js`!).
   - *Legacy allocation note:* For legacy `{teacherUid}_{year}_{section}` docs missing `data.department` (`googleDriveService.js:1410,1436`; `announcementService.js:445,1215,1245`), only match when `facultyProfile.department` matches the requested department (aligning with `firestore.rules:188`).
3. **Fail-Closed Institution Boundaries Across All Services & Routes:**
   - Helper `assertSameInstitution(callerInst, resourceInst)`: returns `false` / throws `403 FORBIDDEN_INSTITUTION` if **either** value is missing/empty OR if trimmed values differ!
   - Apply consistently in:
     - `server/services/subjectService.js:310,522,869` (`updateSubject`, `getSubjectById`, **`deleteTeacherSubjectAssignment`** — currently completely missing!).
     - `server/services/studyMaterialService.js:496,656,677,947,1046,1078,1087,1224,1346` (`uploadStudyMaterial`, `getStudyMaterialsForUser`, `getStudyMaterialHistory`, `getStudentStudyMaterialHistory`, `getStudyMaterialById`, **`setPublishStatus`**, **`deleteStudyMaterial`** — last two currently completely missing!).
     - Also fix `studyMaterialService.js:1071-1084` (`getStudyMaterialById`): require `isMatchingDepartment(caller.department, material.department)` for non-owner faculty (matching `getStudyMaterialsForUser` line 678).
     - `server/services/googleDriveService.js:1928,2370,2468,2600,2665,2955,3063` (`uploadStudentSubmission`, `isStudentAuthorizedForAssignment`, `getAssignmentsForUser`, `getAssignmentFile`, `isTeacherAuthorizedForAssignment`, `getSubmissionFile`, `getStudentsForSection`).
     - `server/routes/storageRoutes.js:894-899` (`GET /api/students`): derive `institution` exclusively from `userData.institution`; reject if client passes a different `req.query.institution` (`403`).
     - `server/routes/subjectRoutes.js:23-31,66-72`: ignore/reject client-supplied `institution` that differs from `caller.institution`.
4. **Restrict `GET /api/storage/google/auth-url` (`server/routes/storageRoutes.js:19`):**
   - Load caller profile from Firestore `users/{req.userId}`.
   - Require `status === 'active'` and `role` in `['faculty', 'teacher', 'director']`; reject students, pending accounts, and missing profiles with `403`.
   - Also validate the same role/status check on `POST /api/storage/disconnect`? *(Allow disconnect if a user already has an integration record so no one is stuck with orphaned tokens; block new connections via `/auth-url`.)*
5. **Tighten `firestore.rules`:**
   - `users` `allow list` (`line 399`):
     - Director: require `'institution' in getDirectorData() && resource.data.institution == getDirectorData().institution`.
     - Faculty: require `'institution' in getFacultyData() && resource.data.institution == getFacultyData().institution` (keep `role == 'student' && status == 'active'`, and evaluate `isMatchingDepartment(resource.data.department, getFacultyData().department)` if compatible with Firestore query constraints — note: Firestore rules require queries to prove constraints, so **verify against Emulator** whether `==` query constraint is needed!).
   - `isValidUserSchema` (`line 96`): note for Phase 2 whether to add `roll`, `enrollmentNo`, `studentId` (non-breaking additive schema change — check existing rules tests!).
   - Document the 8 server-only collections (`oauth_states`, `assignments`, `submissions`, `upload_idempotency`, `submission_idempotency`, `subjects`, `teacher_subject_assignments`, `faculty_subject_folders`) with explicit `allow read, write: if false;` rules matching `faculty_storage_integrations` and `announcements`.
   - Note: Also standardize `isMatchingYear()` in `googleDriveService.js:1942,2382` while touching `academicMatchers.js` (prevents `'2nd'` vs `'2nd Year'` false denials!).

#### Regression Analysis
- **Affected Files & Functions:**
  - New: `server/utils/academicMatchers.js`
  - Modified: `server/services/googleDriveService.js`, `server/services/subjectService.js`, `server/services/studyMaterialService.js`, `server/services/announcementService.js`, `server/routes/storageRoutes.js`, `server/routes/subjectRoutes.js`, `src/services/attendanceService.js`, `firestore.rules`.
- **Database / Schema Compatibility Check (CRITICAL before deploying!):**
  - Run a **read-only check** on test/dev (and later prod via admin script) to confirm no active `users`, `subjects`, `study_materials`, `assignments`, `submissions`, or `teacher_subject_assignments` documents are missing `institution`. If any legacy documents lack `institution`, backfill `'UEMK'` (or confirmed tenant ID) *before* turning on fail-closed institution enforcement!
- **Frontend Compatibility Concerns:**
  - `DirectorViews.jsx:52–69` queries `users` where `role == 'student'` / `role == 'faculty'` **without** `where('institution', '==', ...)`! **IMPORTANT:** If `firestore.rules:399` enforces `resource.data.institution == getDirectorData().institution` on `allow list`, **existing `DirectorViews.jsx`, `DirectorSubjectsView.jsx:155`, and `DirectorTimetableView.jsx:113` queries WILL fail with `permission-denied` unless updated in the same PR to include `where('institution', '==', directorInst)`!** (Same check for `attendanceService.js:110`!)
  - Good catch! Updating those 4 client query sites in the **same PR** as the `firestore.rules` change prevents breaking the Director People, Subjects, Timetable, and Teacher Roster pages.
- **Positive Tests:**
  - Active faculty WITH allocation for `CSE AI / 2nd Year / Sec C` can still view students, submissions, and download submission PDFs for `Section C` and `CSE-C`.
  - Assignment owner teacher can still view their own assignment's submissions even if their allocation is later updated.
  - Director in `UEMK` can list `UEMK` students/faculty, publish/unpublish/delete `UEMK` materials, and revoke `UEMK` subject assignments.
  - Active faculty can call `GET /api/storage/google/auth-url`.
- **Negative / Security Regression Tests:**
  - Faculty with **0** active allocations (or revoked allocation) calling `GET /api/students`, `GET /api/assignments/:id/submissions`, or `GET /api/submissions/:id/file` → `403`.
  - `'Sec AB'` vs `'Sec B'`, `'Section 1A'` vs `'Section A'`, `'Sec A1'` vs `'Sec 1'` → all return `false` (`403`).
  - Director in `INST_A` calling `DELETE /api/subjects/assignments/:id`, `PATCH /api/study-materials/:id/publish`, or `DELETE /api/study-materials/:id` belonging to `INST_B` → `403`.
  - User or document missing `institution` → `403` (fail closed!).
  - Student or pending user calling `GET /api/storage/google/auth-url` → `403`.
  - Non-owner faculty calling `GET /api/study-materials/:id` from a different department → `403`.
  - Firestore Emulator: Director A listing `users` in `INST_B` → rejected; Faculty A listing `users` in `INST_B` → rejected.
- **Rollback Strategy:**
  - `firestore.rules`: keep previous version ready; deploy rules & matching frontend queries atomically (or deploy frontend `where('institution', ...)` queries **first**, then deploy stricter `firestore.rules`).
  - Express backend: single-commit revert if unexpected denial occurs; structured logs clearly emit error code (`FORBIDDEN_INSTITUTION`, `FORBIDDEN_SCOPE`, `ALLOCATION_REVOKED`).
- **Acceptance Criteria:** Zero bypasses in all negative tests above; all existing `tests/` + 8 Firestore rules tests pass with updated `where('institution', ...)` queries.

---

### P0.4 — Authentication, File Upload & Input Security Hardening

#### Scope
1. **Strengthen Token Revocation Handling (`server/middleware/authMiddleware.js`):**
   - Lines 56–68: **Never** fall back from `verifyIdToken(idToken, true)` to `verifyIdToken(idToken, false)` when `NODE_ENV === 'production'` or `process.env.VERCEL === '1'`; return `503 auth/service-unavailable` (fail closed!).
   - Keep `checkRevoked = false` fallback *only* when `NODE_ENV === 'development' && process.env.ALLOW_UNCHECKED_REVOCATION === 'true'` (explicit opt-in for offline local dev without service account, clearly logged as `[SECURITY WARNING]`).
   - Line 16 (`setCustomAuthService`): add the exact same fail-closed guard used in all other services (`if (process.env.NODE_ENV !== 'test' && process.env.TEST_MODE !== 'true') throw new Error('SECURITY VIOLATION: ...')`).
   - Line 122: stop interpolating raw internal `error.message` into `401` JSON responses in production (log internally, return generic message).
   - Lines 76–84 (anti-spoofing): extract `assertNoIdentitySpoofing(req, res, next)` helper that checks **both** `req.query` and `req.body` (`uid`, `userId`, `facultyUid`, `teacherUid`) and run it **after** `multer` on multipart upload routes (`storageRoutes.js`, `studyMaterialRoutes.js`).
   - *Careful note on `subjectRoutes.js`:* Do NOT block legitimate Director requests where `req.body.teacherUid` identifies the *target teacher* being assigned to a subject (`POST /api/subjects/assignments`)! That route already uses `assignedTeacherUid || targetTeacherUid || facultyId || teacherUid` — either keep `assertNoIdentitySpoofing` off that admin endpoint or standardize it to `assignedTeacherUid` / `targetTeacherUid` first (check frontend `subjectService.js:306` — it already sends `assignedTeacherUid`!).
2. **Strict PDF Content & MIME Validation Helper (`server/utils/fileValidation.js`):**
   - Reusable helper `validatePdfUpload(file, { maxSizeBytes })`:
     1. Non-empty (`file.size > 0`)
     2. Within `maxSizeBytes`
     3. Extension strictly `.pdf` (`path.extname(file.originalname || '').toLowerCase() === '.pdf'`)
     4. Declared MIME strictly in `['application/pdf', 'application/x-pdf']`
     5. First 5 bytes strictly equal `'%PDF-'` (`magicBuffer.toString('utf-8') === '%PDF-'`)
   - Apply `validatePdfUpload` to:
     - `handleUploadAssignment` (`storageRoutes.js:360-399`) — adds missing `.pdf` ext check!
     - `handleUploadSubmission` (`storageRoutes.js:538-587`) — deduplicates existing check.
     - `POST /api/study-materials/drive/upload` (`studyMaterialRoutes.js:211` & `studyMaterialService.js:1559`) — replaces `||` with strict validation + magic bytes!
     - `handleUploadStudyMaterial` (`studyMaterialRoutes.js:69-125`) — *Check:* Are non-PDF study materials (e.g., `.pptx`, `.docx`, `.zip`) intentionally supported? Look at `StudyMaterialView.jsx` / `studyMaterialService.js`! Before locking `/upload` strictly to PDF, check accepted formats; if non-PDFs are allowed, implement an explicit allowlist (`.pdf`, `.pptx`, `.docx`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.zip`) with matching magic bytes for each (and block `.html`, `.htm`, `.svg`, `.js`, `.exe`, `.sh`, `.bat`, `.php` unconditionally!).
   - Align client/server max upload limits (`10MB` vs `15MB` in `src/services/storageService.js:154,275` vs `server/routes/storageRoutes.js:307,484` — pick one consistent env-configurable value, e.g. `15MB` for assignments/submissions, `25MB` for study materials).
   - Also validate `originalFileName` sanitization (strip path separators, control chars, null bytes) and `Content-Disposition` filename sanitization (already uses `encodeURIComponent`; strip `"`/`\r`/`\n`).
3. **Prevent Unsafe Announcement Attachment URLs & XSS (`server/services/announcementService.js:625-660`):**
   - Implement `validateAttachmentUrl(rawUrl, declaredType)`:
     - Empty string allowed (metadata-only attachment).
     - Reject any string starting with `javascript:`, `vbscript:`, `file:`, `blob:`, `data:text/html`, `data:image/svg+xml`, `data:application/xhtml+xml` (case-insensitive, ignoring leading whitespace/control chars).
     - Allow `https://` URLs (and `http://localhost` / `http://127.0.0.1` only outside production).
     - **Transitional P0 compatibility for `AnnouncementPage.jsx:744-750`:** Temporarily allow `data:image/(png|jpeg|webp);base64,...` and `data:application/pdf;base64,...` **only** if decoded size ≤ **500 KB** (protects Firestore 1 MiB doc cap while preventing immediate UI breakage until Phase 4 moves announcement files to Google Drive per ADR-4). Reject larger base64 payloads with a clear `413 ATTACHMENT_TOO_LARGE` message explaining the limit.
   - Validate `category` against explicit allowlist (`general`, `academic`, `routine`, `exam`, `event`, `administrative`, `notice`).
   - Add `sanitizeHeaderFilename` check for downloads.
4. **Declare `google-auth-library` in `package.json`:**
   - Move from phantom transitive import to explicit direct dependency matching lockfile version.

#### Regression Analysis
- **Affected Files & Functions:**
  - New: `server/utils/fileValidation.js`
  - Modified: `server/middleware/authMiddleware.js`, `server/routes/storageRoutes.js`, `server/routes/studyMaterialRoutes.js`, `server/services/studyMaterialService.js`, `server/services/announcementService.js`, `src/services/storageService.js`, `package.json`.
- **Database / Schema Changes:** None.
- **Frontend Compatibility Concerns:**
  - Existing small PNG/JPEG/PDF announcement attachments (≤500 KB) continue working during P0. Larger ones (>500 KB) already failed silently at Express's 100 KB `express.json()` limit or Firestore's 1 MiB cap — now they return a clean `413` error message.
  - Check `tests/backend_security.test.mjs`, `tests/teacher_assignment_upload.test.mjs`, `tests/study_materials_backend.test.mjs`, `tests/faculty_drive_library.test.mjs` — ensure mock file buffers in tests start with `%PDF-` (or update fixtures if any use fake non-PDF bytes for "valid" PDF tests!).
  - Check `subjectService.assignTeacherToSubject` / `subjectRoutes.js:179`: ensure admin target UID fields remain supported (already `assignedTeacherUid` in frontend).
- **Positive Tests:**
  - Valid `%PDF-1.4...` with `.pdf` extension and `application/pdf` passes assignment, submission, study material, and Drive draft uploads.
  - Valid `https://example.edu/notice.pdf` attachment passes announcement creation.
  - Valid small `data:image/png;base64,...` (<500 KB) passes transitional announcement creation.
  - Authenticated Director assigning `assignedTeacherUid` to a subject succeeds.
- **Negative / Security Regression Tests:**
  - `NODE_ENV=production` + credential error in `verifyIdToken(token, true)` → `503` (never falls back to `false`).
  - Calling `setCustomAuthService()` with `NODE_ENV=production` → throws `SECURITY VIOLATION`.
  - Multipart upload containing spoofed `body.teacherUid !== req.userId` → `403`.
  - Uploading `evil.html` with `Content-Type: application/pdf` to `/api/study-materials/drive/upload` → `400`.
  - Uploading `<html>script</html>` renamed to `fake.pdf` → `400 INVALID_PDF_SIGNATURE`.
  - Uploading `evil.svg` / `shell.sh` / `malware.exe` to `/api/study-materials/upload` → `400`.
  - Announcement attachment with `javascript:alert(1)` or `data:text/html;base64,...` or `data:image/svg+xml;base64,...` → `400 INVALID_ATTACHMENT_URL`.
  - Announcement attachment with 2 MB `dataUrl` → `413`.
- **Rollback Strategy:** Each sub-item (auth middleware, file validation, attachment validation) lives in its own isolated commit/helper so any single piece can be rolled back independently without losing the others.
- **Acceptance Criteria:** Zero fail-open revocation checks in prod; zero unvalidated file uploads across all 4 upload endpoints; zero XSS URI schemes accepted in announcements; `google-auth-library` declared in `package.json`; all tests green.

---

## Part 4: Proposed Approval Batching

To keep review, testing, and rollback safe:

| Batch | Included Items | Risk | Requires Deps? |
|---|---|---|---|
| **Batch 0 (First!)** | Phase 0 Environment Recovery (`npm ci`, `.env.local` test config, Emulator baseline run, Git confirmation) | Very Low | Runs existing lockfile only |
| **Batch 1 (Security Core)** | **P0.3** (Auth & multi-tenant fixes + matching Director `where('institution', ...)` queries) + **P0.1** (CORS `PATCH` + `helmet` + rate limiter + JSON error handler + prod boot guard) | Low–Med | `helmet`, `express-rate-limit` |
| **Batch 2 (Uploads & AI)** | **P0.4** (Revocation fail-closed + `fileValidation.js` + attachment URL validation + `google-auth-library` in `package.json`) + **P0.2** (Lock down `POST /api/similarity` + `gemini-3.1-pro-preview` + no fake fallback) | Low | Declares `google-auth-library` |
