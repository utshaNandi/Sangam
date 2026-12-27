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
  seedDemoData,
  seedDemoDatasetIntoTargets
} from './seed_demo_data.mjs';
import { MockGoogleDriveAdapter, DEFAULT_MOCK_DRIVE_ROOT } from './demo_drive_adapter.mjs';

const DEFAULT_EMULATOR_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.emulator-data');
const DEFAULT_EXPORT_DIR = path.join(DEFAULT_EMULATOR_DATA_DIR, 'firebase-export');

/**
 * Shared single-source reset core executed by BOTH:
 * - `resetDemoData()` (interactive demo, strictly guarded by `assertSafeDemoScriptEnv` and `DEMO_PROJECT_ID`)
 * - Isolated automated test verification (strictly requires `NODE_ENV=test`,
 *   `SANGAM_TEST_EMULATOR_MODE=true`, non-demo/non-prod project, ports 19099/18080,
 *   and temp Mock Drive sandbox — never `.emulator-data`).
 */
export async function resetDemoDatasetForTargets({
  projectId,
  authEmulatorHost,
  firestoreEmulatorHost,
  auth,
  db,
  env = process.env,
  now = new Date(),
  mockDriveRoot = DEFAULT_MOCK_DRIVE_ROOT,
  fetchImpl = globalThis.fetch,
  allowDefaultExportDelete = false
}) {
  const isVerifiedInteractiveDemoCall = env.SANGAM_DEMO_MODE === 'true';
  if (isVerifiedInteractiveDemoCall) {
    const validated = assertSafeDemoScriptEnv(env);
    if (projectId !== DEMO_PROJECT_ID || authEmulatorHost !== validated.authEmulatorHost || firestoreEmulatorHost !== validated.firestoreEmulatorHost) {
      throw new Error('DEMO ISOLATION ERROR: Reset target mismatch in interactive demo mode.');
    }
  } else {
    if (env.NODE_ENV !== 'test' || env.SANGAM_TEST_EMULATOR_MODE !== 'true') {
      throw new Error('DEMO ISOLATION ERROR: resetDemoDatasetForTargets requires verified demo mode via resetDemoData() or isolated test mode.');
    }
    if (!projectId || projectId === DEMO_PROJECT_ID || projectId === 'sangam-30ac8' || projectId === 'sangam-30ac8-test') {
      throw new Error(`TEST ISOLATION ERROR: Refusing reset for forbidden project '${projectId || '(empty)'}'.`);
    }
    if (authEmulatorHost !== '127.0.0.1:19099' || firestoreEmulatorHost !== '127.0.0.1:18080') {
      throw new Error(`TEST ISOLATION ERROR: Refusing reset outside isolated test ports 19099/18080 (got '${authEmulatorHost}' / '${firestoreEmulatorHost}').`);
    }
    if (allowDefaultExportDelete || path.resolve(mockDriveRoot) === path.resolve(DEFAULT_MOCK_DRIVE_ROOT)) {
      throw new Error('TEST ISOLATION ERROR: Refusing to touch interactive .emulator-data in test mode.');
    }
  }

  // 1. Clear ONLY the specified project's Auth Emulator accounts
  const authClearUrl = `http://${authEmulatorHost}/emulator/v1/projects/${projectId}/accounts`;
  const authRes = await fetchImpl(authClearUrl, { method: 'DELETE' });
  if (!authRes.ok) {
    throw new Error(`DEMO RESET ERROR: Failed to clear Auth Emulator accounts (HTTP ${authRes.status}).`);
  }

  // 2. Clear ONLY the specified project's Firestore Emulator documents
  const fsClearUrl = `http://${firestoreEmulatorHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`;
  const fsRes = await fetchImpl(fsClearUrl, { method: 'DELETE' });
  if (!fsRes.ok) {
    throw new Error(`DEMO RESET ERROR: Failed to clear Firestore Emulator documents (HTTP ${fsRes.status}).`);
  }

  // 3. Clear ONLY the dedicated Mock Drive sandbox directory (and stale emulator export when using default root in demo mode)
  const drive = new MockGoogleDriveAdapter({ rootDir: mockDriveRoot, env });
  drive.clearAll();
  if (allowDefaultExportDelete && path.resolve(mockDriveRoot) === path.resolve(DEFAULT_MOCK_DRIVE_ROOT) && fs.existsSync(DEFAULT_EXPORT_DIR)) {
    const resolvedExport = path.resolve(DEFAULT_EXPORT_DIR);
    if (resolvedExport.startsWith(DEFAULT_EMULATOR_DATA_DIR + path.sep)) {
      fs.rmSync(resolvedExport, { recursive: true, force: true });
    }
  }

  // 4. Re-seed clean synthetic baseline using the exact same single-source core
  const seedResult = isVerifiedInteractiveDemoCall
    ? await seedDemoData({ env, now, mockDriveRoot, fetchImpl })
    : await seedDemoDatasetIntoTargets({ auth, db, projectId, env, now, mockDriveRoot });

  return {
    reset: true,
    projectId,
    seedResult
  };
}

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

  return await resetDemoDatasetForTargets({
    projectId: DEMO_PROJECT_ID,
    authEmulatorHost: validated.authEmulatorHost,
    firestoreEmulatorHost: validated.firestoreEmulatorHost,
    env,
    now,
    mockDriveRoot,
    fetchImpl,
    allowDefaultExportDelete: true
  });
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
