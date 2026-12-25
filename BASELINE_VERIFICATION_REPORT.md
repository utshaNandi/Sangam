# Project Sangam — Batch 0 Baseline Verification Report

**Date:** 2026-12-24  
**Project Root:** `C:\Users\user\Downloads\Sangam-main\Sangam-main`  
**Phase:** Batch 0 — Development Environment Recovery & Pre-Implementation Baseline  
**Constraint:** Zero application source code modified. All tests run locally against mocks or the Firestore Emulator (`sangam-30ac8-test`) — zero production credentials or production databases used.

---

## 1. Environment Recovery Results

| Component | Status | Details |
|---|---|---|
| **Node.js / npm** | OK | Node `v24.21.0`, npm `11.19.0` |
| **Java Runtime (for Emulator)** | OK | Temurin OpenJDK `25.0.4+7-LTS` |
| **Firebase CLI** | OK | `firebase-tools@16.0.1` via `npx -y firebase-tools@latest` |
| **Firestore Emulator** | OK | Downloaded & launched `cloud-firestore-emulator-v1.23.0.jar` on `127.0.0.1:8080` |
| **Dependencies (`npm ci`)** | OK | Exit `0`; added 493 packages in 37s using existing `package-lock.json` |
| **Deprecated Warnings** | Warning | `node-domexception@1.0.0`, `glob@10.5.0` (transitive) |
| **Install Scripts Warning** | Info | 3 packages have install scripts not yet covered by `allowScripts`: `@firebase/util@1.15.3`, `@google/genai@2.24.0`, `protobufjs@7.6.6` |
| **`.env.local` (Emulator-Only)** | Created | Uses `sangam-30ac8-test`, `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080`, freshly generated local-only `TOKEN_ENCRYPTION_KEY`, blank OAuth/Gemini keys. Covered by `.gitignore` lines 13–17 (`*.local`, `.env.local`). |
| **`.env.example`** | Updated | Added placeholders for `FALLBACK_ENCRYPTION_KEYS`, `FIRESTORE_EMULATOR_HOST`, `MAX_ASSIGNMENT_FILE_SIZE`, `MAX_SUBMISSION_FILE_SIZE`, `MAX_STUDY_MATERIAL_FILE_SIZE`, `MAX_SIMILARITY_FILE_SIZE`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `TEST_MODE`, `CRON_SECRET`. |
| **`prepare` Hook** | Warning | Printed `fatal: not in a git directory` during `npm ci` because no `.git` directory exists. |

---

## 2. Git Repository Status

Checked `.git` existence in all parent directories:
- `C:\Users\user\Downloads\Sangam-main\Sangam-main\.git` → **False**
- `C:\Users\user\Downloads\Sangam-main\.git` → **False**
- `C:\Users\user\Downloads\.git` → **False**
- `C:\Users\user\.git` → **False**

Searched project docs/configs/code for original repository URLs (`github.com`, `gitlab.com`, `bitbucket.org`, `git@`):
- **No original Git remote URL could be identified** from the project files (only production hosting domain `https://esangam.vercel.app` is referenced in `PrivacyPolicy.jsx`, `TermsOfService.jsx`, `storageRoutes.js:59`, and `googleDriveService.js:264`).
- Per instructions, **`git init` was NOT executed**. Please confirm whether you have the original remote URL to reconnect (to preserve history) or approve initializing a fresh local Git repo in `Sangam-main/Sangam-main` for safe branch/rollback tracking.

---

## 3. Complete Baseline Test Results

### 3.1 Summary

| Suite | Files | Passed | Failed | Skipped / Blocked |
|---|---:|---:|---:|---:|
| **Non-Emulator Tests (`tests/`)** | 24 | **22** | **2** | 0 |
| **Firestore Emulator Rules Tests (`tests/`)** | 7 | **7** | **0** | 0 |
| **Root Security Rules Test (`test_security_rules.mjs`)** | 1 | **1** | **0** | 0 |
| **Total Test Files** | **32** | **30** | **2** | **0** |
| **Backend JS Syntax (`node --check`)** | 13 | **13** | **0** | 0 |
| **Secret Scanner Self-Test (`audit:secrets:test`)** | 1 (6 vectors) | **1 (6/6)** | **0** | 0 |
| **Full Repo Secret Scan (`audit:secrets`)** | 1 | 0 | 0 | **1 (Blocked — no `.git`)** |
| **Production Build (`npm run build`)** | 1 | **1** | **0** | 0 |
| **ESLint (`npm run lint`)** | 1 | 0 | **1 (317 problems)** | 0 |

### 3.2 Non-Emulator Tests (24 files, `NODE_ENV=test TEST_MODE=true`)

| Test File | Result | Notes |
|---|---|---|
| `tests/announcements_backend.test.mjs` | **PASS** | — |
| `tests/announcement_migration_parity.test.mjs` | **FAIL** (`12 passed, 2 failed`) | External sibling reference folder `../Sangam-ui-made-pretty (2)/Sangam-ui-made-pretty` does not exist on disk |
| `tests/attendance_daily_logic.test.mjs` | **PASS** | — |
| `tests/backend_security.test.mjs` | **PASS** | — |
| `tests/dashboard_announcements_filter.test.mjs` | **PASS** | — |
| `tests/director_people_filtering.test.mjs` | **PASS** | — |
| `tests/drive_single_source_of_truth.test.mjs` | **PASS** | — |
| `tests/faculty_drive_library.test.mjs` | **PASS** | — |
| `tests/faculty_drive_ui.test.mjs` | **PASS** | — |
| `tests/faculty_submissions_persistence.test.mjs` | **PASS** | — |
| `tests/google_oauth.test.mjs` | **PASS** | — |
| `tests/hierarchy_announcements_functional.test.mjs` | **PASS** | — |
| `tests/student_assignment_pdf_access.test.mjs` | **PASS** | — |
| `tests/student_assignment_submission.test.mjs` | **FAIL** (`24 passed, 11 failed`) | Hardcoded fixture `dueDate: '2026-11-20'` is now past current system date (`2026-12-24`) → rejected early with `PAST_DUE` |
| `tests/study_material_drive_publication.test.mjs` | **PASS** | — |
| `tests/study_material_history_archive.test.mjs` | **PASS** | — |
| `tests/study_materials_backend.test.mjs` | **PASS** | — |
| `tests/subject_editing_and_hierarchy.test.mjs` | **PASS** | — |
| `tests/subject_folder_provisioning.test.mjs` | **PASS** | — |
| `tests/submission_route_e2e.test.mjs` | **PASS** | — |
| `tests/teacher_assignment_form_integration.test.mjs` | **PASS** | — |
| `tests/teacher_assignment_upload.test.mjs` | **PASS** | — |
| `tests/teacher_attendance_roster.test.mjs` | **PASS** | — |
| `tests/teacher_settings_storage.test.mjs` | **PASS** | — |

### 3.3 Firestore Emulator Rules Tests (`cloud-firestore-emulator-v1.23.0.jar`, `sangam-30ac8-test`)

| Test File | Result | Assertions Passed |
|---|---|---:|
| `test_security_rules.mjs` | **PASS** | 6 / 6 |
| `tests/attendance_rules.test.mjs` | **PASS** | 48 / 48 |
| `tests/director_timetable_management.test.mjs` | **PASS** | 12 / 12 |
| `tests/faculty_allocation_system.test.mjs` | **PASS** | 32 / 32 |
| `tests/student_approval_rules.test.mjs` | **PASS** | 20 / 20 |
| `tests/timetable_backend.test.mjs` | **PASS** | 35 / 35 ⚠️ *See Case 34 below!* |
| `tests/timetable_e2e_verification.test.mjs` | **PASS** | 23 / 23 |
| `tests/timetable_live_integration.test.mjs` | **PASS** | 12 / 12 |
| **Total Rules Assertions** | **8 / 8 files PASS** | **188 / 188** |

> **CRITICAL BASELINE DISCOVERY:** `tests/timetable_backend.test.mjs` **Case 34** explicitly tests and passes:  
> `"Regression: Live Director profile without institution field saves Period 1 successfully"`  
> This proves the repository historically accommodated Director profiles in production **without an `institution` field**! Under approved **ADR-3** (strict fail-closed `institution` isolation), enforcing required `institution` in `firestore.rules` **will lock out any live Director profile missing `institution`**. A read-only audit of live Firestore records for missing `institution` fields **must** occur before deploying stricter rules to production!

---

## 4. Existing Failures, Lint, Build & Vulnerabilities

### 4.1 Test Failure Root Causes
1. **`tests/announcement_migration_parity.test.mjs` (Tests 1.1, 1.2):** Asserts existence of external folder `../Sangam-ui-made-pretty (2)/Sangam-ui-made-pretty` (`line 9`). Missing external reference directory — not an application bug.
2. **`tests/student_assignment_submission.test.mjs` (Tests 1.1, 1.4, 1.5, 3.1, 3.2, 3.3, 4.1, 4.2, 4.3, 4.4, 5.7):** Hardcoded `dueDate: '2026-11-20'` fails server-side due-date check on `2026-12-24` before testing authorization/idempotency/Drive error paths. Needs relative future dates in test fixtures (scheduled separately; untouched in Batch 0).

### 4.2 Dependency Vulnerabilities & Conflicts
- **`npm audit` (all deps, reported by `npm ci`):** **23 vulnerabilities** (`10 moderate`, `10 high`, `3 critical`).
- **`npm audit --omit=dev` (production deps only):** **17 vulnerabilities** (`7 moderate`, `8 high`, `2 critical`) — exit code `1`:

| Package | Severity | Range / Notes |
|---|---|---|
| `cross-spawn` | **Critical** | Windows command/argument injection (`7.0.0 - 7.1.0`) |
| `websocket-driver` | **Critical** | DoS / message corruption / memory exhaustion (`<=0.8.2`) |
| `multer` | **High** | **Direct backend dep!** DoS via pending async `fileFilter` after request teardown (`2.0.0 - 2.4.0`) |
| `body-parser` | **High** | DoS via trailing bytes after compressed body (`2.0.0 - 2.3.0`) |
| `@grpc/grpc-js` | **High** | Auth context / error leak (`<=1.13.5`, via `firebase` / `@firebase/firestore`) |
| `ws` | **High** | Memory exhaustion DoS (`8.0.0 - 8.22.2`) |
| `re2js` | **High** | Quadratic-time DoS (`2.2.0 - 2.8.6`) |
| `fast-xml-parser` | Moderate | ReDoS / quadratic CPU (`<=5.12.0`) |
| `glob` / `minimatch` | Moderate | AbortSignal bypass / glob amplification (via `rimraf` → `google-gax`) |
| `qs` | Moderate | Uncaught `TypeError` DoS (`6.7.0 - 6.16.0`) |
| `semver` | Moderate | ReDoS (`7.0.0 - 7.8.5`, via `jsonwebtoken`) |

- **`google-auth-library` version fragmentation (`npm ls google-auth-library`):**
  - `@google/genai@2.24.0` → `google-auth-library@10.9.1`
  - `firebase-admin@14.5.0` → `google-auth-library@11.3.1` (also `google-gax@6.12.1`, `@google-cloud/storage@8.4.0`)
  - `@google-cloud/firestore-api@0.2.0` → `google-gax@5.0.8` → `google-auth-library@10.5.0`
  - Currently undeclared in `package.json`; when adding in Batch 2, pin to `^11.3.1` (compatible with hoisted `firebase-admin@14.5.0`).

### 4.3 ESLint Baseline (`npm run lint` — exit `1`)
- **317 total problems (303 errors, 14 warnings)**:
  - `no-undef`: **116** (mostly `process` in `server.js` & `server/**` because `eslint.config.js` lacks `globals.node`!)
  - `no-unused-vars`: **94**
  - `react-refresh/only-export-components`: **31**
  - `preserve-caught-error`: **23** (in `src/services/studyMaterialService.js` & `src/services/subjectService.js`)
  - `react-hooks/exhaustive-deps`: **14** (warnings)
  - `no-useless-assignment`: **3**
  - `react-hooks/rules-of-hooks`: **1** — **Genuine React bug** at `src/pages/Teacher/TeacherViews.jsx:2733` (`useSectionStudents` called conditionally!)
  - Parse error: **1** — scratch file `fix.js:12` (unmatched `)` in regex)
- Top offending backend files: `googleDriveService.js` (41), `server.js` (24), `firebaseAdmin.js` (18), `storageRoutes.js` (14), `encryptionService.js` (12), `studyMaterialService.js` (7), `subjectService.js` (6), `studyMaterialRoutes.js` (3), `announcementService.js` (2).

### 4.4 Production Build Baseline (`npm run build` — exit `0`)
- Vite `8.3.0` built **89 modules in 3.99s** cleanly.
- Output warning: `dist/assets/index-BtT0tDRf.js` is **`2,494.92 kB`** (`622.03 kB` gzip) — exceeds 500 kB chunk warning (non-blocking).

---

## 5. Exact Files Created / Modified During Batch 0

- **Modified:** `.env.example` (added documented placeholder env vars; zero secrets).
- **Created (untracked/ignored):** `.env.local` (emulator-only local config; ignored by `.gitignore`), `firestore-debug.log` (emulator log; ignored by `*.log` in `.gitignore`), `node_modules/` (installed cleanly via `npm ci`; ignored by `.gitignore`), `dist/` (from `npm run build`; ignored by `.gitignore`).
- **Created (planning/tracking docs):** `BASELINE_VERIFICATION_REPORT.md`, `BACKEND_PROGRESS_TRACKER.md`.
- **Application source code modified:** **NONE (0 files)**.

---

## 6. Unresolved Blockers & Readiness for Batch 1

### Blockers / Decisions Needed Before Batch 1
1. **Git initialization / reconnection:** Confirm original repo URL (if any) or approve `git init` in `Sangam-main/Sangam-main` so Batch 1 edits have proper diff/rollback tracking and `npm run audit:secrets` works.
2. **Legacy Director profiles without `institution` (`timetable_backend.test.mjs` Case 34):** Confirm whether live Firestore currently has any user/timetable/subject/material documents missing `institution`. Per ADR-3, Batch 1 will enforce fail-closed `institution` checks (and **will NOT** silently backfill or use `DEFAULT_INSTITUTION` as an auth fallback). Please confirm how you want `timetable_backend.test.mjs` Case 34 handled once fail-closed rules land (e.g., update Case 34 to expect denial and add a positive test with `institution` present).
3. **`multer` high-severity advisory:** `multer@2.4.0` is flagged high-severity (`GHSA-q7qp-rjg7-q26m`). Decide whether to keep `npm audit` upgrades strictly in a separate dependency-patch batch or include a safe patch-bump of `multer` alongside Batch 1/2.
4. **Ready for Batch 1?** **YES — technically ready** once Git status and the Case 34 / ADR-3 confirmation above are given. All 8 Firestore rules tests and 22/24 non-emulator tests give us a reliable, fast regression safety net!

### Revisions Recommended to Batch 1 Plan
- **Add `firestore.rules` + `timetable_backend.test.mjs` Case 34 check:** Verify *all* `timetables`, `teacher_allocations`, `attendance_*`, and `users` rules enforce `'institution' in ...` consistently (no `!('institution' in ...)` escape hatch), and explicitly document migration impact for any legacy prod profiles lacking `institution`.
- **Do NOT use `DEFAULT_INSTITUTION` in auth/authorization code** (strictly honoring your ADR-3 condition).
- **Rate limiting on serverless Vercel:** Clearly mark in-memory `express-rate-limit` as per-instance burst protection + configure `app.set('trust proxy', 1)` safely so `X-Forwarded-For` IP keys resolve correctly behind Vercel's reverse proxy without allowing arbitrary spoofing.
- **Note `fix.js` and `TeacherViews.jsx:2733`:** Leave out of Batch 1 (strictly minimal security scope), track in Phase 5 / Phase 6 cleanup.
