# Project Sangam — Backend Progress Tracker

**Last Updated:** 2026-12-24 (Post-Batch 1 Implementation & Verification)  
**Current Phase:** Phase 1 Complete (`8065138`) — **Awaiting approval for Batch 1.5 (Dependency Remediation) and Batch 2 (P0.2 + P0.4)**  
**Project Root:** `C:\Users\user\Downloads\Sangam-main\Sangam-main`  
**Local Git Commits:** `48b577e` (baseline) → `c98fda7` (test maintenance) → `8065138` (Batch 1 security core)

---

## 1. Approved Architectural Decisions

| ADR | Topic | Approved Decision & Conditions | Status |
|---|---|---|---|
| **ADR-1** | HOD Role & Hierarchy | Retain 3 active roles: `director`, `faculty`, `student`. Do **not** introduce HOD privileges at this stage. | Approved |
| **ADR-2** | Attendance & Timetables | Retain direct Firestore access while strengthening `firestore.rules` and authorization. | Approved (rules hardened in `8065138`) |
| **ADR-3** | Tenant Architecture | Strict fail-closed `institution` isolation. Never trust client-supplied `institution`. Never use `DEFAULT_INSTITUTION` as an authorization fallback. | Approved (**implemented & emulator-verified in `8065138`**; prod data gate pending) |
| **ADR-4** | Announcement Attachments | Transitional safe URL/MIME/size validation in P0.4; future Google Drive migration. | Approved (pending Batch 2) |
| **ADR-5** | Similarity Checking & AI | Remove **all** fabricated scores (backend 85% fallback **and** frontend seeded random scores) in P0.2; env-configurable `GEMINI_MODEL`; honest unavailable/error states; future cached Drive-backed reports. | Approved (pending Batch 2) |

---

## 2. Task & Implementation Tracker

| Task ID | Description | Priority | Phase | Impl. Status | Verif. Status | Commit / Files | Test Results | Remaining Work / Blockers |
|---|---|---|---|---|---|---|---|---|
| **B0.1** | Local Git init & clean baseline commit | P0 | 0 | Done | Verified | `48b577e` | `diff_audit.cjs --all` = 0 secrets | None (no remote configured) |
| **B0.2** | `npm ci` & `npm audit --omit=dev` | P0 | 0 | Done | Verified | `node_modules/` | 17 prod / 23 total vulns | Remediate in Batch 1.5 |
| **B0.3** | Local `.env.local` & `.env.example` | P0 | 0 | Done | Verified | `.env.example`, `.env.local` | Emulator-only, ignored | None |
| **B0.4** | Baseline verification | P0 | 0 | Done | Verified | `BASELINE_VERIFICATION_REPORT.md` | 30/32 baseline recorded | Superseded by Batch 1 results |
| **T-FIX** | Time-independent submission test dates & skip missing external parity ref | P1 | 0 | Done | Verified | `c98fda7` | Submission **35/35**, parity **14 pass / 0 fail / 1 skip** | None |
| **P0.1** | CORS `PATCH`, `helmet`, `express-rate-limit` (Vercel-safe `trust proxy`), `1mb` JSON limit, global JSON error handler, prod boot guard, graceful shutdown | P0 | 1 | **Done** | **Verified** | `8065138` (`server.js`, `firebaseAdmin.js`, `package*.json`) | `batch1_security_regression` **10/10 PASS**; build PASS | In-memory limiter is per-instance on Vercel |
| **P0.3** | `academicMatchers.js` (strict section matching, fail-closed `institution`), remove `userAllocations===0` bypass, Director query updates, `/auth-url` role check, study-material dept check, `firestore.rules` hardening & Case 34 updated | P0 | 1 | **Done** | **Verified** | `8065138` (19 files) | **25/25** non-emu + **8/8** emulator (**190/190** rules assertions) | Run read-only `scripts/audit_institution_data.mjs` on prod before prod deploy! |
| **B1-DOCS** | Production compatibility plan & script + Dependency remediation plan + Batch 1 report | P0 | 1 | Done | Verified | `PRODUCTION_DATA_COMPATIBILITY_PLAN.md`, `DEPENDENCY_SECURITY_REMEDIATION_PLAN.md`, `BATCH_1_IMPLEMENTATION_REPORT.md`, `scripts/audit_institution_data.mjs` | Ready for review | Do NOT run audit script against prod without approval |
| **B1.5** | Dependency security remediation (17 prod vulns: `multer`, `body-parser`, `qs`, `cross-spawn`, `websocket-driver`, `ws`, `re2js`, `@grpc/grpc-js`, etc.) + declare `google-auth-library` | P1 | 1.5 | Not started | Not verified | — | Plan written | **Awaiting Batch 1.5 approval** |
| **P0.2** | Secure `POST /api/similarity` (auth, role, limits, PDF validation, `finally` cleanup, env `GEMINI_MODEL`, zero fake fallback) + remove seeded random scores in `SimilarityCheckView.jsx` | P0 | 2 | Not started | Not verified | — | — | **Next after Batch 1.5 (Batch 2)** |
| **P0.4** | Fail-closed token revocation, guard `setCustomAuthService`, strict PDF/content validation, XSS-safe announcement attachments | P0 | 2 | Not started | Not verified | — | — | **Batch 2** |
| **P1.1** | `firestore.indexes.json` & eliminate full-collection scans | P1 | 3 | Not started | Not verified | — | — | Phase 3 |
| **P1.2** | Fix `attendanceService.js` rollback/alias/tx bugs + `isValidUserSchema` roll fields | P1 | 2/3 | Not started | Not verified | — | — | Phase 2/3 |
| **P1.5** | Fix N+1 Drive API checks & add Vercel Cron cleanup | P1 | 3 | Not started | Not verified | — | — | Phase 3 |
| **P1.3–P1.4** | Admin APIs, Drive announcement attachments, CRUD/grading, mock cleanup, cached similarity | P1 | 4 | Not started | Not verified | — | — | Phase 4 |
| **P2.1–P2.4** | Service refactor, CI workflow, `eslint.config.js` `globals.node`, fix `TeacherViews.jsx:2733` hook bug, structured logging, timetable conflict check | P2 | 4/5 | Not started | Not verified | — | — | Phase 4–5 |
| **P3.1–P3.3** | Scratch file cleanup (`fix.js`, `out*.txt`, etc.), `diff_audit.cjs` `ENOBUFS` fix, README/OpenAPI, prod launch | P3 | 6 | Not started | Not verified | — | — | Phase 6 |

---

## 3. Latest Verification Summary (Post-Batch 1)

- **Non-emulator tests (`tests/`):** **25 / 25 PASS** (including `batch1_security_regression.test.mjs` **10/10**, `student_assignment_submission.test.mjs` **35/35**, `faculty_submissions_persistence.test.mjs` **17/17**, `announcement_migration_parity.test.mjs` **14 pass / 0 fail / 1 skipped-blocked**)
- **Firestore Emulator rules tests:** **8 / 8 PASS (`190 / 190` assertions)** (Case 34 inverted to fail-closed denial; Cases 34b & 34c added)
- **Backend syntax (`node --check`):** **14 / 14 OK**
- **Production build (`npm run build`):** **PASS** (10.9s; existing 500 kB chunk warning)
- **ESLint (`npm run lint`):** **FAIL** — 338 problems (324 errors, 14 warnings; +21 `no-undef` for `process` in backend files due to missing `globals.node`; **0** new frontend errors in modified `src/` files)
- **Secret scanner:** self-test **6/6 PASS**; `--all` **PASS (0 secrets)**; pre-commit hook **active & passing**
- **Production dependency audit:** `npm audit --omit=dev` → **17 vulns** (`2 critical`, `8 high`, `7 moderate`, **0 new introduced**)

---

## 4. Updated Completion & Production Readiness Metrics

| Dimension | Weight | Initial Audit | Post-Batch 0 | Post-Batch 1 | Delta vs. Batch 0 |
|---|---:|---:|---:|---:|---:|
| Feature Completeness | 50% | 69.9% | 69.9% | **71.4%** | **+1.5%** |
| Security & Auth Hardening | 25% | 40.0% | 38.0% | **60.0%** | **+22.0%** |
| Testing & Verification | 15% | 35.0% | 55.0% | **68.0%** | **+13.0%** |
| Ops, Scalability & Observability | 10% | 25.0% | 25.0% | **30.0%** | **+5.0%** |
| **Overall Weighted Production Readiness** | **100%** | **52.7%** | **55.2%** | **63.9%** | **+8.7%** |

---

## 5. Active Blockers & Open Approvals

1. **Production Data Gate (Pre-Deploy):** Approve running `scripts/audit_institution_data.mjs --confirm-read-only` against prod using a read-only viewer key before deploying Batch 1 to production.
2. **Batch 1.5 Approval:** Review [DEPENDENCY_SECURITY_REMEDIATION_PLAN.md](DEPENDENCY_SECURITY_REMEDIATION_PLAN.md) and approve executing safe dependency patches (`multer`, `body-parser`, `qs`, `cross-spawn`, `websocket-driver`, `ws`, `re2js`, `@grpc/grpc-js`, `fast-xml-parser`, `semver`) + declaring `google-auth-library` (`^11.3.1`).
3. **Batch 2 Approval (after 1.5):** **P0.2** (lock down `/api/similarity` + remove fake random UI scores) and **P0.4** (fail-closed token revocation, strict upload validation, safe announcement attachments).
