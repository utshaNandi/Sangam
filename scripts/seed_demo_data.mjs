/**
 * Idempotent Local Emulator Seeder for Sangam Frontend Demo Mode (`demo-sangam-local`).
 *
 * SAFETY:
 * - Strictly requires `SANGAM_DEMO_MODE=true`, `FIREBASE_PROJECT_ID=demo-sangam-local`,
 *   `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099`, and `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080`.
 * - Rejects production environments, remote hosts, ADC, and all real credentials.
 * - Verifies BOTH local emulators are actually reachable BEFORE any write.
 * - NEVER loads `.env` or `.env.local`.
 * - Idempotent: preserves existing developer edits during normal startup.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEMO_PROJECT_ID,
  assertValidDemoBackendConfig,
  getAdminAuth,
  getAdminFirestore
} from '../server/config/firebaseAdmin.js';
import { DEMO_ACCOUNTS, buildDemoDataset } from './fixtures/demoAcademicData.mjs';
import { MockGoogleDriveAdapter, DEFAULT_MOCK_DRIVE_ROOT } from './demo_drive_adapter.mjs';

export const REQUIRED_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
export const REQUIRED_FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

/**
 * Strictly validates environment variables before any demo seed or reset operation.
 */
export function assertSafeDemoScriptEnv(env = process.env) {
  const validated = assertValidDemoBackendConfig(env);
  if (validated.projectId !== DEMO_PROJECT_ID) {
    throw new Error(`DEMO ISOLATION ERROR: Expected project '${DEMO_PROJECT_ID}'.`);
  }
  if (validated.authEmulatorHost !== REQUIRED_AUTH_EMULATOR_HOST) {
    throw new Error(
      `DEMO ISOLATION ERROR: Auth emulator must be '${REQUIRED_AUTH_EMULATOR_HOST}' (got '${validated.authEmulatorHost}').`
    );
  }
  if (validated.firestoreEmulatorHost !== REQUIRED_FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      `DEMO ISOLATION ERROR: Firestore emulator must be '${REQUIRED_FIRESTORE_EMULATOR_HOST}' (got '${validated.firestoreEmulatorHost}').`
    );
  }
  return validated;
}

async function probeHttpReachable(url, label, fetchImpl = globalThis.fetch, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: controller.signal });
    if (!res || !res.ok) {
      throw new Error(`HTTP ${res?.status ?? 'unknown'}`);
    }
  } catch (err) {
    throw new Error(
      `DEMO ISOLATION ERROR: ${label} is not reachable at ${url} (${err?.message || 'connection failed'}). Aborting without writing.`
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Confirms both local Auth Emulator and Firestore Emulator respond on loopback before writing.
 */
export async function verifyEmulatorsReachable(validated, fetchImpl = globalThis.fetch) {
  await probeHttpReachable(
    `http://${validated.authEmulatorHost}/`,
    'Firebase Auth Emulator',
    fetchImpl
  );
  await probeHttpReachable(
    `http://${validated.firestoreEmulatorHost}/`,
    'Cloud Firestore Emulator',
    fetchImpl
  );
}

/**
 * Shared single-source seeding core executed by BOTH:
 * - `seedDemoData()` (interactive demo, strictly guarded by `assertSafeDemoScriptEnv`)
 * - Isolated automated test verification (strictly requires `NODE_ENV=test`,
 *   `SANGAM_TEST_EMULATOR_MODE=true`, non-demo/non-prod project, and temp Mock Drive root).
 *
 * There is NO override flag permitting direct calls against `demo-sangam-local`
 * or `.emulator-data` in test mode.
 */
export async function seedDemoDatasetIntoTargets({
  auth,
  db,
  projectId,
  env = process.env,
  now = new Date(),
  mockDriveRoot = DEFAULT_MOCK_DRIVE_ROOT
}) {
  const isVerifiedInteractiveDemoCall = env.SANGAM_DEMO_MODE === 'true';
  if (isVerifiedInteractiveDemoCall) {
    assertSafeDemoScriptEnv(env);
  } else {
    if (env.NODE_ENV !== 'test' || env.SANGAM_TEST_EMULATOR_MODE !== 'true') {
      throw new Error('DEMO ISOLATION ERROR: seedDemoDatasetIntoTargets requires either verified demo mode via seedDemoData() or isolated test mode.');
    }
    if (!projectId || projectId === DEMO_PROJECT_ID || projectId === 'sangam-30ac8') {
      throw new Error(`TEST ISOLATION ERROR: Refusing direct test seed for project '${projectId || '(empty)'}'.`);
    }
    if (path.resolve(mockDriveRoot) === path.resolve(DEFAULT_MOCK_DRIVE_ROOT)) {
      throw new Error('TEST ISOLATION ERROR: Refusing to seed interactive .emulator-data/mock-drive in test mode.');
    }
  }

  const { collections, summary: datasetTotals } = buildDemoDataset({ now });

  // 1. Seed Auth accounts (idempotent)
  let authCreated = 0;
  let authSkipped = 0;
  for (const acct of DEMO_ACCOUNTS) {
    try {
      await auth.getUser(acct.uid);
      authSkipped++;
    } catch (err) {
      if (err?.code === 'auth/user-not-found') {
        await auth.createUser({
          uid: acct.uid,
          email: acct.email,
          password: acct.password,
          displayName: acct.name,
          emailVerified: true
        });
        authCreated++;
      } else {
        throw err;
      }
    }
  }

  // 2. Seed Firestore collections (idempotent — preserves developer modifications)
  const collectionStats = {};
  let docsCreated = 0;
  let docsSkipped = 0;

  for (const [collName, docs] of Object.entries(collections)) {
    let created = 0;
    let skipped = 0;
    for (const item of docs) {
      const ref = db.collection(collName).doc(item.id);
      const snap = await ref.get();
      if (snap.exists) {
        skipped++;
      } else {
        await ref.set(item.data);
        created++;
      }
    }
    collectionStats[collName] = { created, skipped, total: docs.length };
    docsCreated += created;
    docsSkipped += skipped;
  }

  // 3. Seed offline Mock Drive connection, folders & sample PDFs (idempotent)
  const drive = new MockGoogleDriveAdapter({ rootDir: mockDriveRoot, env });
  const fac1Status = drive.getStatus('demo-fac-001');
  if (!fac1Status.connected) {
    drive.connect('demo-fac-001', {
      accountEmail: 'ananya.demo@sangam-demo.example.edu',
      accountName: 'Prof. Ananya Demo (Mock Drive)'
    });
  }
  drive.createFolder('demo-fac-001', '[CS201] Data Structures & Algorithms', { folderId: 'mock_folder_cs201' });
  drive.createFolder('demo-fac-001', '[CS202] Database Management Systems', { folderId: 'mock_folder_cs202' });

  let driveFilesCreated = 0;
  let driveFilesSkipped = 0;
  const sampleFiles = [
    { fileId: 'mock_file_asg_cs2a_001', fileName: 'DSA_Problem_Set_1.pdf', folderId: 'mock_folder_cs201', description: 'Synthetic assignment PDF' },
    { fileId: 'mock_file_asg_cs2b_002', fileName: 'DSA_Graph_Traversal_Lab.pdf', folderId: 'mock_folder_cs201', description: 'Synthetic lab PDF' },
    { fileId: 'mock_file_asg_cs2a_003', fileName: 'DBMS_ER_Worksheet.pdf', folderId: 'mock_folder_cs202', description: 'Synthetic closed assignment PDF' },
    { fileId: 'mock_file_mat_cs201_001', fileName: 'DSA_Unit1_Trees_Notes.pdf', folderId: 'mock_folder_cs201', description: 'Synthetic year-wide notes' },
    { fileId: 'mock_file_mat_cs201_002', fileName: 'DSA_SecA_Practice_Problems.pdf', folderId: 'mock_folder_cs201', description: 'Synthetic section practice sheet' },
    { fileId: 'mock_file_mat_cs202_003', fileName: 'DBMS_Normalization_Guide.pdf', folderId: 'mock_folder_cs202', description: 'Synthetic DBMS notes' },
    { fileId: 'mock_file_mat_cs201_004', fileName: 'DSA_Draft_Solutions.pdf', folderId: 'mock_folder_cs201', description: 'Synthetic draft solutions' }
  ];
  for (const sf of sampleFiles) {
    const res = drive.seedSamplePdf('demo-fac-001', sf);
    if (res.created) driveFilesCreated++;
    else driveFilesSkipped++;
  }

  // 4. Seed synthetic PDFs for connected-faculty submissions (idempotent; never overwrites existing uploads).
  // Intentionally preserves demo-fac-002 as Drive OFF (disconnected) by design.
  let submissionsCreated = 0;
  let submissionsSkipped = 0;
  const connectedSubmissions = (collections.submissions || []).filter(
    (s) => s?.data?.teacherUid === 'demo-fac-001' && typeof s?.data?.driveFileId === 'string' && s.data.driveFileId.trim()
  );
  if (connectedSubmissions.length > 0) {
    drive.createFolder('demo-fac-001', 'Student Submissions (Seeded)', {
      folderId: 'mock_folder_demo_submissions',
      appProperties: {
        sangamRole: 'private_student_submissions',
        sangamCategory: 'student_submission'
      }
    });
    for (const sub of connectedSubmissions) {
      const res = drive.seedSamplePdf('demo-fac-001', {
        fileId: sub.data.driveFileId,
        fileName: sub.data.originalFileName || sub.data.fileName || `${sub.id}.pdf`,
        folderId: 'mock_folder_demo_submissions',
        description: `Synthetic seeded student submission for ${sub.data.assignmentId}`
      });
      if (res.created) submissionsCreated++;
      else submissionsSkipped++;
    }
  }

  return {
    projectId,
    auth: { created: authCreated, skipped: authSkipped, total: DEMO_ACCOUNTS.length },
    firestore: { created: docsCreated, skipped: docsSkipped, collections: collectionStats, datasetTotals },
    mockDrive: {
      filesCreated: driveFilesCreated,
      filesSkipped: driveFilesSkipped,
      total: sampleFiles.length,
      submissionsCreated,
      submissionsSkipped,
      submissionsTotal: connectedSubmissions.length
    }
  };
}

/**
 * Idempotently seeds Auth accounts, Firestore synthetic records, and Mock Drive sample PDFs.
 * Existing accounts/documents/files are preserved unchanged.
 */
export async function seedDemoData({
  env = process.env,
  now = new Date(),
  mockDriveRoot = DEFAULT_MOCK_DRIVE_ROOT,
  fetchImpl = globalThis.fetch
} = {}) {
  const validated = assertSafeDemoScriptEnv(env);
  await verifyEmulatorsReachable(validated, fetchImpl);

  const auth = getAdminAuth();
  const db = getAdminFirestore();
  return await seedDemoDatasetIntoTargets({
    auth,
    db,
    projectId: validated.projectId,
    env,
    now,
    mockDriveRoot
  });
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  seedDemoData()
    .then((result) => {
      console.log(`[DemoSeed] Completed for '${result.projectId}':`);
      console.log(`  Auth users:      ${result.auth.created} created, ${result.auth.skipped} preserved (total ${result.auth.total})`);
      console.log(`  Firestore docs:  ${result.firestore.created} created, ${result.firestore.skipped} preserved`);
      console.log(`  Mock Drive PDFs: ${result.mockDrive.filesCreated} created, ${result.mockDrive.filesSkipped} preserved`);
      console.log(`  Seeded Sub PDFs: ${result.mockDrive.submissionsCreated} created, ${result.mockDrive.submissionsSkipped} preserved`);
    })
    .catch((err) => {
      console.error(`[DemoSeed] FAILED: ${err.message}`);
      process.exit(1);
    });
}
