/**
 * Safe Demo Database Reset Script for Sangam Frontend Demo Mode (`demo-sangam-local`).
 *
 * SAFETY:
 * - Strictly requires `SANGAM_DEMO_MODE=true`, `FIREBASE_PROJECT_ID=demo-sangam-local`,
 *   `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099`, and `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080`.
 * - Rejects production credentials, remote hosts, ADC, and non-demo project IDs.
 * - Verifies BOTH local emulators are reachable BEFORE clearing anything.
 * - Targets ONLY project `demo-sangam-local` — never clears other emulator projects or files.
 * - Immediately re-seeds the clean synthetic baseline dataset.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEMO_PROJECT_ID } from '../server/config/firebaseAdmin.js';
import {
  assertSafeDemoScriptEnv,
  verifyEmulatorsReachable,
  seedDemoData
} from './seed_demo_data.mjs';
import { MockGoogleDriveAdapter, DEFAULT_MOCK_DRIVE_ROOT } from './demo_drive_adapter.mjs';

const DEFAULT_EMULATOR_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.emulator-data');
const DEFAULT_EXPORT_DIR = path.join(DEFAULT_EMULATOR_DATA_DIR, 'firebase-export');

/**
 * Clears ONLY the `demo-sangam-local` Auth Emulator accounts, Firestore Emulator documents,
 * and dedicated Mock Drive sandbox directory, then re-seeds clean synthetic data.
 */
export async function resetDemoData({
  env = process.env,
  now = new Date(),
  mockDriveRoot = DEFAULT_MOCK_DRIVE_ROOT,
  fetchImpl = globalThis.fetch
} = {}) {
  const validated = assertSafeDemoScriptEnv(env);
  if (validated.projectId !== DEMO_PROJECT_ID) {
    throw new Error(`DEMO ISOLATION ERROR: Refusing reset for non-demo project '${validated.projectId}'.`);
  }
  await verifyEmulatorsReachable(validated, fetchImpl);

  // 1. Clear ONLY `demo-sangam-local` Auth Emulator accounts
  const authClearUrl = `http://${validated.authEmulatorHost}/emulator/v1/projects/${DEMO_PROJECT_ID}/accounts`;
  const authRes = await fetchImpl(authClearUrl, { method: 'DELETE' });
  if (!authRes.ok) {
    throw new Error(`DEMO RESET ERROR: Failed to clear Auth Emulator accounts (HTTP ${authRes.status}).`);
  }

  // 2. Clear ONLY `demo-sangam-local` Firestore Emulator documents
  const fsClearUrl = `http://${validated.firestoreEmulatorHost}/emulator/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents`;
  const fsRes = await fetchImpl(fsClearUrl, { method: 'DELETE' });
  if (!fsRes.ok) {
    throw new Error(`DEMO RESET ERROR: Failed to clear Firestore Emulator documents (HTTP ${fsRes.status}).`);
  }

  // 3. Clear ONLY the dedicated Mock Drive sandbox directory (and stale emulator export when using default root)
  const drive = new MockGoogleDriveAdapter({ rootDir: mockDriveRoot, env });
  drive.clearAll();
  if (path.resolve(mockDriveRoot) === path.resolve(DEFAULT_MOCK_DRIVE_ROOT) && fs.existsSync(DEFAULT_EXPORT_DIR)) {
    const resolvedExport = path.resolve(DEFAULT_EXPORT_DIR);
    if (resolvedExport.startsWith(DEFAULT_EMULATOR_DATA_DIR + path.sep)) {
      fs.rmSync(resolvedExport, { recursive: true, force: true });
    }
  }

  // 4. Re-seed clean synthetic baseline
  const seedResult = await seedDemoData({ env, now, mockDriveRoot, fetchImpl });

  return {
    reset: true,
    projectId: validated.projectId,
    seedResult
  };
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  resetDemoData()
    .then((result) => {
      console.log(`[DemoReset] Reset and re-seeded '${result.projectId}':`);
      console.log(`  Auth users:      ${result.seedResult.auth.created} created (total ${result.seedResult.auth.total})`);
      console.log(`  Firestore docs:  ${result.seedResult.firestore.created} created`);
      console.log(`  Mock Drive PDFs: ${result.seedResult.mockDrive.filesCreated} created`);
    })
    .catch((err) => {
      console.error(`[DemoReset] FAILED: ${err.message}`);
      process.exit(1);
    });
}
