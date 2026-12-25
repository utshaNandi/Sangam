# Project Sangam — Batch 2 Implementation & Verification Report (P0.2 & P0.4)

**Date:** 2026-12-24  
**Project Root:** `C:\Users\user\Downloads\Sangam-main\Sangam-main`  
**Git Commits (Batch 2):**
- `792a474` — `feat(security): implement Batch 2 P0.4 auth revocation, upload validation, and attachment hardening`
- `5bbd796` — `feat(security): implement Batch 2 P0.2 similarity endpoint hardening and remove fabricated scores`
- `0d8aba1` — `test(security): add Batch 2 P0.2/P0.4 regression suite and align legacy similarity and upload contracts`
- *(Preceded by Batch 1.5 commits `d0dcaa6`, `d1f4514`, `b7dece3`)*

---

## 1. Executive Summary

Batch 2 completes the remaining **P0 security items** identified in `BACKEND_AUDIT_REPORT.md`: **P0.4 (Authentication, File Upload & Announcement Attachment Security)** and **P0.2 (Similarity Endpoint Hardening & Removal of Fabricated Scores)**.

Combined with Batch 1.5 (which reduced `npm audit` and `npm audit --omit=dev` from **23 / 17 vulnerabilities to 0**, eliminated backend ESLint `no-undef` errors, and fixed `diff_audit.cjs` `ENOBUFS`), all **27 non-emulator test suites**, all **8 Firestore Emulator suites (190/190 assertions)**, production build, backend syntax checks (`15/15`), and secret scanning pass cleanly.

No production credentials were used, no production database was touched, no code was pushed or deployed, and Phase 3 database optimization has **not** been started.

---

## 2. Modified & Created Files

### Commit `792a474` — P0.4 Auth, Upload & Announcement Attachment Security
| File | Action | Reason / Key Changes |
|---|---|---|
| `server/utils/fileValidation.js` | Created | Centralized strict validation: `sanitizeFileName`, `sanitizeHeaderFilename`, `hasPdfMagicBytes`, `matchesMagicBytes`, `cleanupTempFiles`, `validatePdfFile`, `validatePdfBuffer`, `validateStudyMaterialFile`, `validateAnnouncementAttachmentUrl` (500 KB decoded / 700 KB total inline caps, HTTPS allowlist, control-char stripping). |
| `server/middleware/authMiddleware.js` | Modified | Guarded `setCustomAuthService` outside `NODE_ENV === 'test' \|\| TEST_MODE === 'true'`; eliminated silent revocation-check downgrade (fail-closed `503`, dev-only opt-in `ALLOW_UNCHECKED_REVOCATION=true` ignored in prod); masked internal error messages in prod `401`; handled `auth/user-disabled` & `auth/internal-error`; added exported `assertNoIdentitySpoofing` for body & query checks post-`multer`. |
| `server/routes/storageRoutes.js` | Modified | Switched assignment & submission uploads to `validatePdfFile`, `cleanupTempFiles`, `sanitizeHeaderFilename`; mounted `assertNoIdentitySpoofing` after `multer` on upload endpoints. |
| `server/routes/studyMaterialRoutes.js` | Modified | Switched `/upload` & `/` to `validateStudyMaterialFile` and `/drive/upload` to `validatePdfFile`; used `cleanupTempFiles` & `sanitizeHeaderFilename`; mounted `assertNoIdentitySpoofing` after `multer`. |
| `server/services/studyMaterialService.js` | Modified | Fixed unsafe `||` PDF check in `uploadToDriveSubjectFolder` by using `validatePdfBuffer` (requires `.pdf` extension **AND** PDF MIME **AND** `%PDF-` magic bytes). |
| `server/services/announcementService.js` | Modified | Enforced `validateAnnouncementAttachmentUrl`, 500 KB decoded inline cap, 700 KB aggregate decoded cap, 10 MB metadata cap for HTTPS URLs, `sanitizeFileName`, and category allowlist (`ALLOWED_ANNOUNCEMENT_CATEGORIES`). |
| `src/pages/Teacher/AnnouncementPage.jsx` | Modified | Added `isSafeAttachmentUrl` guard for previews & download links; excluded SVG/HTML/unsafe schemes from inline preview; added client-side 500 KB / 700 KB / MIME pre-validation notice in composer. |
| `src/pages/Teacher/PdfPreview.jsx` | Modified | Guarded fallback PDF download link against unsafe URL schemes (without using control-char regexes). |
| `src/services/storageService.js` | Modified | Aligned client-side comment/contract (finalized at 10 MB client limit in `0d8aba1` to preserve existing contract test `teacher_assignment_form_integration` 1.4; backend ceiling remains 15 MB). |
| `.env.example` | Modified | Documented `GEMINI_MODEL`, `ENABLE_EXTERNAL_AI_SIMILARITY`, `SIMILARITY_TIMEOUT_MS`, and dev-only `ALLOW_UNCHECKED_REVOCATION`. |

### Commit `5bbd796` — P0.2 Similarity Endpoint Hardening & Frontend Honesty
| File | Action | Reason / Key Changes |
|---|---|---|
| `server.js` | Modified | Secured `POST /api/similarity` with `verifyFirebaseToken`, `authorizeSimilarityCaller` (active `faculty`/`director` + valid `institution`), dedicated per-user `similarityRateLimiter` (`10 / 15 min`), `MAX_SIMILARITY_FILE_SIZE` & 2-file limit, post-`multer` `assertNoIdentitySpoofing`, `verifySimilarityDocumentAccess` (ownership & cross-institution guard), `validatePdfFile` on both PDFs, `finally` `cleanupTempFiles`, env-configured `GEMINI_MODEL` (no hardcoded preview model), explicit `ENABLE_EXTERNAL_AI_SIMILARITY=true` gate, safe timeout (`SIMILARITY_TIMEOUT_MS`, `504`), strict `validateSimilarityReport` schema check (`502`), masked provider errors (`502`), permanent removal of hardcoded `85%` fallback, explicit `analysisType: 'ai_assisted_similarity'` & non-plagiarism disclaimer, test-only `setTestSimilarityProvider` & `setSimilarityTestDb` hooks. |
| `src/pages/Teacher/SimilarityCheckView.jsx` | Modified | Removed all seeded random scores, fake delay timer, and hardcoded excerpts. Preserved layout/styling. Renders honest `loading`, `unavailable`, `failed`, and `success` states; shows percentages only when a genuine validated report exists; adds clear non-plagiarism disclaimer. |
| `src/pages/Teacher/TeacherViews.jsx` | Modified | Removed fallback rendering of `sharedPassage` / `fakeContentA` / `fakeContentB`; renders honest `Analysis Unavailable` notice and empty-evidence copy; displays report disclaimer. |

### Commit `0d8aba1` — Regression Tests & Contract Alignment
| File | Action | Reason / Key Changes |
|---|---|---|
| `tests/batch2_security_regression.test.mjs` | Created | 30 behavioral regression tests across auth revocation, test-double guards, identity spoofing, strict file validation / `||` bug fix, announcement URL/base64/size caps, similarity auth/role/institution/ownership/PDF/disabled-503/unconfigured-503/mock-200/schema-502/timeout-504/temp-cleanup/no-fake-scores. |
| `tests/backend_security.test.mjs` | Modified | Updated Test 4.3: unauthenticated `POST /api/similarity` now expects `401`. |
| `tests/google_oauth.test.mjs` | Modified | Updated Test 4.10: unauthenticated `POST /api/similarity` now expects `401`. |
| `tests/submission_route_e2e.test.mjs` | Modified | Updated Test 6.6: unauthenticated `POST /api/similarity` now expects `401`. |
| `tests/teacher_assignment_upload.test.mjs` | Modified | Updated Test 6.2: unauthenticated `POST /api/similarity` now expects `401`. |
| `server/utils/fileValidation.js` | Modified | Normalized dangerous blocked-extension error code in `validatePdfFile` to `INVALID_FILE_TYPE` for consistency with `validateStudyMaterialFile` and `faculty_drive_library` Test 3.3. |
| `src/services/storageService.js` | Modified | Restored 10 MB client pre-validation cap matching `teacher_assignment_form_integration` Test 1.4. |

---

## 3. Before-and-After Security Behavior

| Area | Before Batch 2 | After Batch 2 |
|---|---|---|
| Token revocation check | Silently downgraded `checkRevoked=true` → `false` on credential error | Fails closed with `503` in prod (ignores `ALLOW_UNCHECKED_REVOCATION`); non-prod requires explicit opt-in |
| Test auth/similarity doubles | `setCustomAuthService` callable in production | `setCustomAuthService`, `setTestSimilarityProvider`, `setSimilarityTestDb` throw `SECURITY VIOLATION` outside test mode |
| Multipart anti-spoofing | Only ran before `multer` (when `req.body` is empty) | `assertNoIdentitySpoofing` runs post-`multer` on upload routes checking both body and query |
| Drive draft PDF validation | Unsafe `endsWith('.pdf') \|\| mimeType.includes('pdf')` | Strict `validatePdfBuffer`: `.pdf` **AND** PDF MIME **AND** `%PDF-` magic bytes |
| Study material uploads | Non-empty buffer check only | Strict allowlist ext + MIME + magic bytes; blocks `.html`, `.svg`, `.exe`, `.php`, null-byte TXT |
| Announcement attachments | Accepted arbitrary URLs (`javascript:`, `data:text/html`, `data:image/svg+xml`) and up to 10 MB data URIs | HTTPS allowlist (localhost dev-only), dangerous schemes blocked, inline restricted to PNG/JPEG/WebP/PDF base64 ≤500 KB decoded (700 KB aggregate) with magic-byte check |
| `POST /api/similarity` | Unauthenticated, no role/tenant check, no rate limit, no size cap, hardcoded `'gemini-3.1-pro'`, returned fabricated `85%` fallback on error | Auth + active faculty/director + valid `institution` + ownership check + `10/15m` limiter + 15 MB PDF check + guaranteed temp cleanup + env `GEMINI_MODEL` + explicit `ENABLE_EXTERNAL_AI_SIMILARITY` gate + timeout + schema validation + honest `503`/`502`/`504` |
| `SimilarityCheckView.jsx` | Seeded random scores & fake excerpts presented as real analysis | Honest `loading`/`unavailable`/`failed`/`success` states; zero fabricated scores; clear non-plagiarism disclaimer |

---

## 4. Verification Results

| Check | Batch 1 Baseline | Batch 1.5 | Batch 2 Result |
|---|---:|---:|---:|
| `npm ci` | OK | OK | Verified unchanged lockfile |
| `npm audit --omit=dev` | 17 vulns | **0 vulns** | **0 vulns** |
| `npm audit` (all) | 23 vulns | **0 vulns** | **0 vulns** |
| Non-emulator tests (`tests/`) | 25/25 PASS | 26/26 PASS | **27/27 PASS** (`batch2_security_regression` **30/30**) |
| Firestore Emulator suites | 8/8 (190/190) | 8/8 (190/190) | **8/8 PASS (190/190)** |
| Backend syntax (`node --check`) | 14/14 OK | 14/14 OK | **15/15 OK** |
| Production build (`vite build`) | PASS | PASS | **PASS** (3.57s; pre-existing 500 kB chunk warning) |
| ESLint (full repo) | 338 (no `tests/`) | 416 (402 err, 14 warn) | **413 (399 err, 14 warn)** |
| ESLint (apples-to-apples app) | 338 | 204 | **201 (187 err, 14 warn)** |
| ESLint backend `no-undef` | 21+ | **0** | **0** |
| Secret scan (`--test` / hook) | 6/6 PASS | 6/6 PASS | **6/6 PASS** (all commits passed pre-commit hook) |

*Note:* `tests/announcement_migration_parity.test.mjs` continues reporting **14 pass / 0 fail / 1 skip-blocked** because external reference directory `../Sangam-ui-made-pretty (2)/Sangam-ui-made-pretty` is absent.

---

## 5. Known Limitations & Remaining Risks

1. **AI similarity disabled by default:** `POST /api/similarity` intentionally returns `503 AI_EXTERNAL_DISABLED` until the institution explicitly authorizes external AI transmission (`ENABLE_EXTERNAL_AI_SIMILARITY=true`), sets `GEMINI_API_KEY`, and configures a verified active model in `GEMINI_MODEL` (official Gemini docs list `gemini-3.1-pro-preview` as active PDF-capable preview model; verify current availability before enabling).
2. **Transitional inline announcement attachments:** Inline base64 data URIs remain capped at 500 KB (700 KB total) until Phase 4 migrates announcement attachments to Google Drive.
3. **Per-instance rate limiting:** `apiRateLimiter` and `similarityRateLimiter` use in-memory stores per Vercel runtime instance; distributed rate limiting requires a shared store (deferred unless needed).
4. **Production data gate (ADR-3):** `scripts/audit_institution_data.mjs` has **not** yet been run against production. Do **not** deploy tightened Firestore rules until existing prod records missing `institution` are audited.
5. **Pre-existing non-Batch-2 bugs still tracked:** `attendanceService.js` rollback/alias/tx bugs (P1.2), `TeacherViews.jsx:2733` conditional hook (`react-hooks/rules-of-hooks`), missing `firestore.indexes.json` / full-collection scans / N+1 Drive calls (Phase 3).

---

## 6. Rollback Procedures

- **Revert P0.2 similarity only:** `git revert 5bbd796` (not recommended without disabling `/api/similarity`, as it re-introduces the unauthenticated endpoint & fake fallback).
- **Revert P0.4 auth/upload/attachment only:** `git revert 792a474`.
- **Revert Batch 2 tests:** `git revert 0d8aba1`.
- **Restore previous HEAD:** `git reset --hard b7dece3` (local repo only; confirm before discarding commits).
