/**
 * Phase 3B-2B-1 (Batch 3) — Firestore Faculty Allocation Authorization Rules Tests
 *
 * Evaluates actual Cloud Firestore Security Rules through client SDK contexts against
 * the isolated disposable test emulator (`demo-sangam-test`, `127.0.0.1:18080`).
 *
 * `withSecurityRulesDisabled` is used EXCLUSIVELY for synthetic test fixture setup
 * and post-denial state assertions — NEVER as evidence of Security Rules enforcement.
 *
 * Run via:
 *   npm run test:emulators
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  writeBatch,
  Timestamp
} from 'firebase/firestore';

import {
  TEST_EMULATOR_PROJECT_ID,
  TEST_FIRESTORE_EMULATOR_PORT,
  configureIsolatedTestEmulatorEnv
} from './helpers/emulatorTestSafety.mjs';

import {
  createTeacherAllocation,
  deleteTeacherAllocation
} from '../src/services/attendanceService.js';

const TEST_EMU = configureIsolatedTestEmulatorEnv({
  projectId: TEST_EMULATOR_PROJECT_ID,
  requireAuth: false
});

const rulesPath = path.resolve('firestore.rules');
const rules = fs.readFileSync(rulesPath, 'utf8');

const testEnv = await initializeTestEnvironment({
  projectId: TEST_EMU.projectId,
  firestore: {
    rules,
    host: '127.0.0.1',
    port: TEST_FIRESTORE_EMULATOR_PORT
  }
});

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.stack || err.message}`);
  }
}

const INST = 'UEMK';
const OTHER_INST = 'OTHER_UNI';
const NOW_ISO = '2026-12-27T09:00:00.000Z';

function baseAlloc(teacherUid, overrides = {}) {
  return {
    teacherUid,
    institution: INST,
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec A',
    authorized: true,
    createdAt: NOW_ISO,
    ...overrides
  };
}

function canonicalId(a) {
  return `${a.teacherUid}_${a.department}_${a.year}_${a.section}`;
}

function legacyId(a) {
  return `${a.teacherUid}_${a.year}_${a.section}`;
}

async function seedFixtures() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await testEnv.clearFirestore();
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();

    // --- Directors ---
    await setDoc(doc(db, 'authorized_staff', 'dir.active@3b2b1-b3.example.edu'), { role: 'director', authorized: true });
    await setDoc(doc(db, 'users', 'dir_active'), {
      uid: 'dir_active', email: 'dir.active@3b2b1-b3.example.edu', name: 'Active Director',
      role: 'director', status: 'active', institution: INST, createdAt: NOW_ISO
    });

    await setDoc(doc(db, 'authorized_staff', 'dir.other@3b2b1-b3.example.edu'), { role: 'director', authorized: true });
    await setDoc(doc(db, 'users', 'dir_other'), {
      uid: 'dir_other', email: 'dir.other@3b2b1-b3.example.edu', name: 'Other Inst Director',
      role: 'director', status: 'active', institution: OTHER_INST, createdAt: NOW_ISO
    });

    // Unwhitelisted Director
    await setDoc(doc(db, 'users', 'dir_unwhitelisted'), {
      uid: 'dir_unwhitelisted', email: 'dir.nowl@3b2b1-b3.example.edu', name: 'No Whitelist Director',
      role: 'director', status: 'active', institution: INST, createdAt: NOW_ISO
    });

    // Director with authorized: false in whitelist
    await setDoc(doc(db, 'authorized_staff', 'dir.wlrev@3b2b1-b3.example.edu'), { role: 'director', authorized: false });
    await setDoc(doc(db, 'users', 'dir_wl_revoked'), {
      uid: 'dir_wl_revoked', email: 'dir.wlrev@3b2b1-b3.example.edu', name: 'Whitelist Revoked Director',
      role: 'director', status: 'active', institution: INST, createdAt: NOW_ISO
    });

    // Director with faculty-only whitelist
    await setDoc(doc(db, 'authorized_staff', 'dir.facwl@3b2b1-b3.example.edu'), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'users', 'dir_fac_wl'), {
      uid: 'dir_fac_wl', email: 'dir.facwl@3b2b1-b3.example.edu', name: 'Faculty WL Director',
      role: 'director', status: 'active', institution: INST, createdAt: NOW_ISO
    });

    // Inactive / pending / disqualified Directors
    for (const [uid, extra] of [
      ['dir_pending', { status: 'pending_approval' }],
      ['dir_inactive', { status: 'inactive' }],
      ['dir_revoked_flag', { status: 'active', revoked: true }],
      ['dir_suspended_flag', { status: 'active', suspended: true }],
      ['dir_revoked_at', { status: 'active', revokedAt: NOW_ISO }],
      ['dir_no_inst', { status: 'active', institution: '   ' }]
    ]) {
      const email = `${uid}@3b2b1-b3.example.edu`;
      await setDoc(doc(db, 'authorized_staff', email), { role: 'director', authorized: true });
      await setDoc(doc(db, 'users', uid), {
        uid, email, name: uid, role: 'director', institution: INST, createdAt: NOW_ISO, ...extra
      });
    }

    // --- Eligible Faculty ---
    await setDoc(doc(db, 'authorized_staff', 'fac.active@3b2b1-b3.example.edu'), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'users', 'fac_active'), {
      uid: 'fac_active', email: 'fac.active@3b2b1-b3.example.edu', name: 'Active Faculty',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: INST, createdAt: NOW_ISO
    });

    // Eligible Faculty #2 via authorized_roles (mixed-case email on profile)
    await setDoc(doc(db, 'authorized_roles', 'fac.roles@3b2b1-b3.example.edu'), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'users', 'fac_roles_upper'), {
      uid: 'fac_roles_upper', email: 'Fac.Roles@3b2b1-b3.example.edu', name: 'Roles Faculty',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: INST, createdAt: NOW_ISO
    });

    // Eligible Faculty #3 using legacy authorized_staff entry without explicit role (authorized: true)
    await setDoc(doc(db, 'authorized_staff', 'fac.wlfallback@3b2b1-b3.example.edu'), { authorized: true });
    await setDoc(doc(db, 'users', 'fac_wl_fallback'), {
      uid: 'fac_wl_fallback', email: 'fac.wlfallback@3b2b1-b3.example.edu', name: 'Fallback WL Faculty',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: INST, createdAt: NOW_ISO
    });

    // --- Ineligible Faculty Statuses & Flags ---
    for (const [uid, extra] of [
      ['fac_pending', { status: 'pending_approval' }],
      ['fac_inactive', { status: 'inactive' }],
      ['fac_disabled', { status: 'disabled' }],
      ['fac_suspended', { status: 'suspended' }],
      ['fac_revoked', { status: 'revoked' }],
      ['fac_deleted', { status: 'deleted' }],
      ['fac_unknown_status', { status: 'archived' }],
      ['fac_flag_revoked', { status: 'active', revoked: true }],
      ['fac_flag_deleted', { status: 'active', deleted: true }],
      ['fac_flag_inactive', { status: 'active', inactive: true }],
      ['fac_flag_suspended', { status: 'active', suspended: true }],
      ['fac_flag_disabled', { status: 'active', disabled: true }],
      ['fac_flag_revoked_at_str', { status: 'active', revokedAt: NOW_ISO }],
      ['fac_flag_revoked_at_ts', { status: 'active', revokedAt: Timestamp.fromDate(new Date(NOW_ISO)) }],
      ['fac_flag_deleted_at_str', { status: 'active', deletedAt: NOW_ISO }],
      ['fac_flag_uid_mismatch', { status: 'active', uid: 'different_uid_spoof' }]
    ]) {
      const email = `${uid}@3b2b1-b3.example.edu`;
      await setDoc(doc(db, 'authorized_staff', email), { role: 'faculty', authorized: true });
      await setDoc(doc(db, 'users', uid), {
        uid, email, name: uid, role: 'faculty', department: 'Computer Science', institution: INST, createdAt: NOW_ISO, ...extra
      });
    }

    // Faculty with MISSING status field
    await setDoc(doc(db, 'authorized_staff', 'fac.nostatus@3b2b1-b3.example.edu'), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'users', 'fac_no_status'), {
      uid: 'fac_no_status', email: 'fac.nostatus@3b2b1-b3.example.edu', name: 'No Status Faculty',
      role: 'faculty', department: 'Computer Science', institution: INST, createdAt: NOW_ISO
    });

    // Wrong-role targets (even if whitelisted!)
    await setDoc(doc(db, 'authorized_staff', 'stu.active@3b2b1-b3.example.edu'), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'users', 'stu_active'), {
      uid: 'stu_active', email: 'stu.active@3b2b1-b3.example.edu', name: 'Student',
      role: 'student', status: 'active', department: 'Computer Science', year: '2nd Year', section: 'Sec A',
      institution: INST, createdAt: NOW_ISO
    });

    await setDoc(doc(db, 'authorized_staff', 'target.dir@3b2b1-b3.example.edu'), { role: 'director', authorized: true });
    await setDoc(doc(db, 'users', 'target_director'), {
      uid: 'target_director', email: 'target.dir@3b2b1-b3.example.edu', name: 'Director Target',
      role: 'director', status: 'active', institution: INST, createdAt: NOW_ISO
    });

    await setDoc(doc(db, 'authorized_staff', 'target.teacher@3b2b1-b3.example.edu'), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'users', 'target_teacher_role'), {
      uid: 'target_teacher_role', email: 'target.teacher@3b2b1-b3.example.edu', name: 'Legacy Role String',
      role: 'teacher', status: 'active', institution: INST, createdAt: NOW_ISO
    });

    // Cross-institution / missing-institution / whitespace-institution faculty
    await setDoc(doc(db, 'authorized_staff', 'fac.otherinst@3b2b1-b3.example.edu'), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'users', 'fac_other_inst'), {
      uid: 'fac_other_inst', email: 'fac.otherinst@3b2b1-b3.example.edu', name: 'Other Inst Faculty',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: OTHER_INST, createdAt: NOW_ISO
    });

    await setDoc(doc(db, 'authorized_staff', 'fac.noinst@3b2b1-b3.example.edu'), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'users', 'fac_no_inst'), {
      uid: 'fac_no_inst', email: 'fac.noinst@3b2b1-b3.example.edu', name: 'No Inst Faculty',
      role: 'faculty', status: 'active', department: 'Computer Science', createdAt: NOW_ISO
    });

    await setDoc(doc(db, 'authorized_staff', 'fac.wsinst@3b2b1-b3.example.edu'), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'users', 'fac_ws_inst'), {
      uid: 'fac_ws_inst', email: 'fac.wsinst@3b2b1-b3.example.edu', name: 'WS Inst Faculty',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: '   ', createdAt: NOW_ISO
    });

    // Whitelist edge cases on faculty target
    await setDoc(doc(db, 'users', 'fac_no_wl'), {
      uid: 'fac_no_wl', email: 'fac.nowl@3b2b1-b3.example.edu', name: 'No WL Faculty',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: INST, createdAt: NOW_ISO
    });

    await setDoc(doc(db, 'authorized_staff', 'fac.wlfalse@3b2b1-b3.example.edu'), { role: 'faculty', authorized: false });
    await setDoc(doc(db, 'users', 'fac_wl_false'), {
      uid: 'fac_wl_false', email: 'fac.wlfalse@3b2b1-b3.example.edu', name: 'WL False Faculty',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: INST, createdAt: NOW_ISO
    });

    await setDoc(doc(db, 'authorized_staff', 'fac.wlwrongrole@3b2b1-b3.example.edu'), { role: 'student', authorized: true });
    await setDoc(doc(db, 'users', 'fac_wl_wrong_role'), {
      uid: 'fac_wl_wrong_role', email: 'fac.wlwrongrole@3b2b1-b3.example.edu', name: 'WL Student Role',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: INST, createdAt: NOW_ISO
    });

    await setDoc(doc(db, 'authorized_staff', 'fac.wlempty@3b2b1-b3.example.edu'), {});
    await setDoc(doc(db, 'users', 'fac_wl_empty'), {
      uid: 'fac_wl_empty', email: 'fac.wlempty@3b2b1-b3.example.edu', name: 'WL Empty',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: INST, createdAt: NOW_ISO
    });

    await setDoc(doc(db, 'authorized_staff', 'fac.wldironly@3b2b1-b3.example.edu'), { role: 'director', authorized: true });
    await setDoc(doc(db, 'users', 'fac_wl_dir_only'), {
      uid: 'fac_wl_dir_only', email: 'fac.wldironly@3b2b1-b3.example.edu', name: 'WL Director Only',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: INST, createdAt: NOW_ISO
    });

    // Legacy user profile without redundant `uid` field (eligible)
    await setDoc(doc(db, 'authorized_staff', 'fac.legacyuid@3b2b1-b3.example.edu'), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'users', 'fac_legacy_no_uid_field'), {
      email: 'fac.legacyuid@3b2b1-b3.example.edu', name: 'Legacy No UID Field',
      role: 'faculty', status: 'active', department: 'Computer Science', institution: INST, createdAt: NOW_ISO
    });

    // Pre-seed obsolete / legacy allocations for revocation, reactivation & deletion tests
    await setDoc(doc(db, 'teacher_allocations', 'fac_inactive_Computer Science_2nd Year_Sec A'), baseAlloc('fac_inactive'));
    await setDoc(doc(db, 'teacher_allocations', 'fac_pending_Computer Science_2nd Year_Sec A'), baseAlloc('fac_pending'));
    await setDoc(doc(db, 'teacher_allocations', 'fac_deleted_user_missing_Computer Science_2nd Year_Sec A'), baseAlloc('fac_deleted_user_missing'));
    await setDoc(doc(db, 'teacher_allocations', 'fac_no_wl_Computer Science_2nd Year_Sec A'), baseAlloc('fac_no_wl'));
    // Orphaned legacy 3-part allocation missing `department` field
    await setDoc(doc(db, 'teacher_allocations', 'fac_deleted_user_missing_3rd Year_Sec B'), {
      teacherUid: 'fac_deleted_user_missing',
      institution: INST,
      year: '3rd Year',
      section: 'Sec B',
      authorized: true,
      createdAt: NOW_ISO
    });
    // Revoked allocations for reactivation tests
    await setDoc(doc(db, 'teacher_allocations', 'fac_pending_2nd Year_Sec B'), baseAlloc('fac_pending', { authorized: false }));
    await setDoc(doc(db, 'teacher_allocations', 'fac_active_disqual_status_Computer Science_2nd Year_Sec D'), {
      ...baseAlloc('fac_active', { department: 'Computer Science', section: 'Sec D', authorized: false }),
      status: 'revoked'
    });
    await setDoc(doc(db, 'teacher_allocations', 'fac_active_disqual_flag_Computer Science_2nd Year_Sec E'), {
      ...baseAlloc('fac_active', { department: 'Computer Science', section: 'Sec E', authorized: false }),
      revoked: true
    });
    // Legacy allocation in OTHER_INST
    await setDoc(doc(db, 'teacher_allocations', 'fac_other_inst_Computer Science_2nd Year_Sec A'), baseAlloc('fac_other_inst', { institution: OTHER_INST }));
    // Orphaned allocation missing institution (must stay fail-closed under ADR-3)
    await setDoc(doc(db, 'teacher_allocations', 'fac_deleted_user_missing_4th Year_Sec Z'), {
      teacherUid: 'fac_deleted_user_missing',
      department: 'Computer Science',
      year: '4th Year',
      section: 'Sec Z',
      authorized: true,
      createdAt: NOW_ISO
    });
    // Valid legacy 3-part allocation with department for active faculty (backward compatibility)
    await setDoc(doc(db, 'teacher_allocations', 'fac_active_2nd Year_Sec C'), baseAlloc('fac_active', { section: 'Sec C' }));
    // Extra legacy field doc for revocation safety check
    await setDoc(doc(db, 'teacher_allocations', 'fac_inactive_legacy_extra_3rd Year_Sec C'), {
      teacherUid: 'fac_inactive',
      institution: INST,
      year: '3rd Year',
      section: 'Sec C',
      authorized: true,
      legacyNote: 'kept-unchanged'
    });
  });
}

console.log('\n=== Phase 3B-2B-1 (Batch 3) — Firestore Allocation Rules Tests ===\n');

try {
  await seedFixtures();

  const dirActiveDb = testEnv.authenticatedContext('dir_active', { email: 'dir.active@3b2b1-b3.example.edu' }).firestore();
  const dirOtherDb = testEnv.authenticatedContext('dir_other', { email: 'dir.other@3b2b1-b3.example.edu' }).firestore();
  const facActiveDb = testEnv.authenticatedContext('fac_active', { email: 'fac.active@3b2b1-b3.example.edu' }).firestore();
  const stuActiveDb = testEnv.authenticatedContext('stu_active', { email: 'stu.active@3b2b1-b3.example.edu' }).firestore();
  const unauthDb = testEnv.unauthenticatedContext().firestore();

  // 1. Authorized active Director assigning eligible faculty
  await test('1. Authorized active Director assigns eligible faculty (canonical, authorized_roles, fallback WL, legacy no-uid)', async () => {
    const a1 = baseAlloc('fac_active', { department: 'CSE AI', createdBy: 'dir_active' });
    await assertSucceeds(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(a1)), a1));

    const a2 = baseAlloc('fac_roles_upper', { department: 'Computer Science' });
    await assertSucceeds(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(a2)), a2));

    const a3 = baseAlloc('fac_wl_fallback', { department: 'Mechanical Engineering' });
    await assertSucceeds(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(a3)), a3));

    const a4 = baseAlloc('fac_legacy_no_uid_field', { department: 'Computer Science' });
    await assertSucceeds(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(a4)), a4));
  });

  // 2. Pending faculty rejection
  await test('2. Pending faculty cannot receive an active allocation', async () => {
    const a = baseAlloc('fac_pending', { section: 'Sec X' });
    await assertFails(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(a)), a));
  });

  // 3. Inactive, disabled, suspended, revoked, deleted, missing-status, unknown-status, and contradictory flags
  await test('3. All ineligible faculty statuses and contradictory flags are rejected on create', async () => {
    const badUids = [
      'fac_inactive', 'fac_disabled', 'fac_suspended', 'fac_revoked', 'fac_deleted',
      'fac_no_status', 'fac_unknown_status', 'fac_flag_revoked', 'fac_flag_deleted',
      'fac_flag_inactive', 'fac_flag_suspended', 'fac_flag_disabled',
      'fac_flag_revoked_at_str', 'fac_flag_revoked_at_ts', 'fac_flag_deleted_at_str',
      'fac_flag_uid_mismatch'
    ];
    for (const uid of badUids) {
      const a = baseAlloc(uid, { section: 'Sec Q' });
      await assertFails(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(a)), a));
    }
  });

  // 4. Missing faculty profile
  await test('4. Missing target faculty profile is rejected', async () => {
    const a = baseAlloc('fac_does_not_exist');
    await assertFails(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(a)), a));
  });

  // 5. Wrong-role target
  await test('5. Wrong-role targets (student, director, legacy "teacher") are rejected even when whitelisted', async () => {
    for (const uid of ['stu_active', 'target_director', 'target_teacher_role']) {
      const a = baseAlloc(uid);
      await assertFails(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(a)), a));
    }
  });

  // 6. Cross-institution / missing-institution / whitespace-institution target
  await test('6. Cross-institution, missing-institution, and whitespace-institution faculty targets are rejected', async () => {
    for (const uid of ['fac_other_inst', 'fac_no_inst', 'fac_ws_inst']) {
      const a = baseAlloc(uid);
      await assertFails(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(a)), a));
    }
  });

  // 7. Missing or invalid preauthorization
  await test('7. Faculty lacking valid preauthorization are rejected', async () => {
    for (const uid of ['fac_no_wl', 'fac_wl_false', 'fac_wl_wrong_role', 'fac_wl_empty', 'fac_wl_dir_only']) {
      const a = baseAlloc(uid, { section: 'Sec W' });
      await assertFails(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(a)), a));
    }
  });

  // 8. Unauthorized Director
  await test('8. Unauthorized Directors (unwhitelisted, authorized:false, faculty-only WL) are denied', async () => {
    for (const [uid, email] of [
      ['dir_unwhitelisted', 'dir.nowl@3b2b1-b3.example.edu'],
      ['dir_wl_revoked', 'dir.wlrev@3b2b1-b3.example.edu'],
      ['dir_fac_wl', 'dir.facwl@3b2b1-b3.example.edu']
    ]) {
      const d = testEnv.authenticatedContext(uid, { email }).firestore();
      const a = baseAlloc('fac_active', { section: 'Sec U' });
      await assertFails(setDoc(doc(d, 'teacher_allocations', canonicalId(a)), a));
      await assertFails(deleteDoc(doc(d, 'teacher_allocations', 'fac_inactive_Computer Science_2nd Year_Sec A')));
    }
  });

  // 9. Inactive / disqualified Director
  await test('9. Inactive, pending, disqualified, and missing-institution Directors are denied all allocation writes/reads', async () => {
    for (const uid of ['dir_pending', 'dir_inactive', 'dir_revoked_flag', 'dir_suspended_flag', 'dir_revoked_at', 'dir_no_inst']) {
      const d = testEnv.authenticatedContext(uid, { email: `${uid}@3b2b1-b3.example.edu` }).firestore();
      const a = baseAlloc('fac_active', { section: 'Sec I' });
      await assertFails(setDoc(doc(d, 'teacher_allocations', canonicalId(a)), a));
      await assertFails(getDoc(doc(d, 'teacher_allocations', 'fac_active_2nd Year_Sec C')));
      await assertFails(deleteDoc(doc(d, 'teacher_allocations', 'fac_inactive_Computer Science_2nd Year_Sec A')));
    }
  });

  // 10. Faculty self-allocation & 11. Student allocation & 12. Unauthenticated requests
  await test('10-12. Faculty, student, and unauthenticated requests are denied', async () => {
    const selfA = baseAlloc('fac_active', { section: 'Sec S' });
    await assertFails(setDoc(doc(facActiveDb, 'teacher_allocations', canonicalId(selfA)), selfA));
    await assertFails(updateDoc(doc(facActiveDb, 'teacher_allocations', 'fac_active_2nd Year_Sec C'), { authorized: false }));
    await assertFails(deleteDoc(doc(facActiveDb, 'teacher_allocations', 'fac_active_2nd Year_Sec C')));

    await assertFails(setDoc(doc(stuActiveDb, 'teacher_allocations', canonicalId(selfA)), selfA));
    await assertFails(getDoc(doc(stuActiveDb, 'teacher_allocations', 'fac_active_2nd Year_Sec C')));
    await assertFails(getDocs(query(collection(stuActiveDb, 'teacher_allocations'), where('institution', '==', INST))));

    await assertFails(setDoc(doc(unauthDb, 'teacher_allocations', canonicalId(selfA)), selfA));
    await assertFails(getDoc(doc(unauthDb, 'teacher_allocations', 'fac_active_2nd Year_Sec C')));
    await assertFails(deleteDoc(doc(unauthDb, 'teacher_allocations', 'fac_active_2nd Year_Sec C')));
  });

  // 13. Forged institution and identity fields
  await test('13. Forged institution, createdBy, and updatedBy are rejected', async () => {
    const forgedInst = baseAlloc('fac_active', { institution: OTHER_INST, section: 'Sec F' });
    await assertFails(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(forgedInst)), forgedInst));

    const forgedCreator = baseAlloc('fac_active', { createdBy: 'dir_other', section: 'Sec F' });
    await assertFails(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(forgedCreator)), forgedCreator));

    await assertFails(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_active_2nd Year_Sec C'), {
      authorized: true, updatedAt: NOW_ISO, updatedBy: 'dir_other'
    }));
  });

  // 14. Malformed or missing allocation fields
  await test('14. Malformed, whitespace-only, leading/trailing-space, slash, oversized, extra, missing fields and tampered doc IDs rejected', async () => {
    const badDocs = [
      ['bad_id_123', baseAlloc('fac_active')],
      [canonicalId(baseAlloc('fac_active', { department: '   ' })), baseAlloc('fac_active', { department: '   ' })],
      [canonicalId(baseAlloc('fac_active', { department: ' Computer Science ' })), baseAlloc('fac_active', { department: ' Computer Science ' })],
      [canonicalId(baseAlloc('fac_active', { section: 'Sec M' })), baseAlloc('fac_active', { year: '2nd/Year', section: 'Sec M' })],
      [canonicalId(baseAlloc('fac_active', { section: 'Sec'.repeat(25) })), baseAlloc('fac_active', { section: 'Sec'.repeat(25) })],
      [canonicalId(baseAlloc('fac_active', { section: 'Sec M' })), { ...baseAlloc('fac_active', { section: 'Sec M' }), extraField: 'nope' }],
      [canonicalId(baseAlloc('fac_active', { section: 'Sec M' })), { ...baseAlloc('fac_active', { section: 'Sec M' }), authorized: 'true' }],
      ['fac_active_2nd Year_Sec M', { teacherUid: 'fac_active', institution: INST, year: '2nd Year', section: 'Sec M', authorized: true }],
      [canonicalId(baseAlloc('fac_active', { section: 'Sec M', createdAt: '   ' })), baseAlloc('fac_active', { section: 'Sec M', createdAt: '   ' })]
    ];
    for (const [id, payload] of badDocs) {
      await assertFails(setDoc(doc(dirActiveDb, 'teacher_allocations', id), payload));
    }
  });

  // 15. Unauthorized scope changes & legacy missing-department injection
  await test('15. Immutable identity/scope fields cannot be changed and missing legacy department cannot be injected', async () => {
    const activeRef = doc(dirActiveDb, 'teacher_allocations', 'fac_active_2nd Year_Sec C');
    await assertFails(updateDoc(activeRef, { teacherUid: 'fac_roles_upper' }));
    await assertFails(updateDoc(activeRef, { institution: OTHER_INST }));
    await assertFails(updateDoc(activeRef, { department: 'Mechanical Engineering' }));
    await assertFails(updateDoc(activeRef, { year: '4th Year' }));
    await assertFails(updateDoc(activeRef, { section: 'Sec Z' }));
    await assertFails(updateDoc(activeRef, { createdAt: '2099-01-01T00:00:00.000Z' }));
    await assertFails(updateDoc(activeRef, { createdBy: 'dir_active' }));

    // Legacy doc missing `department`: cannot inject department during revocation OR maintenance
    const legacyNoDeptRef = doc(dirActiveDb, 'teacher_allocations', 'fac_deleted_user_missing_3rd Year_Sec B');
    await assertFails(updateDoc(legacyNoDeptRef, { authorized: false, department: 'Computer Science' }));
    await assertFails(updateDoc(legacyNoDeptRef, { authorized: false, section: 'Sec A' }));
  });

  // 16. Reactivation of ineligible allocations
  await test('16. Reactivating ineligible or disqualified-status/flag allocations is denied', async () => {
    // Pending faculty revoked allocation cannot be reactivated
    await assertFails(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_pending_2nd Year_Sec B'), {
      authorized: true, updatedAt: NOW_ISO, updatedBy: 'dir_active'
    }));
    // Allocation carrying status: 'revoked' cannot be reactivated even for active faculty
    await assertFails(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_active_disqual_status_Computer Science_2nd Year_Sec D'), {
      authorized: true, updatedAt: NOW_ISO, updatedBy: 'dir_active'
    }));
    // Allocation carrying revoked: true cannot be reactivated even for active faculty
    await assertFails(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_active_disqual_flag_Computer Science_2nd Year_Sec E'), {
      authorized: true, updatedAt: NOW_ISO, updatedBy: 'dir_active'
    }));
  });

  // 17. Valid revocation and deletion of obsolete allocations
  await test('17. Authorized Director can safely revoke and delete obsolete/orphaned allocations in own institution', async () => {
    // Revoke inactive faculty allocation
    await assertSucceeds(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_inactive_Computer Science_2nd Year_Sec A'), {
      authorized: false, updatedAt: NOW_ISO, updatedBy: 'dir_active'
    }));
    // Revoke pending faculty allocation
    await assertSucceeds(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_pending_Computer Science_2nd Year_Sec A'), {
      authorized: false, updatedAt: NOW_ISO, updatedBy: 'dir_active'
    }));
    // Revoke deleted faculty profile allocation
    await assertSucceeds(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_deleted_user_missing_Computer Science_2nd Year_Sec A'), {
      authorized: false, updatedAt: NOW_ISO, updatedBy: 'dir_active'
    }));
    // Revoke unwhitelisted faculty allocation
    await assertSucceeds(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_no_wl_Computer Science_2nd Year_Sec A'), {
      authorized: false, updatedAt: NOW_ISO, updatedBy: 'dir_active'
    }));
    // Revoke orphaned legacy 3-part allocation missing department
    await assertSucceeds(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_deleted_user_missing_3rd Year_Sec B'), {
      authorized: false, updatedAt: NOW_ISO, updatedBy: 'dir_active'
    }));
    // Revoke legacy allocation carrying extra field (extra field untouched)
    await assertSucceeds(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_inactive_legacy_extra_3rd Year_Sec C'), {
      authorized: false, updatedAt: NOW_ISO, updatedBy: 'dir_active'
    }));

    // Delete obsolete/orphaned allocations belonging to Director's institution
    await assertSucceeds(deleteDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_inactive_Computer Science_2nd Year_Sec A')));
    await assertSucceeds(deleteDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_deleted_user_missing_3rd Year_Sec B')));
    await assertSucceeds(deleteDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_no_wl_Computer Science_2nd Year_Sec A')));
  });

  // 18. Cross-institution revocation/deletion & missing-institution delete denial (ADR-3)
  await test('18. Cross-institution revocation, read, list, deletion, and missing-institution deletion are denied', async () => {
    const otherAllocRef = doc(dirActiveDb, 'teacher_allocations', 'fac_other_inst_Computer Science_2nd Year_Sec A');
    await assertFails(getDoc(otherAllocRef));
    await assertFails(updateDoc(otherAllocRef, { authorized: false }));
    await assertFails(deleteDoc(otherAllocRef));

    const otherListQ = query(collection(dirActiveDb, 'teacher_allocations'), where('institution', '==', OTHER_INST));
    await assertFails(getDocs(otherListQ));

    // Orphaned doc missing institution remains fail-closed under ADR-3
    await assertFails(deleteDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_deleted_user_missing_4th Year_Sec Z')));
  });

  // 19. Legacy compatibility & authorized:false creation contract
  await test('19. Legacy 3-part doc IDs and valid authorized:false creation remain compatible', async () => {
    const leg = baseAlloc('fac_active', { year: '4th Year', section: 'Sec L' });
    await assertSucceeds(setDoc(doc(dirActiveDb, 'teacher_allocations', legacyId(leg)), leg));

    await assertSucceeds(updateDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_active_2nd Year_Sec C'), {
      authorized: true, updatedAt: NOW_ISO, updatedBy: 'dir_active'
    }));

    // Creating pre-revoked (authorized: false) doc still works for eligible Director in own institution
    const preRev = baseAlloc('fac_active', { year: '4th Year', section: 'Sec R', authorized: false });
    await assertSucceeds(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(preRev)), preRev));
  });

  // 20. Batched writes & atomic failure (+ rule access budget check)
  await test('20. Batched writes succeed atomically for valid pairs and roll back entirely on mixed valid+invalid', async () => {
    const good1 = baseAlloc('fac_active', { department: 'Civil Engineering', year: '1st Year', section: 'Sec A' });
    const good2 = baseAlloc('fac_roles_upper', { department: 'Civil Engineering', year: '1st Year', section: 'Sec B' });

    const okBatch = writeBatch(dirActiveDb);
    okBatch.set(doc(dirActiveDb, 'teacher_allocations', canonicalId(good1)), good1);
    okBatch.set(doc(dirActiveDb, 'teacher_allocations', canonicalId(good2)), good2);
    await assertSucceeds(okBatch.commit());

    const good3 = baseAlloc('fac_active', { department: 'Civil Engineering', year: '2nd Year', section: 'Sec Z' });
    const badPending = baseAlloc('fac_pending', { department: 'Civil Engineering', year: '2nd Year', section: 'Sec Z' });

    const badBatch = writeBatch(dirActiveDb);
    badBatch.set(doc(dirActiveDb, 'teacher_allocations', canonicalId(good3)), good3);
    badBatch.set(doc(dirActiveDb, 'teacher_allocations', canonicalId(badPending)), badPending);
    await assertFails(badBatch.commit());

    // Confirm atomic rollback: good3 was NOT persisted
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const snap = await getDoc(doc(ctx.firestore(), 'teacher_allocations', canonicalId(good3)));
      assert.equal(snap.exists(), false, 'Atomic batch failure must leave zero partial allocation writes');
    });
  });

  // 21. Overlapping rule bypass check
  await test('21. No overlapping permissive match blocks exist for teacher_allocations', async () => {
    const matches = [...rules.matchAll(/match\s+([^\r\n]+?)\s*\{$/gm)].map((m) => m[1].trim());
    const allocMatches = matches.filter((m) => m.includes('teacher_allocations'));
    assert.deepEqual(allocMatches, ['/teacher_allocations/{allocId}'], 'Expected exactly one teacher_allocations match block');

    // Wildcard/subcollection bypass denied by default deny
    await assertFails(setDoc(doc(dirActiveDb, 'teacher_allocations', 'fac_active_2nd Year_Sec C', 'nested', 'x'), { bypass: true }));
    await assertFails(setDoc(doc(dirOtherDb, 'teacher_allocations_alt', 'x'), { bypass: true }));
  });

  // 22. Client helper validation and safe error messages
  await test('22. Client createTeacherAllocation/deleteTeacherAllocation reject malformed inputs and map permission-denied cleanly', async () => {
    await assert.rejects(
      () => createTeacherAllocation({
        teacherUid: 'fac_active', institution: INST, department: '   ', year: '2nd Year', section: 'Sec A'
      }, dirActiveDb),
      (err) => err.code === 'invalid-argument'
    );
    await assert.rejects(
      () => createTeacherAllocation({
        teacherUid: 'fac_active', institution: INST, department: 'CS/AI', year: '2nd Year', section: 'Sec A'
      }, dirActiveDb),
      (err) => err.code === 'invalid-argument'
    );
    await assert.rejects(
      () => createTeacherAllocation({
        teacherUid: 'fac_pending', institution: INST, department: 'Computer Science', year: '1st Year', section: 'Sec P', directorUid: 'dir_active'
      }, dirActiveDb),
      (err) => err.code === 'permission-denied' && /eligible, active, pre-authorized faculty/i.test(err.message)
    );
    await assert.rejects(
      () => deleteTeacherAllocation('fac_other_inst_Computer Science_2nd Year_Sec A', dirActiveDb),
      (err) => err.code === 'permission-denied' && /active, authorized Director/i.test(err.message)
    );
  });

  // 23. Same-batch profile and allocation attacks fail atomically
  await test('23. Same-batch profile + allocation mutations cannot bypass authorization', async () => {
    // (a) Director cannot promote a pending faculty profile to active and allocate in the same batch
    const b1 = writeBatch(dirActiveDb);
    const pendingFacAlloc = baseAlloc('fac_pending', { section: 'Sec B1' });
    b1.update(doc(dirActiveDb, 'users', 'fac_pending'), { status: 'active' });
    b1.set(doc(dirActiveDb, 'teacher_allocations', canonicalId(pendingFacAlloc)), pendingFacAlloc);
    await assertFails(b1.commit());

    // (b) Director cannot mutate a pending student profile + allocate in the same batch
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', 'stu_pending_batch'), {
        uid: 'stu_pending_batch', email: 'stu.pend.b@3b2b1-b3.example.edu', name: 'Pending Student',
        role: 'student', status: 'pending_approval', institution: INST, createdAt: NOW_ISO
      });
    });
    const b2 = writeBatch(dirActiveDb);
    const stuAlloc = baseAlloc('stu_pending_batch', { section: 'Sec B2' });
    b2.update(doc(dirActiveDb, 'users', 'stu_pending_batch'), {
      status: 'active', department: 'Computer Science', year: '2nd Year', section: 'Sec A'
    });
    b2.set(doc(dirActiveDb, 'teacher_allocations', canonicalId(stuAlloc)), stuAlloc);
    await assertFails(b2.commit());

    // (c) Faculty cannot alter own institution/role/status and self-allocate in the same batch
    const b3 = writeBatch(facActiveDb);
    const selfAlloc = baseAlloc('fac_active', { section: 'Sec B3' });
    b3.update(doc(facActiveDb, 'users', 'fac_active'), { institution: OTHER_INST });
    b3.set(doc(facActiveDb, 'teacher_allocations', canonicalId(selfAlloc)), selfAlloc);
    await assertFails(b3.commit());

    // Verify none of the failed batch allocations persisted
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      assert.equal((await getDoc(doc(db, 'teacher_allocations', canonicalId(pendingFacAlloc)))).exists(), false);
      assert.equal((await getDoc(doc(db, 'teacher_allocations', canonicalId(stuAlloc)))).exists(), false);
      assert.equal((await getDoc(doc(db, 'teacher_allocations', canonicalId(selfAlloc)))).exists(), false);
      assert.equal((await getDoc(doc(db, 'users', 'fac_pending'))).data().status, 'pending_approval');
      assert.equal((await getDoc(doc(db, 'users', 'stu_pending_batch'))).data().status, 'pending_approval');
    });
  });

  // 24. Pre-revoked (authorized:false) allocation and legacy 3-part ID cannot grant unauthorized access
  await test('24. Pre-revoked allocation grants zero access and legacy 3-part ID enforces institution/department', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      // Active student in Mechanical Engineering 4th Year Sec R (different dept from fac_active)
      await setDoc(doc(db, 'users', 'stu_me_4r'), {
        uid: 'stu_me_4r', email: 'stu.me4r@3b2b1-b3.example.edu', name: 'ME Student',
        role: 'student', status: 'active', department: 'Mechanical Engineering',
        year: '4th Year', section: 'Sec R', institution: INST, createdAt: NOW_ISO
      });
      // Timetable slot in CS 4th Year Sec R and ME 4th Year Sec R
      await setDoc(doc(db, 'timetables', `${INST}_Computer Science_4th Year_Sec R_Monday_P1`), {
        institution: INST, department: 'Computer Science', year: '4th Year', section: 'Sec R',
        day: 'Monday', period: 1, startTime: '09:30 AM', endTime: '10:15 AM',
        subject: 'OS', type: 'Lecture', updatedAt: NOW_ISO, updatedBy: 'dir_active'
      });
      await setDoc(doc(db, 'timetables', `${INST}_Mechanical Engineering_4th Year_Sec R_Monday_P1`), {
        institution: INST, department: 'Mechanical Engineering', year: '4th Year', section: 'Sec R',
        day: 'Monday', period: 1, startTime: '09:30 AM', endTime: '10:15 AM',
        subject: 'Thermo', type: 'Lecture', updatedAt: NOW_ISO, updatedBy: 'dir_active'
      });
      // Legacy 3-part allocation for fac_active (Computer Science) missing `department`
      await setDoc(doc(db, 'teacher_allocations', 'fac_active_4th Year_Sec R'), {
        teacherUid: 'fac_active', institution: INST, year: '4th Year', section: 'Sec R',
        authorized: true, createdAt: NOW_ISO
      });
      // Revoked doc already created in Test 19: fac_active_Computer Science_4th Year_Sec R (authorized: false)
    });

    // Revoked allocation (`authorized: false`) cannot authorize reading timetable or writing attendance
    // Note: use a section where fac_active does NOT have the active legacy 3-part doc
    const preRev2 = baseAlloc('fac_active', { year: '4th Year', section: 'Sec V', authorized: false });
    await assertSucceeds(setDoc(doc(dirActiveDb, 'teacher_allocations', canonicalId(preRev2)), preRev2));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'timetables', `${INST}_Computer Science_4th Year_Sec V_Monday_P1`), {
        institution: INST, department: 'Computer Science', year: '4th Year', section: 'Sec V',
        day: 'Monday', period: 1, startTime: '09:30 AM', endTime: '10:15 AM',
        subject: 'CN', type: 'Lecture', updatedAt: NOW_ISO, updatedBy: 'dir_active'
      });
    });
    await assertFails(getDoc(doc(facActiveDb, 'timetables', `${INST}_Computer Science_4th Year_Sec V_Monday_P1`)));
    await assertFails(setDoc(doc(facActiveDb, 'attendance_sessions', `${INST}_ComputerScience_4thYear_SecV_2026-12-27_P1`), {
      sessionId: `${INST}_ComputerScience_4thYear_SecV_2026-12-27_P1`,
      institution: INST, department: 'Computer Science', year: '4th Year', section: 'Sec V',
      date: '2026-12-27', period: 1, markedBy: 'fac_active', markedAt: NOW_ISO,
      presentCount: 0, absentCount: 0, totalStudents: 0
    }));

    // Legacy 3-part allocation missing `department` MUST NOT authorize Mechanical Engineering (cross-dept)
    await assertFails(getDoc(doc(facActiveDb, 'timetables', `${INST}_Mechanical Engineering_4th Year_Sec R_Monday_P1`)));
    await assertFails(setDoc(doc(facActiveDb, 'attendance_sessions', `${INST}_MechanicalEngineering_4thYear_SecR_2026-12-27_P1`), {
      sessionId: `${INST}_MechanicalEngineering_4thYear_SecR_2026-12-27_P1`,
      institution: INST, department: 'Mechanical Engineering', year: '4th Year', section: 'Sec R',
      date: '2026-12-27', period: 1, markedBy: 'fac_active', markedAt: NOW_ISO,
      presentCount: 0, absentCount: 0, totalStudents: 0
    }));

    // Cross-institution timetable/attendance access via legacy 3-part allocation is also denied
    await assertFails(setDoc(doc(facActiveDb, 'attendance_sessions', `${OTHER_INST}_ComputerScience_4thYear_SecR_2026-12-27_P1`), {
      sessionId: `${OTHER_INST}_ComputerScience_4thYear_SecR_2026-12-27_P1`,
      institution: OTHER_INST, department: 'Computer Science', year: '4th Year', section: 'Sec R',
      date: '2026-12-27', period: 1, markedBy: 'fac_active', markedAt: NOW_ISO,
      presentCount: 0, absentCount: 0, totalStudents: 0
    }));
  });
} finally {
  await testEnv.cleanup();
}

console.log(`\nBATCH 3 ALLOCATION RULES RESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
