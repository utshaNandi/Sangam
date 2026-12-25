# Project Sangam — Backend Progress Tracker

**Last Updated:** 2026-12-24 (Post-Batch 0 Baseline Verification)  
**Current Phase:** Phase 0 Complete — **Awaiting approval for Batch 1 (P0.1 + P0.3)**  
**Project Root:** `C:\Users\user\Downloads\Sangam-main\Sangam-main`

---

## 1. Approved Architectural Decisions

| ADR | Topic | Approved Decision & Conditions | Status |
|---|---|---|---|
| **ADR-1** | HOD Role & Hierarchy | Retain 3 active roles: `director`, `faculty`, `student`. Do **not** introduce HOD privileges at this stage. | Approved |
| **ADR-2** | Attendance & Timetables | Retain direct Firestore access while strengthening `firestore.rules` and authorization. | Approved |
| **ADR-3** | Tenant Architecture | Strict fail-closed `institution` isolation. Never trust client-supplied `institution`. `DEFAULT_INSTITUTION` must **never** be used as an authorization fallback or grant access to docs missing `institution`. | Approved |
| **ADR-4** | Announcement Attachments | Transitional safe URL/MIME/size validation in P0; future Google Drive migration (verify quotas, permissions, ops limits). | Approved |
| **ADR-5** | Similarity Checking & AI | Remove **all** fabricated scores (backend 85% fallback **and** frontend seeded random scores) in P0.2; env-configurable Gemini model (`GEMINI_MODEL`, no hardcoded preview model); verify model availability via official docs & runtime when creds exist; future cached Drive-backed reports. | Approved |

---

## 2. Task & Implementation Tracker

| Task ID | Description | Priority | Phase | Impl. Status | Verif. Status | Modified Files | Test Results | Remaining Work / Blockers |
|---|---|---|---|---|---|---|---|---|
| **B0.1** | Inspect Git metadata & remote URLs | P0 | 0 | Done (no `.git` found) | Verified | None | 0 remotes found; 4 parent paths checked | **Blocker:** Awaiting remote URL or approval for `git init` |
| **B0.2** | Run `npm ci` & `npm audit --omit=dev` | P0 | 0 | Done | Verified | None (`node_modules/` installed) | `npm ci` exit 0; **17 prod / 23 total vulns** | Patch `multer` & transitive vulns in approved batch |
| **B0.3** | Local `.env.local` & `.env.example` setup | P0 | 0 | Done | Verified | `.env.example`; `.env.local` (ignored) | Emulator-only values; `.gitignore` confirmed | None |
| **B0.4** | Baseline tests, emulator, lint, build, secret scan | P0 | 0 | Done | Verified | None (`firestore-debug.log` ignored) | **30/32 test files PASS** (188/188 rules assertions); build PASS; lint FAIL (317); syntax 13/13; secret self-test 6/6 | `audit:secrets` blocked on `.git`; 2 pre-existing test failures documented |
| **P0.1** | CORS `PATCH`, `helmet`, `express-rate-limit` (w/ `trust proxy`), body limit, JSON error handler, prod boot guard | P0 | 1 | Not started | Not verified | — | — | Awaiting Batch 1 approval (`helmet`, `express-rate-limit` approved) |
| **P0.3** | Strict `isMatchingSection`, remove `userAllocations===0` fallback, fail-closed `institution` across services/routes/`firestore.rules`, matching Director queries, `/auth-url` role check, material dept check | P0 | 1 | Not started | Not verified | — | — | Confirm handling of legacy profiles missing `institution` (`timetable_backend.test.mjs` Case 34) |
| **P0.4** | Fail-closed token revocation, guard `setCustomAuthService`, strict PDF/content validation, XSS-safe attachment validation, declare `google-auth-library` | P0 | 2 | Not started | Not verified | — | — | Scheduled for Batch 2 (`google-auth-library` approved) |
| **P0.2** | Secure `POST /api/similarity`, remove hardcoded 85% fallback **and** frontend seeded random scores in `SimilarityCheckView.jsx`, env `GEMINI_MODEL`, honest unavailable/error UI | P0 | 2 | Not started | Not verified | — | — | Scheduled for Batch 2 |
| **P1.1** | Add `firestore.indexes.json` & eliminate full-collection scans | P1 | 3 | Not started | Not verified | — | — | Depends on Batch 1 |
| **P1.2** | Fix `attendanceService.js` rollback/alias/tx bugs + `isValidUserSchema` roll fields | P1 | 2/3 | Not started | Not verified | — | — | Depends on Batch 1 |
| **P1.5** | Fix N+1 Drive API checks & add Vercel Cron cleanup | P1 | 3 | Not started | Not verified | — | — | Depends on Batch 1 |
| **T-FIX** | Fix 2 baseline failing tests (`student_assignment_submission` hardcoded date `2026-11-20`, `announcement_migration_parity` external folder ref) | P2 | 5 | Not started | Not verified | — | — | Do not mask until baseline reviewed |
| **D-SEC** | Address high/critical `npm audit` findings (`multer`, `body-parser`, `cross-spawn`, `websocket-driver`, `ws`, `@grpc/grpc-js`) | P1 | 2/5 | Not started | Not verified | — | — | Evaluate safe patch upgrades without `--force` |
| **P1.3–P1.4** | Admin APIs, Drive announcement attachments, CRUD/grading, mock cleanup, cached similarity | P1 | 4 | Not started | Not verified | — | — | Phase 4 |
| **P2.1–P2.4** | Service refactor, CI workflow, `eslint.config.js` Node globals, fix `TeacherViews.jsx:2733` hook bug, structured logging, timetable conflict check | P2 | 4/5 | Not started | Not verified | — | — | Phase 4–5 |
| **P3.1–P3.3** | Scratch file cleanup (`fix.js`, `out*.txt`, etc.), README/OpenAPI, key rotation CLI, prod launch | P3 | 6 | Not started | Not verified | — | — | Phase 6 |

---

## 3. Baseline Test Summary (Evidence-Backed)

- **Non-emulator tests (`tests/`):** **22 PASS / 2 FAIL** (out of 24)
  - `tests/announcement_migration_parity.test.mjs`: `12 passed, 2 failed` (missing external ref dir `../Sangam-ui-made-pretty (2)/Sangam-ui-made-pretty`)
  - `tests/student_assignment_submission.test.mjs`: `24 passed, 11 failed` (hardcoded `dueDate: '2026-11-20'` past `2026-12-24`)
- **Firestore Emulator rules tests:** **8 / 8 files PASS (`188 / 188` assertions)**
  - `test_security_rules.mjs` (6/6), `attendance_rules` (48/48), `director_timetable_management` (12/12), `faculty_allocation_system` (32/32), `student_approval_rules` (20/20), `timetable_backend` (35/35 — **note Case 34!**), `timetable_e2e_verification` (23/23), `timetable_live_integration` (12/12)
- **Syntax (`node --check`):** **13 / 13** Express backend JS files OK
- **Production build (`npm run build`):** **PASS** (3.99s; 1 chunk-size warning: `2,494.92 kB` JS bundle)
- **ESLint (`npm run lint`):** **FAIL** — 317 problems (303 errors, 14 warnings; 116 `no-undef` due to missing `globals.node` + 1 real `rules-of-hooks` bug at `src/pages/Teacher/TeacherViews.jsx:2733`)
- **Secret scanner:** self-test **6/6 PASS**; full repo scan **blocked** (no `.git`)
- **Dependencies:** `npm audit --omit=dev` → **17 prod vulns** (`2 critical`, `8 high`, `7 moderate`); `google-auth-library` has 3 versions installed (`10.5.0`, `10.9.1`, `11.3.1`) and is undeclared in `package.json`.

---

## 4. Updated Completion & Production Readiness Metrics

Using the original audit methodology from [BACKEND_AUDIT_REPORT.md](BACKEND_AUDIT_REPORT.md):

| Dimension | Weight | Audit Est. | Post-Batch 0 Est. | Delta & Evidence |
|---|---:|---:|---:|---|
| Feature Completeness | 50% | 69.9% | **69.9%** | No application code modified in Batch 0 |
| Security & Auth Hardening | 25% | 40.0% | **38.0%** | **-2.0%** — confirmed **17 prod npm audit vulns** (incl. `multer` high, `cross-spawn` & `websocket-driver` critical) & confirmed Case 34 institution-less Director rules allowance |
| Testing & Verification | 15% | 35.0% | **55.0%** | **+20.0%** — `npm ci` + Firestore Emulator working; **30/32 test files actually executed and verified** (188/188 rules assertions); `npm run build` verified; exact 2 failures & lint baseline captured |
| Ops, Scalability & Observability | 10% | 25.0% | **25.0%** | No ops changes yet (indexes/logging/cron pending Phase 3–5) |
| **Overall Weighted Production Readiness** | **100%** | **52.7%** | **55.2%** | **+2.5%** (verified baseline established; zero security fixes implemented yet) |

*Feature Implementation Completeness remains **69.9% (~70%)** until P0/Phase 4 code changes begin.*

---

## 5. Active Blockers & Open Approvals

1. **Git Setup:** Original repository remote not found in current or parent directories. Approve either providing the original remote URL **or** running `git init` in `Sangam-main/Sangam-main`.
2. **Legacy Profiles Missing `institution` (`timetable_backend.test.mjs` Case 34):** Confirm whether live Firestore has profiles/docs lacking `institution` and confirm updating Case 34 when fail-closed ADR-3 rules are applied in Batch 1.
3. **Batch 1 Implementation Approval:** Explicit go-ahead to begin **P0.1 + P0.3** code edits (and install `helmet` + `express-rate-limit`).
4. **Optional `multer` Patch:** Confirm whether to patch `multer` separately or alongside Batch 2.
