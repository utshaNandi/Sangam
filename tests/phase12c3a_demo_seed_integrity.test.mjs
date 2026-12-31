import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { seedDemoDatasetIntoTargets } from '../scripts/seed_demo_data.mjs';
import { MockGoogleDriveAdapter } from '../scripts/demo_drive_adapter.mjs';
import { buildDemoDataset } from '../scripts/fixtures/demoAcademicData.mjs';
import { atomicSwapExportDirectory } from '../scripts/dev_frontend.mjs';

function makeMockAuthAndDb() {
  const users = new Map();
  const docs = new Map();
  const auth = {
    async getUser(uid) {
      if (!users.has(uid)) {
        const err = new Error('not found');
        err.code = 'auth/user-not-found';
        throw err;
      }
      return users.get(uid);
    },
    async createUser(payload) {
      users.set(payload.uid, payload);
      return payload;
    }
  };
  const db = {
    collection(col) {
      return {
        doc(id) {
          const key = `${col}/${id}`;
          return {
            async get() {
              return { exists: docs.has(key), data: () => docs.get(key) };
            },
            async set(val) {
              docs.set(key, structuredClone(val));
            }
          };
        }
      };
    }
  };
  return { auth, db, docs };
}

test('12C3A-1: Seeded connected-faculty submissions have valid Mock Drive PDFs, Drive-OFF stays disconnected, and re-seed never overwrites custom uploads', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-12c3a-seed-'));
  const testEnv = {
    NODE_ENV: 'test',
    SANGAM_DEMO_MODE: 'true',
    FIREBASE_PROJECT_ID: 'demo-sangam-local',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
  };
  try {
    const { auth, db } = makeMockAuthAndDb();
    const first = await seedDemoDatasetIntoTargets({
      auth,
      db,
      projectId: 'demo-sangam-local',
      env: testEnv,
      mockDriveRoot: tmpRoot
    });

    const ds = buildDemoDataset(new Date());
    const fac1Subs = ds.collections.submissions.filter((s) => s.data.teacherUid === 'demo-fac-001');
    assert.equal(fac1Subs.length, 5, 'Expected 5 seeded submissions for demo-fac-001');
    assert.equal(first.mockDrive.submissionsCreated, 5);

    const drive = new MockGoogleDriveAdapter({ rootDir: tmpRoot, env: testEnv });
    assert.equal(drive.getStatus('demo-fac-001').connected, true);
    assert.equal(drive.getStatus('demo-fac-002').connected, false, 'demo-fac-002 must remain Drive OFF by design');

    for (const sub of fac1Subs) {
      const dl = drive.downloadFile('demo-fac-001', sub.data.driveFileId);
      assert.ok(Buffer.isBuffer(dl.buffer) && dl.buffer.length > 0, `Missing buffer for ${sub.data.driveFileId}`);
      assert.equal(dl.buffer.subarray(0, 5).toString('utf8'), '%PDF-', `Invalid PDF magic for ${sub.data.driveFileId}`);
    }

    // Overwrite one seeded submission file with custom bytes and verify re-seed is idempotent & preserves it
    const targetSub = fac1Subs[0];
    const customPdf = Buffer.from('%PDF-1.4\n% Custom uploaded content — must NEVER be overwritten\n%%EOF');
    drive.uploadFile('demo-fac-001', {
      fileId: targetSub.data.driveFileId,
      fileName: 'custom_upload.pdf',
      mimeType: 'application/pdf',
      buffer: customPdf,
      folderId: 'mock_folder_demo_submissions'
    });

    const second = await seedDemoDatasetIntoTargets({
      auth,
      db,
      projectId: 'demo-sangam-local',
      env: testEnv,
      mockDriveRoot: tmpRoot
    });
    assert.equal(second.mockDrive.submissionsCreated, 0);
    assert.equal(second.mockDrive.submissionsSkipped, 5);
    const preserved = drive.downloadFile('demo-fac-001', targetSub.data.driveFileId);
    assert.deepEqual(preserved.buffer, customPdf, 'Re-seed must never overwrite existing valid uploaded file');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('12C3A-2: atomicSwapExportDirectory preserves last known-good snapshot when staged export is incomplete', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-12c3a-swap-'));
  try {
    const target = path.join(tmpRoot, 'firebase-export');
    const badStaged = path.join(tmpRoot, 'staged-bad');
    fs.mkdirSync(path.join(target, 'auth_export'), { recursive: true });
    fs.mkdirSync(path.join(target, 'firestore_export'), { recursive: true });
    fs.writeFileSync(path.join(target, 'firebase-export-metadata.json'), JSON.stringify({
      auth: { path: 'auth_export' },
      firestore: { path: 'firestore_export' }
    }));
    fs.writeFileSync(path.join(target, 'auth_export', 'accounts.json'), '{"users":[{"localId":"keep-me"}]}');
    fs.writeFileSync(path.join(target, 'firestore_export', 'firestore_export.overall_export_metadata'), 'GOOD');

    fs.mkdirSync(badStaged, { recursive: true });
    fs.writeFileSync(path.join(badStaged, 'firebase-export-metadata.json'), JSON.stringify({
      auth: { path: 'auth_export' },
      firestore: { path: 'firestore_export' }
    }));
    // Intentionally omit accounts.json & firestore metadata!

    assert.throws(
      () => atomicSwapExportDirectory(badStaged, target),
      /incomplete snapshot/i
    );
    assert.equal(
      fs.readFileSync(path.join(target, 'firestore_export', 'firestore_export.overall_export_metadata'), 'utf8'),
      'GOOD'
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
