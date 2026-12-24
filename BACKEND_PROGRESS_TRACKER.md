# Project Sangam — Backend Progress Tracker

**Last Updated:** 2026-12-24 (Post-Batch 1.5 & Batch 2 Implementation & Verification)  
**Current Phase:** Phases 0, 1, 1.5, and P0.2/P0.4 of Phase 2 Complete — **Awaiting approval for Phase 3 (Database Indexes, Scalability & API Performance)**  
**Project Root:** `C:\Users\user\Downloads\Sangam-main\Sangam-main`  
**Local Git Commits:** `48b577e` → `c98fda7` → `8065138` → `031807a` → `d0dcaa6` → `d1f4514` → `b7dece3` → `792a474` → `5bbd796` → `0d8aba1`

---

## 1. Approved Architectural Decisions

| ADR | Topic | Approved Decision & Conditions | Status |
|---|---|---|---|
| **ADR-1** | HOD Role & Hierarchy | Retain 3 active roles: `director`, `faculty`, `student`. Do **not** introduce HOD privileges at this stage. | Approved |
| **ADR-2** | Attendance & Timetables | Retain direct Firestore access while strengthening `firestore.rules` and authorization. | Approved (rules hardened in `8065138`) |
| **ADR-3** | Tenant Architecture | Strict fail-closed `institution` isolation. Never trust client-supplied `institution`. Never use `DEFAULT_INSTITUTION` as an authorization fallback. | Approved (implemented & emulator-verified in `8065138`; prod data gate pending) |
| **ADR-4** | Announcement Attachments | Transitional safe URL/MIME/size validation in P0.4; future Google Drive migration in Phase 4. | Approved (**transitional validation implemented & verified in `792a474`**; Drive migration Phase 4) |
| **ADR-5** | Similarity Checking & AI | Remove **all** fabricated scores (backend 85% fallback **and** frontend seeded random scores) in P0.2; env-configurable `GEMINI_MODEL`; honest unavailable/error states; future cached Drive-backed reports. | Approved (**hardening & fake-score removal verified in `5bbd796`**; live external AI gated by explicit opt-in; cached Drive reports Phase 4) |

---

## 2. Task & Implementation Tracker

| Task ID | Description | Priority | Phase | Impl. Status | Verif. Status | Commit / Files | Test Results | Remaining Work / Blockers |
|---|---|---|---|---|---|---|---|---|
| **B0.1** | Local Git init & clean baseline commit | P0 | 0 | Done | Verified | `48b577e` | `diff_audit.cjs --all` = 0 secrets | None (no remote configured) |
| **B0.2** | `npm ci` & baseline `npm audit` | P0 | 0 | Done | Verified | `node_modules/` | Baseline 17 prod / 23 total | Superseded by B1.5 (`0` vulns) |
| **B0.3** | Local `.env.local` & `.env.example` | P0 | 0 | Done | Verified | `.env.example`, `.env.local` | Emulator-only, ignored | Updated in `792a474` |
| **B0.4** | Baseline verification | P0 | 0 | Done | Verified | `BASELINE_VERIFICATION_REPORT.md` | 30/32 baseline recorded | Superseded by Batch 2 |
| **T-FIX** | Time-independent submission test dates & skip missing external parity ref | P1 | 0 | Done | Verified | `c98fda7` | Submission **35/35**, parity **14 pass / 0 fail / 1 skip** | External parity reference dir missing |
| **P0.1** | CORS `PATCH`, `helmet`, `express-rate-limit` (Vercel-safe `trust proxy`), `1mb` JSON limit, global JSON error handler, prod boot guard, graceful shutdown | P0 | 1 | **Done** | **Verified** | `8065138` (`server.js`, `firebaseAdmin.js`, `package*.json`) | `batch1_security_regression` **10/10 PASS**; build PASS | In-memory limiter is per-instance on Vercel |
| **P0.3** | `academicMatchers.js` (strict section matching, fail-closed `institution`), remove `userAllocations===0` bypass, Director query updates, `/auth-url` role check, study-material dept check, `firestore.rules` hardening & Case 34 updated | P0 | 1 | **Done** | **Verified** | `8065138` (19 files) | **27/27** non-emu + **8/8** emulator (**190/190** rules assertions) | Run read-only `scripts/audit_institution_data.mjs` on prod before prod deploy |
| **B1.5** | Dependency security remediation (`multer` 2.5.0, direct `google-auth-library`, `npm audit fix` w/o `--force`) + ESLint `globals.node` + streaming `diff_audit.cjs` | P1 | 1.5 | **Done** | **Verified** | `d0dcaa6`, `d1f4514`, `b7dece3` | `npm audit` = **0 / 0**; `diff_audit_large` **4/4**; backend `no-undef` = **0** | None |
| **P0.4** | Fail-closed token revocation, guard `setCustomAuthService`, post-`multer` anti-spoofing, centralized `fileValidation.js` (fixes `\|\|` PDF bug), XSS-safe announcement attachments (500 KB / 700 KB caps) | P0 | 2 | **Done** | **Verified** | `792a474`, `0d8aba1` | `batch2_security_regression` **30/30**; `faculty_drive_library` **38/38**; `teacher_assignment_form_integration` **21/21** | Full Drive attachment migration deferred to Phase 4 |
| **P0.2** | Secure `POST /api/similarity` (auth, role, inst, ownership, `10/15m` rate limit, PDF validation, `finally` cleanup, env `GEMINI_MODEL`, explicit opt-in gate, timeout, schema check, zero 85% fallback) + honest `SimilarityCheckView.jsx` | P0 | 2 | **Done** | **Verified** | `5bbd796`, `0d8aba1` | `batch2_security_regression` **30/30**; 4 legacy tests updated to `401` | Live Gemini API testing blocked until API key/model/authorization provided; cached Drive reports in Phase 4 |
| **P1.2** | Fix `attendanceService.js` rollback/alias/tx bugs + `isValidUserSchema` roll fields | P1 | 2/3 | Not started | Not verified | — | — | **Include in Phase 3 (or pre-Phase-3 bugfix)** |
| **P1.1** | `firestore.indexes.json` & eliminate full-collection scans | P1 | 3 | Not started | Not verified | — | — | **Next recommended batch (Phase 3)** |
| **P1.5** | Fix N+1 Drive API checks & add Vercel Cron cleanup + distributed subject folder lock | P1 | 3 | Not started | Not verified | — | — | **Phase 3** |
| **P1.3–P1.4** | Admin APIs, Drive announcement attachments, CRUD/grading, mock cleanup, cached similarity | P1 | 4 | Not started | Not verified | — | — | Phase 4 |
| **P2.1–P2.4** | Service refactor, CI workflow, fix `TeacherViews.jsx:2733` hook bug, structured logging, timetable conflict check | P2 | 4/5 | Not started | Not verified | — | — | Phase 4–5 |
| **P3.1–P3.3** | Scratch file cleanup (`fix.js`, `out*.txt`, etc.), README/OpenAPI, prod launch | P3 | 6 | Not started | Not verified | — | — | Phase 6 |

---

## 3. Latest Verification Summary (Post-Batch 2)

- **Non-emulator tests (`tests/`):** **27 / 27 PASS** (including `batch2_security_regression` **30/30**, `batch1_security_regression` **10/10**, `diff_audit_large` **4/4**, `faculty_drive_library` **38/38**, `teacher_assignment_form_integration` **21/21**, `student_assignment_submission` **35/35**, `announcement_migration_parity` **14 pass / 0 fail / 1 skipped-blocked**)
- **Firestore Emulator rules tests:** **8 / 8 PASS (`190 / 190` assertions)**
- **Backend syntax (`node --check`):** **15 / 15 OK**
- **Production build (`npm run build`):** **PASS** (3.57s; pre-existing 500 kB chunk warning)
- **ESLint:** full repo **413** (399 err, 14 warn — down from 416); apples-to-apples **201** (187 err, 14 warn — down from 204); backend `no-undef` = **0**
- **Secret scanner:** self-test **6/6 PASS**; all Batch 1.5 & Batch 2 commits passed pre-commit hook
- **Dependency audits:** `npm audit` = **0 vulns**; `npm audit --omit=dev` = **0 vulns** (down from 23 total / 17 prod)

---

## 4. Updated Completion & Production Readiness Metrics

*Using original audit weighting methodology (50% Features, 25% Security, 15% Testing, 10% Ops):*

| Dimension | Weight | Initial Audit | Post-Batch 0 | Post-Batch 1 | Post-Batch 2 | Delta vs. Batch 1 |
|---|---:|---:|---:|---:|---:|---:|
| Feature Completeness | 50% | 69.9% | 69.9% | 71.4% | **72.0%** | **+0.6%** |
| Security & Auth Hardening | 25% | 40.0% | 38.0% | 60.0% | **82.0%** | **+22.0%** |
| Testing & Verification | 15% | 35.0% | 55.0% | 68.0% | **79.0%** | **+11.0%** |
| Ops, Scalability & Observability | 10% | 25.0% | 25.0% | 30.0% | **36.0%** | **+6.0%** |
| **Overall Weighted Production Readiness** | **100%** | **52.7%** | **55.2%** | **63.9%** | **72.0%** | **+8.1%** |

*(Exact calculation: `0.50×72.0 + 0.25×82.0 + 0.15×79.0 + 0.10×36.0 = 36.0 + 20.5 + 11.85 + 3.6 = 71.95% ≈ 72.0%`.)*

---

## 5. Active Blockers & Open Approvals

1. **Production Data Gate (Pre-Deploy):** Approve running read-only `scripts/audit_institution_data.mjs --confirm-read-only` against prod before deploying ADR-3 rules.
2. **External AI Similarity Authorization (Optional):** Remains intentionally disabled (`503 AI_EXTERNAL_DISABLED`) until `GEMINI_API_KEY`, verified `GEMINI_MODEL`, and `ENABLE_EXTERNAL_AI_SIMILARITY=true` are approved.
3. **Phase 3 Approval:** Ready to proceed with **P1.1** (`firestore.indexes.json` + eliminate full-collection scans), **P1.2** (`attendanceService.js` bugs + `isValidUserSchema` roll fields), and **P1.5** (N+1 Drive checks + cron cleanup + distributed subject folder lock).
