#!/usr/bin/env node
/**
 * READ-ONLY Production Data Compatibility Audit (ADR-3 Pre-Deployment Gate)
 *
 * Scans Firestore collections using Firebase Admin SDK in strictly READ-ONLY mode
 * to identify documents with missing, empty, whitespace-only, or inconsistent
 * `institution` identifiers BEFORE deploying strict fail-closed ADR-3 rules.
 *
 * SAFETY GUARANTEES:
 * - Performs ZERO writes, updates, deletes, or migrations.
 * - Requires explicit confirmation flag `--confirm-read-only` to run.
 * - Never prints credentials, tokens, emails, or PII — outputs counts and doc IDs only.
 *
 * USAGE (only with explicitly approved read-only service account):
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/readonly-key.json \
 *     node scripts/audit_institution_data.mjs --confirm-read-only
 */

import { getAdminFirestore } from '../server/config/firebaseAdmin.js';

const COLLECTIONS_TO_AUDIT = [
  'users',
  'teacher_allocations',
  'attendance_records',
  'attendance_sessions',
  'timetables',
  'announcements',
  'assignments',
  'submissions',
  'subjects',
  'teacher_subject_assignments',
  'study_materials',
  'faculty_subject_folders'
];

function classifyInstitution(val) {
  if (val === undefined) return 'missing';
  if (val === null) return 'null';
  if (typeof val !== 'string') return 'non_string';
  const trimmed = val.trim();
  if (!trimmed) return 'empty_or_whitespace';
  if (trimmed !== val) return 'untrimmed_whitespace';
  return `value:${trimmed}`;
}

async function runAudit() {
  if (!process.argv.includes('--confirm-read-only')) {
    console.error('Refusing to run without --confirm-read-only flag.');
    console.error('This script is strictly read-only and intended as a pre-deployment ADR-3 check.');
    process.exit(1);
  }

  const db = getAdminFirestore();
  const report = {
    generatedAt: new Date().toISOString(),
    mode: 'READ_ONLY',
    collections: {},
    summary: {
      totalDocsScanned: 0,
      totalIncompatible: 0,
      distinctInstitutions: []
    }
  };

  const globalInstitutions = new Set();

  for (const collName of COLLECTIONS_TO_AUDIT) {
    const snap = await db.collection(collName).get();
    const counts = {
      total: snap.size,
      valid: 0,
      missing: 0,
      null: 0,
      non_string: 0,
      empty_or_whitespace: 0,
      untrimmed_whitespace: 0
    };
    const distinctValues = {};
    const flaggedDocIds = [];

    snap.forEach((docSnap) => {
      const data = docSnap.data() || {};
      const status = classifyInstitution(data.institution);
      report.summary.totalDocsScanned++;

      if (status.startsWith('value:')) {
        const inst = status.slice(6);
        counts.valid++;
        distinctValues[inst] = (distinctValues[inst] || 0) + 1;
        globalInstitutions.add(inst);
      } else {
        counts[status] = (counts[status] || 0) + 1;
        report.summary.totalIncompatible++;
        if (flaggedDocIds.length < 100) {
          flaggedDocIds.push({ id: docSnap.id, issue: status, role: data.role || undefined });
        }
      }
    });

    report.collections[collName] = {
      counts,
      distinctValues,
      sampleFlaggedDocs: flaggedDocIds,
      flaggedTruncated: counts.total - counts.valid > flaggedDocIds.length
    };
  }

  report.summary.distinctInstitutions = Array.from(globalInstitutions).sort();
  console.log(JSON.stringify(report, null, 2));

  if (report.summary.totalIncompatible > 0) {
    console.error(`\n[GATE WARNING] ${report.summary.totalIncompatible} document(s) are incompatible with fail-closed ADR-3 rules.`);
    process.exitCode = 2;
  } else {
    console.error('\n[GATE PASS] All scanned documents contain valid trimmed institution identifiers.');
  }
}

runAudit().catch((err) => {
  console.error('[Audit Failed]', err.message);
  process.exit(1);
});
