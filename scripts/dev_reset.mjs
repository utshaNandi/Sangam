/**
 * Safe Demo Environment Reset CLI (`npm run dev:reset`).
 *
 * - If the local demo emulators (127.0.0.1:9099 & 127.0.0.1:8080) are RUNNING:
 *   clears ONLY `demo-sangam-local` Auth & Firestore data, removes `.emulator-data/mock-drive/`,
 *   removes stale `.emulator-data/firebase-export/`, and immediately re-seeds the clean baseline.
 * - If the local demo emulators are STOPPED:
 *   removes ONLY `.emulator-data/mock-drive/` and `.emulator-data/firebase-export/` so the next
 *   `npm run dev:frontend` boots cleanly with fresh synthetic data (no stale restore).
 *
 * NEVER touches production, `.env.local`, unrelated emulator projects, or files outside `.emulator-data/`.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEMO_PROJECT_ID } from '../src/firebase/demoConfig.js';
import { buildCleanDemoChildEnv, EMULATOR_DATA_DIR, EMULATOR_EXPORT_DIR } from './dev_frontend.mjs';

const RESET_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'reset_demo_data.mjs');
const MOCK_DRIVE_DIR = path.join(EMULATOR_DATA_DIR, 'mock-drive');

function safelyRemoveExportDir(exportDir = EMULATOR_EXPORT_DIR) {
  const allowedBase = path.resolve(EMULATOR_DATA_DIR);
  const resolved = path.resolve(exportDir);
  if (!resolved.startsWith(allowedBase + path.sep)) {
    throw new Error(`DEMO RESET SECURITY ERROR: Refusing to delete path outside .emulator-data/: '${resolved}'`);
  }
  if (fs.existsSync(resolved)) {
    const real = fs.realpathSync(resolved);
    if (!real.startsWith(fs.realpathSync(allowedBase) + path.sep)) {
      throw new Error('DEMO RESET SECURITY ERROR: Export directory symlink escapes .emulator-data/.');
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    return true;
  }
  return false;
}

async function checkHttpReachable(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(url, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

async function main() {
  const cleanEnv = buildCleanDemoChildEnv(process.env);
  const authOnline = await checkHttpReachable(`http://${cleanEnv.FIREBASE_AUTH_EMULATOR_HOST}/`);
  const fsOnline = await checkHttpReachable(`http://${cleanEnv.FIRESTORE_EMULATOR_HOST}/`);
  const emulatorsOnline = authOnline && fsOnline;

  if (emulatorsOnline) {
    console.log(`[dev:reset] Live demo emulators detected for '${DEMO_PROJECT_ID}' — resetting and re-seeding...`);
    const removedExport = safelyRemoveExportDir();
    execFileSync(process.execPath, [RESET_SCRIPT], {
      cwd: path.resolve(EMULATOR_DATA_DIR, '..'),
      env: cleanEnv,
      stdio: 'inherit'
    });
    console.log(`  Stale export removed: ${removedExport ? 'yes' : 'none present'}`);
  } else {
    console.log('[dev:reset] Demo emulators are not running — clearing local saved demo state only...');
    const removedExport = safelyRemoveExportDir();
    const removedDrive = safelyRemoveExportDir(MOCK_DRIVE_DIR);
    console.log('[dev:reset] Offline reset complete.');
    console.log(`  Saved Firestore/Auth export removed: ${removedExport ? 'yes' : 'none present'}`);
    console.log(`  Mock Drive sandbox cleared:          ${removedDrive ? 'yes' : 'none present'}`);
    console.log('  Next `npm run dev:frontend` will start fresh with the default synthetic dataset.');
  }
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  main().catch((err) => {
    console.error(`[dev:reset] FAILED: ${err.message}`);
    process.exit(1);
  });
}
