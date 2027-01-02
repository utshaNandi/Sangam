import './helpers/offlineEnv.mjs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

process.env.NODE_ENV = 'test';
process.env.TEST_MODE = 'true';

const { GoogleDriveService } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');

function makeSpyDb(seed = {}) {
  const queries = [];
  const fullScans = [];
  const colData = (name) => seed[name] || {};
  const makeQuery = (name, filters = []) => ({
    where: (f, o, v) => makeQuery(name, [...filters, { f, o, v }]),
    async get() {
      queries.push({ col: name, filters });
      const entries = Object.entries(colData(name)).filter(([, d]) =>
        filters.every(({ f, o, v }) => (o === '==' ? d[f] === v : true))
      );
      const docs = entries.map(([id, d]) => ({ id, exists: true, data: () => structuredClone(d) }));
      return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
    }
  });
  return {
    queries,
    fullScans,
    collection(name) {
      return {
        doc: (id) => ({
          id,
          async get() {
            const d = colData(name)[id];
            return { exists: Boolean(d), id, data: () => (d ? structuredClone(d) : undefined) };
          }
        }),
        where: (f, o, v) => makeQuery(name, [{ f, o, v }]),
        async get() {
          fullScans.push(name);
          const docs = Object.entries(colData(name)).map(([id, d]) => ({ id, exists: true, data: () => structuredClone(d) }));
          return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
        }
      };
    }
  };
}

describe('Batch 10.5 â€” FD-013 Scoped Queries, 7f3971c History, Indexes & Rules', () => {
  it('10.5.1 FD-013 faculty & student getAssignmentsForUser NEVER run full collection.get()', async () => {
    const db = makeSpyDb({
      users: {
        fac_1: { uid: 'fac_1', role: 'faculty', status: 'active', institution: 'INST_A', email: 'f1@a.edu' },
        stu_1: { uid: 'stu_1', role: 'student', status: 'active', institution: 'INST_A', department: 'CSE', year: '2nd', section: 'A', email: 's1@a.edu' }
      },
      authorized_staff: { 'f1@a.edu': { email: 'f1@a.edu', role: 'faculty', authorized: true } },
      assignments: {
        a1: { title: 'Mine', teacherUid: 'fac_1', institution: 'INST_A', department: 'CSE', year: '2nd', section: 'A' },
        a2: { title: 'OtherFac', teacherUid: 'fac_2', institution: 'INST_A', department: 'CSE', year: '2nd', section: 'A' },
        a3: { title: 'OtherInst', teacherUid: 'fac_1', institution: 'INST_B', department: 'CSE', year: '2nd', section: 'A' }
      }
    });
    const svc = new GoogleDriveService({ customDb: db });
    const facList = await svc.getAssignmentsForUser('fac_1');
    assert.equal(facList.length, 1);
    assert.equal(facList[0].id, 'a1');
    assert.equal(db.fullScans.length, 0, 'MUST NOT perform full assignments scan');
    assert.ok(db.queries.some((q) => q.col === 'assignments' && q.filters.some((f) => f.f === 'institution' && f.v === 'INST_A') && q.filters.some((f) => f.f === 'teacherUid' && f.v === 'fac_1')));

    db.queries.length = 0;
    const stuList = await svc.getAssignmentsForUser('stu_1');
    assert.equal(stuList.length, 2);
    assert.equal(db.fullScans.length, 0);
    assert.ok(db.queries.some((q) => q.col === 'assignments' && q.filters.some((f) => f.f === 'institution' && f.v === 'INST_A')));
  });

  it('10.5.2 7f3971c getStudentStudyMaterialHistory filters status==unavailable at Firestore layer', async () => {
    const db = makeSpyDb({
      users: {
        stu_1: { uid: 'stu_1', role: 'student', status: 'active', institution: 'INST_A', department: 'CSE', year: '2nd', section: 'A', email: 's1@a.edu' }
      },
      study_materials: {
        m1: { title: 'Active', institution: 'INST_A', department: 'CSE', year: '2nd', section: 'A', isYearWide: true, status: 'active', isPublished: true },
        m2: { title: 'Gone', institution: 'INST_A', department: 'CSE', year: '2nd', section: 'A', isYearWide: true, status: 'unavailable', availabilityStatus: 'deleted', isPublished: false }
      }
    });
    const sms = new StudyMaterialService();
    sms.setTestDb(db);
    const out = await sms.getStudentStudyMaterialHistory({ callerUid: 'stu_1' });
    assert.equal(out.length, 1);
    assert.equal(out[0].id, 'm2');
    const q = db.queries.find((x) => x.col === 'study_materials');
    assert.ok(q && q.filters.some((f) => f.f === 'status' && f.v === 'unavailable'));
    assert.ok(q.filters.some((f) => f.f === 'institution' && f.v === 'INST_A'));
  });

  it('10.5.3 firestore.indexes.json valid & registered in firebase.json', () => {
    const idx = JSON.parse(fs.readFileSync('firestore.indexes.json', 'utf8'));
    assert.ok(Array.isArray(idx.indexes) && idx.indexes.length >= 6);
    assert.ok(idx.indexes.some((i) => i.collectionGroup === 'assignments'));
    assert.ok(idx.indexes.some((i) => i.collectionGroup === 'study_materials'));
    assert.ok(idx.indexes.some((i) => i.collectionGroup === 'private_submission_file_refs'));
    const fb = JSON.parse(fs.readFileSync('firebase.json', 'utf8'));
    assert.equal(fb.firestore.indexes, 'firestore.indexes.json');
  });

  it('10.5.4 firestore.rules explicitly locks private_submission_file_refs', () => {
    const rules = fs.readFileSync('firestore.rules', 'utf8');
    assert.match(rules, /match \/private_submission_file_refs\/\{refId\}\s*\{\s*allow read, write: if false;\s*\}/);
  });
});
