# Project Sangam — Batch 1.5 Implementation Report (Dependency Security & Tooling)

**Date:** 2026-12-24  
**Project Root:** `C:\Users\user\Downloads\Sangam-main\Sangam-main`  
**Commits:**
- `d0dcaa6` — `fix(deps): patch multer, declare google-auth-library, resolve all 23 npm audit advisories`
- `d1f4514` — `chore(tooling): add Node globals to ESLint and stream large diffs in diff_audit`

**Checkpoint Verdict:** **PASSED — Proceeded automatically to Batch 2 (P0.2 + P0.4).**

---

## 1. Before-and-After Vulnerability Counts

| Audit Scope | Batch 1 Baseline | Post-Batch 1.5 | Delta |
|---|---:|---:|---:|
| **`npm audit` (all deps incl. dev)** | **23** (`3 critical`, `10 high`, `10 moderate`) | **0** | **-23 (-100%)** |
| **`npm audit --omit=dev` (production deps)** | **17** (`2 critical`, `8 high`, `7 moderate`) | **0** | **-17 (-100%)** |

Zero `--force` flags and zero major-version upgrades were used.

## 2. Key Dependency Changes (`d0dcaa6`)

- **Direct deps in `package.json`:**
  - `multer`: `^2.4.0` → **`^2.5.0`** (resolves high DoS `GHSA-q7qp-rjg7-q26m`)
  - `google-auth-library`: *(undeclared transitive)* → **`^11.4.1`** (now explicitly declared, compatible with `firebase-admin@14.5.0`)
- **Key transitive & minor/patch updates via `npm audit fix` (no `--force`):**
  - `cross-spawn`: `7.0.6` → `7.1.2` (critical Windows command/arg injection resolved)
  - `websocket-driver`: `0.7.5` → `0.8.3` (critical DoS/corruption resolved)
  - `body-parser`: `2.3.0` → `2.4.0` (high DoS resolved)
  - `ws`: `8.22.0` → `8.23.4` (high memory exhaustion DoS resolved)
  - `re2js`: `2.8.6` → `2.13.0` (high ReDoS resolved)
  - `@grpc/grpc-js`: `1.9.16` → `1.14.7` (nested copy resolved; clears `firebase`/`@firebase/firestore` propagation)
  - `fast-xml-parser`: `5.11.2` → `5.12.2` (moderate ReDoS resolved)
  - `qs`: `6.16.0` → `6.17.2` (moderate DoS resolved)
  - `semver`: `6.3.1` → `6.3.2`, `7.8.5` → `7.8.6` (moderate ReDoS resolved)
  - `firebase`: `13.0.0` → `13.5.1` (minor bump; cleared `@firebase/firestore`, `re2js`, `websocket-driver`)
  - `google-gax`: `5.0.8` → `5.0.4` (cleanly eliminated vulnerable `rimraf`/`glob@10`/`minimatch@9`/`foreground-child` chain!)
  - `vite` (dev): `8.3.0` → `8.4.6` (cleared critical dev-server advisories)
  - `eslint` (dev): `10.10.0` → `10.17.0`, `postcss` `8.5.28` → `8.5.35`, `zod` `4.6.5` → `4.6.7`, `source-map-js` `1.2.1` → `1.3.0`

**Remaining advisories:** **None (`0` in `npm audit` and `0` in `npm audit --omit=dev`).**  
*(Note: 3 packages still emit npm `install-scripts` allowlist warnings: `@firebase/util@1.15.4`, `@google/genai@2.24.0`, `protobufjs@7.6.6` — informational only, unrelated to CVEs.)*

## 3. Tooling Regression Fixes (`d1f4514`)

1. **`eslint.config.js`:** Separated browser React config (`src/**/*.{js,jsx}`, `*.jsx` with `globals.browser`) from Node.js config (`server.js`, `api/**/*.js`, `server/**/*.js`, `scripts/**/*.{js,cjs,mjs}`, `test_security_rules.mjs`, `tests/**/*.mjs`, config files with `globals.node`). `no-undef` remains **100% enabled**.
   - **Backend `no-undef` errors:** `116+` → **`0`**
   - **Apples-to-apples (`src/ + server.js + api/ + server/`):** `338` → **`204`** (`-134` problems!)
   - **`server.js + api/ + server/` only:** **`15`** minor `no-unused-vars`
   - **Full repo incl. newly linted `tests/**/*.mjs`:** `416` problems (`402` errors, `14` warnings) — tests were previously excluded from `*.{js,jsx}` glob.
2. **`scripts/diff_audit.cjs`:** Replaced `execSync('git diff ...')` with streaming `spawn('git', ...)` + `readline` (`streamGitDiff` / `createDiffAuditor`), eliminating the `ENOBUFS` crash on >1 MB diffs and failing closed on any git error/signal. Exported helpers for unit testing.
3. **`tests/diff_audit_large.test.mjs`:** Added 4 behavioral regression tests (>2 MB clean diff, >2 MB diff with secret at line 25,001, real temp git repo >2.35 MB staged diff via CLI, fail-closed exit `1` outside git repo) — **4/4 PASS**.

## 4. Verification Summary (Batch 1 vs. Batch 1.5)

| Check | Batch 1 | Batch 1.5 | Status |
|---|---|---|---|
| `npm ci` | Exit 0 | **Exit 0** | PASS |
| `npm audit` / `--omit=dev` | 23 / 17 vulns | **0 / 0 vulns** | **PASS** |
| Non-emulator tests (`tests/`) | 25 / 25 | **26 / 26** | **PASS** |
| Firestore Emulator rules suites | 8 / 8 (`190/190`) | **8 / 8 (`190/190`)** | **PASS** |
| Backend syntax (`node --check`) | 14 / 14 | **14 / 14** | **PASS** |
| Production build (`npm run build`) | PASS (10.9s) | **PASS (1.44s)** | **PASS** |
| Secret scan (`--test`, `--all`, hook) | PASS | **PASS** (incl. >2 MB streaming test) | **PASS** |
| ESLint (`src/ + server.js + api/ + server/`) | 338 problems | **204 problems (`0` backend `no-undef`)** | **IMPROVED** |

## 5. Modified Files
- `d0dcaa6`: `package.json`, `package-lock.json`
- `d1f4514`: `eslint.config.js`, `scripts/diff_audit.cjs`, `tests/diff_audit_large.test.mjs`

## 6. Rollback Instructions
- Revert tooling only: `git revert d1f4514`
- Revert dependency updates: `git revert d0dcaa6 && npm ci`
