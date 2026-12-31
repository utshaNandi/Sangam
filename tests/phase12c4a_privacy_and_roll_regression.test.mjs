import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { resolveCanonicalRollNumber } from '../server/services/googleDriveService.js';
import { buildDemoDataset, DEMO_ACCOUNTS } from '../scripts/fixtures/demoAcademicData.mjs';

function makePrivacyDb({ role = 'director', privateRefIds = [], currentSubFileIds = [], historicalSubFileIds = [] } = {}) {
  return {
    collection(col) {
      if (col === 'users') {
        return {
          doc(uid) {
            return {
              async get() {
                return {
                  exists: true,
                  data: () => ({ uid, role, status: 'active', institution: 'INST_A', email: `${uid}@inst.edu` })
                };
              }
            };
          }
        };
      }
      if (col === 'authorized_staff') {
        return {
          doc(email) {
            return {
              async get() {
                return { exists: true, data: () => ({ email, role, active: true, institution: 'INST_A' }) };
              }
            };
          }
        };
      }
      if (col === 'private_submission_file_refs') {
        return {
          doc(id) {
            return {
              async get() {
                return { exists: privateRefIds.includes(id), data: () => ({ fileId: id, status: 'active' }) };
              }
            };
          }
        };
      }
      if (col === 'submissions') {
        return {
          where(field, op, val) {
            return {
              async get() {
                const matched =
                  (field === 'driveFileId' && op === '==' && currentSubFileIds.includes(val)) ||
                  (field === 'historicalDriveFileIds' && op === 'array-contains' && historicalSubFileIds.includes(val));
                return matched
                  ? { empty: false, docs: [{ id: 'sub-1', data: () => ({}) }] }
                  : { empty: true, docs: [] };
              }
            };
          }
        };
      }
      return {
        doc: () => ({ async get() { return { exists: false }; } }),
        where: () => ({ async get() { return { empty: true, docs: [] }; } })
      };
    }
  };
}

test('12C4A-1: getDriveFile blocks current & historical private submission files with 403 BEFORE Drive connection check or provider calls', async () => {
  let providerCalls = 0;
  const mockDriveService = {
    async getIntegration() {
      providerCalls++;
      return null; // Disconnected — previously returned 424 instead of 403!
    },
    async getOrCreateCourseworkFolder() {
      providerCalls++;
      throw new Error('Must NOT call provider for private submission file');
    },
    async getValidAccessToken() {
      providerCalls++;
      throw new Error('Must NOT refresh tokens for private submission file');
    }
  };

  for (const [label, dbOpts, fileId] of [
    ['director + private_submission_file_refs (historical v1)', { role: 'director', privateRefIds: ['hist-v1'] }, 'hist-v1'],
    ['director + current submission driveFileId', { role: 'director', currentSubFileIds: ['curr-v2'] }, 'curr-v2'],
    ['faculty + historicalDriveFileIds', { role: 'faculty', historicalSubFileIds: ['hist-v1-legacy'] }, 'hist-v1-legacy']
  ]) {
    providerCalls = 0;
    const db = makePrivacyDb(dbOpts);
    const svc = new StudyMaterialService();
    svc.setTestDb(db);
    svc.setCustomDriveService(mockDriveService);
    await assert.rejects(
      () => svc.getDriveFile({ callerUid: 'caller-1', fileId }),
      (err) => err?.statusCode === 403 && err?.code === 'PRIVATE_SUBMISSION_FORBIDDEN',
      `Failed case: ${label}`
    );
    assert.equal(providerCalls, 0, `Provider must not be called for ${label}`);
  }
});

test('12C4A-2: Demo student profiles obey firestore.rules isValidUserSchema and seeded submissions match canonical emails & roll', () => {
  const ALLOWED_USER_FIELDS = new Set(['uid', 'name', 'email', 'role', 'status', 'createdAt', 'department', 'section', 'institution', 'year']);
  const ds = buildDemoDataset(new Date());
  const usersByUid = new Map(ds.collections.users.map((u) => [u.id, u.data]));
  const acctsByUid = new Map(DEMO_ACCOUNTS.map((a) => [a.uid, a]));

  for (const acct of DEMO_ACCOUNTS.filter((a) => a.role === 'student')) {
    const user = usersByUid.get(acct.uid);
    assert.ok(user, `Missing user doc for ${acct.uid}`);
    for (const key of Object.keys(user)) {
      assert.ok(ALLOWED_USER_FIELDS.has(key), `Unexpected field '${key}' on users/${acct.uid}`);
    }
    assert.equal(resolveCanonicalRollNumber(user), '', 'No fabricated roll number expected on users doc');
  }

  for (const sub of ds.collections.submissions) {
    const acct = acctsByUid.get(sub.data.studentUid);
    assert.ok(acct, `Missing DEMO_ACCOUNTS entry for ${sub.data.studentUid}`);
    assert.equal(sub.data.studentEmail, acct.email, `Submission ${sub.id} email mismatch: ${sub.data.studentEmail} vs ${acct.email}`);
    const user = usersByUid.get(sub.data.studentUid);
    assert.equal(sub.data.studentRoll, resolveCanonicalRollNumber(user), `Submission ${sub.id} roll mismatch`);
  }
});
