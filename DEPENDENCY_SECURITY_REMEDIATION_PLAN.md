# Project Sangam — Dependency Security Remediation Plan (Batch 1.5)

**Status:** **COMPLETED in Batch 1.5 (`d0dcaa6`) — 0 remaining vulnerabilities (`npm audit` and `npm audit --omit=dev`)**  
**Date:** 2026-12-24  
**Source:** Live `npm audit --omit=dev --json` and `npm ls --omit=dev` against `package-lock.json` after Batch 1 (`helmet` + `express-rate-limit` added; **0** new vulnerabilities introduced)  
**Totals (Before → After Batch 1.5):** **17 prod / 23 total vulnerabilities → 0 prod / 0 total** (see [BATCH_1_5_IMPLEMENTATION_REPORT.md](BATCH_1_5_IMPLEMENTATION_REPORT.md))

> **Golden Rule:** Do **NOT** run `npm audit fix --force`. Every remediation below must be applied deliberately, pinned cleanly where needed, and verified with the full test suite + Firestore Emulator + Vite build.

---

## 1. Priority Matrix — All 17 Production Vulnerabilities

### Critical (2)

| # | Package & Installed Version | Advisory ID(s) | Direct / Transitive | Dependency Chain | Actual Exploitability in Sangam | Fix / Patched Path | Regression Risk |
|---|---|---|---|---|---|---|---|
| 1 | **`cross-spawn`** (range `7.0.0–7.1.0`) | `GHSA-ghv9-86vm-4v8m`, `GHSA-m6qr-m48x-3xhh`, `GHSA-w3gc-668g-rf8f` | Transitive | `firebase-admin@14.5.0` → `@google-cloud/firestore@9.3.1` → `@google-cloud/firestore-api@0.2.0` → `google-gax@5.0.8` → `rimraf@5.0.10` → `glob@10.5.0` → `foreground-child@3.3.1` → `cross-spawn` | **Low in prod runtime** (Linux serverless Vercel; Sangam never passes user input to `child_process`/`cross-spawn`). **Medium on Windows dev machines** if running CLI tools spawning `.bat`/`.cmd`. | Upgrade `google-gax` / `firebase-admin` or apply targeted `overrides` for `cross-spawn` (`>=7.1.1` / `npm audit fix` dry-run first!) | Low (verify `firebase-admin` Firestore reads/writes) |
| 2 | **`websocket-driver@0.7.5`** (`<=0.8.2`) | `GHSA-c4gv-fww2-jp3r`, `GHSA-v36f-rjg3-3v46`, `GHSA-9g4r-f5gq-qjrr`, `GHSA-7487-9gcw-9w8w`, `GHSA-v674-7268-hvqh`, `GHSA-j7r2-xppq-m353`, `GHSA-mxfr-rg9v-vp3c`, `GHSA-pgmr-8h6h-x8vv` | Transitive | `firebase@13.0.0` → `@firebase/database@1.1.5` → `faye-websocket@0.11.4` → `websocket-driver@0.7.5` | **Very Low in Sangam** — Sangam uses **Firebase Auth + Cloud Firestore**, NOT Firebase Realtime Database (`@firebase/database` is bundled only via the `firebase` meta-package!). Still flagged in scanners & should be cleared. | Check `npm audit fix --dry-run`; patch `websocket-driver` via compatible `firebase` minor bump or targeted `overrides` (`>=0.8.3` if compatible w/ `faye-websocket`). | Low (test `npm run build` + Firestore Emulator suite) |

### High (8)

| # | Package & Installed Version | Advisory ID(s) | Direct / Transitive | Dependency Chain | Actual Exploitability in Sangam | Fix / Patched Path | Regression Risk |
|---|---|---|---|---|---|---|---|
| 3 | **`multer@2.4.0`** (`2.0.0–2.4.0`) | `GHSA-q7qp-rjg7-q26m` | **Direct (`package.json`)** | `sangam-web` → `multer@2.4.0` | **Medium–High (Priority #1 direct fix!)** — Express uses `multer` on all file upload endpoints (`/api/assignments/upload`, `/api/submissions/upload`, `/api/study-materials/*`, `/api/similarity`). Although Sangam does not currently use an async `fileFilter`, upgrading eliminates a direct high-severity DoS advisory before adding async validation. | Direct patch upgrade `multer` (`>2.4.0`, check latest `2.x` via `npm view multer versions`). | Low (verify all upload tests!) |
| 4 | **`body-parser@2.3.0`** (`2.0.0–2.3.0`) | `GHSA-27r3-jxmh-p828` | Transitive | `express@5.2.1` → `body-parser@2.3.0` | **Medium** — `app.use(express.json())` uses `body-parser` on every JSON endpoint; crafted compressed request body with trailing bytes can trigger DoS. | Safe minor/patch bump of `body-parser` (via `express` patch or `overrides` to `>2.3.0`). | Low (verify malformed/large JSON tests) |
| 5 | **`ws@8.22.0`** (`8.0.0–8.22.2`) | `GHSA-37g9-w4hg-h9qr` | Transitive | `@google/genai@2.24.0` → `ws@8.22.0` | **Low** — Sangam uses `@google/genai` only for outbound HTTPS `generateContent` (not inbound WebSocket server). | Patch `ws` to `>=8.22.3` (`overrides` or `@google/genai` patch). | Very Low |
| 6 | **`re2js@2.8.6`** (`2.2.0–2.8.6`) | `GHSA-gg6h-894w-4m9c` | Transitive | `firebase@13.0.0` → `@firebase/firestore@4.18.0` → `re2js@2.8.6` | **Low** — Used internally by Firestore client SDK. | Patch via `firebase` / `@firebase/firestore` update or `overrides`. | Low–Med (verify rules tests + build) |
| 7 | **`@grpc/grpc-js@1.14.6`** (`<=1.13.5` flagged in lockfile audit) | `GHSA-m9gg-hp2v-232j`, `GHSA-f596-whhp-79r4` | Transitive | `firebase-admin@14.5.0` → `@google-cloud/firestore@9.3.1` → `google-gax@5.0.8` / `6.12.1` → `@grpc/grpc-js` (plus `@firebase/firestore` range) | **Low** — Server acts as gRPC *client* to Google Cloud Firestore (not hosting an unauthenticated gRPC server); verify exact resolved version in `package-lock.json` (`1.14.6` vs older nested copy). | Run `npm audit fix --dry-run` to see which nested copy (`@firebase/firestore`) pulls `<=1.13.5`. | Low–Med |
| 8–10 | **`firebase`**, **`@firebase/firestore`**, **`@firebase/firestore-compat`** | Propagated from `@grpc/grpc-js` (item #7) | `firebase` Direct; others Transitive | `firebase@13.0.0` → `@firebase/firestore`, `@firebase/firestore-compat` | Same as #7 (propagated meta-entries, not separate CVEs). | Cleared automatically once item #7 is patched! | Low–Med |

### Moderate (7)

| # | Package & Installed Version | Advisory ID(s) | Direct / Transitive | Dependency Chain | Actual Exploitability in Sangam | Fix / Patched Path | Regression Risk |
|---|---|---|---|---|---|---|---|
| 11 | **`fast-xml-parser@5.11.2`** (`<=5.12.0`) | `GHSA-474x-hrwr-fgx4`, `GHSA-7cfw-w2rf-f3jc` | Transitive | `firebase-admin@14.5.0` → `@google-cloud/storage@8.4.0` → `fast-xml-parser@5.11.2` | **Low** — Sangam uses Google Drive API, not untrusted XML parsing via GCS SDK. | Patch `fast-xml-parser` (`>5.12.0`). | Very Low |
| 12 | **`qs@6.16.0`** (`6.7.0–6.16.0`) | `GHSA-6pq8-jhm2-2vcw` | Transitive | `express@5.2.1` → `body-parser@2.3.0` / `express` → `qs@6.16.0` | **Low** — DoS applies to `qs.stringify` with `arrayFormat: 'comma'`, which Sangam does not call. | Patch `qs` (`>6.16.0`). | Very Low |
| 13 | **`semver@7.8.5`** (`7.0.0–7.8.5`) | `GHSA-rfgr-cjwv-66j6` | Transitive | `firebase-admin@14.5.0` → `jsonwebtoken@9.0.3` → `semver@7.8.5` | **Very Low** — Not fed user-controlled semver ranges. | Patch `semver` (`>7.8.5`). | Very Low |
| 14 | **`minimatch@9.0.9`** (`7.0.0–11.0.7`) | `GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4` | Transitive | `firebase-admin@14.5.0` → `@google-cloud/firestore@9.3.1` → `google-gax@5.0.8` → `rimraf@5.0.10` → `glob@10.5.0` → `minimatch@9.0.9` | **Very Low** — Build/file-cleanup helper path only; never fed user input. | Cleared by updating `google-gax` / `firebase-admin` or targeted `glob`/`minimatch` override (test compatibility!). | Low |
| 15–17 | **`glob@10.5.0`**, **`rimraf@5.0.10`**, **`google-gax@5.0.8`** | `GHSA-3g3m-2fjr-6pw4` (propagated via `rimraf` → `google-gax`) | Transitive | Same `@google-cloud/firestore-api@0.2.0` → `google-gax@5.0.8` chain | **Very Low** — Same unused filesystem helper path. | Cleared alongside `google-gax` / `firebase-admin` upgrade. | Low |

---

## 2. Recommended Exact Scope for Batch 1.5

Execute **ONLY** safe, non-breaking updates in this exact order (NO `--force`!):

1. **Direct dependency fix first:** Patch **`multer`** to latest `2.x` (`>2.4.0`), resolving direct high-severity DoS (`GHSA-q7qp-rjg7-q26m`).
2. **Express transitive fixes:** Patch **`body-parser`** (`>2.3.0`) and **`qs`** (`>6.16.0`) via `npm update body-parser qs` or minimal lockfile refresh (`npm audit fix --dry-run` first to inspect every exact change!).
3. **Declare `google-auth-library` (approved in ADR/Batch 2 prep):** Pin explicitly to `^11.3.1` in `package.json` matching hoisted `firebase-admin@14.5.0`.
4. **Targeted transitive patches (review `npm audit fix --dry-run` output before applying!):**
   - `cross-spawn` (critical) — Windows command/arg injection
   - `websocket-driver` (critical) — `@firebase/database` transitive
   - `ws`, `re2js`, `@grpc/grpc-js`, `fast-xml-parser`, `semver`
   - Leave `google-gax@5.0.8` / `rimraf` / `glob` / `minimatch` to an upstream `firebase-admin` patch check (avoid forcing `glob@11+` into `rimraf@5`, which can break API expectations!).
5. **Re-verify after Batch 1.5:** Run all 25+ non-emulator tests, all 8 Firestore Emulator rules suites, `npm run build`, and `npm audit --omit=dev`.

---

## 3. Immediate Safety Determination

Does any reported critical vulnerability make continued local testing unsafe?
- **NO:** `cross-spawn` only triggers when spawning untrusted batch/command arguments on Windows; `websocket-driver` is inside unused `@firebase/database`. Both should still be remediated cleanly in Batch 1.5 before production deployment.
