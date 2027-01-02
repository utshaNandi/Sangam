import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';

const ROOT = process.cwd();
const shaNorm = (buf) => crypto.createHash('sha256').update(buf.toString('utf8').replace(/\r\n/g, '\n')).digest('hex');

test('12C2-1: PR #12 Elastic Drop files match origin/main content identically (LF-normalized)', () => {
  for (const rel of [
    'src/pages/Teacher/StudyMaterial/ElasticDrop.jsx',
    'src/pages/Teacher/StudyMaterial/ElasticDropOverlay.jsx',
    'src/pages/Teacher/StudyMaterial/elastic-drop.css'
  ]) {
    const remote = execSync(`git show origin/main:${rel}`, { cwd: ROOT, maxBuffer: 10 * 1024 * 1024 });
    const local = fs.readFileSync(path.join(ROOT, rel));
    assert.equal(shaNorm(local), shaNorm(remote), `${rel} must match origin/main content identically`);
  }
});

test('12C2-2: StudyMaterialHost.jsx retains both PR #12 scope/subjectId and local ErrorBoundary', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/pages/Teacher/StudyMaterial/StudyMaterialHost.jsx'), 'utf8');
  assert.ok(src.includes('const scopeKey = `${teacher.id}|${classroom.id}|${group?.subjectId || \'\'}`;'));
  assert.ok(src.includes('key={scopeKey}'));
  assert.ok(src.includes('subjectId={group?.subjectId || null}'));
  assert.ok(src.includes('class StudyMaterialErrorBoundary'));
  assert.ok(src.includes('<StudyMaterialErrorBoundary onExit={onExit}>'));
  assert.ok(src.includes('</StudyMaterialErrorBoundary>'));
});

test('12C2-3: StudyMaterialRef.jsx retains both PR #12 Elastic Drop and local UploadTracker/ProgressBar', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/pages/Teacher/StudyMaterial/StudyMaterialRef.jsx'), 'utf8');
  for (const token of [
    'useElasticDrop',
    'subjectId = null',
    'const mainRef = useRef(null);',
    '{...drop.row(f)}',
    '{drop.overlay}',
    '<main ref={mainRef}',
    'useUploadTracker',
    'const driveUploadTracker = useUploadTracker();',
    'handleRetryDriveUpload',
    '<UploadProgressBar'
  ]) {
    assert.ok(src.includes(token), `StudyMaterialRef.jsx missing expected token: ${token}`);
  }
});

test('12C2-4: ElasticDrop <-> sangamRepository <-> studyMaterialService duplicate contract holds', () => {
  const repoSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Teacher/StudyMaterial/sangamRepository.js'), 'utf8');
  assert.ok(repoSrc.includes('driveFileId: driveId || null'));
  assert.ok(repoSrc.includes('allowCourseworkSubtree: true'));
  assert.ok(repoSrc.includes('return await publishFromDriveFile('));

  const svcSrc = fs.readFileSync(path.join(ROOT, 'src/services/studyMaterialService.js'), 'utf8');
  assert.ok(svcSrc.includes('error.code = errorData?.code'));
  assert.ok(svcSrc.includes('error.statusCode = response.status'));

  const elasticSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Teacher/StudyMaterial/ElasticDrop.jsx'), 'utf8');
  assert.ok(elasticSrc.includes("code === 'ALREADY_PUBLISHED'"));
  assert.ok(elasticSrc.includes('m.driveFileId && m.driveFileId === id'));

  const backendSvc = fs.readFileSync(path.join(ROOT, 'server/services/studyMaterialService.js'), 'utf8');
  assert.ok(backendSvc.includes("err.code = 'ALREADY_PUBLISHED'"));
  assert.ok(backendSvc.includes('err.statusCode = 409'));
});

test('12C2-5: Worktree excludes secrets (.env* other than tracked .env.example) and duplicate root snapshots', () => {
  const envFiles = fs.readdirSync(ROOT).filter((f) => f.startsWith('.env') && f !== '.env.example');
  assert.deepEqual(envFiles, [], `Unexpected .env files in integration worktree: ${envFiles.join(', ')}`);
  assert.ok(fs.existsSync(path.join(ROOT, 'firestore.indexes.json')));
  assert.ok(fs.existsSync(path.join(ROOT, 'server/config/stagingIsolation.js')));
  assert.ok(fs.existsSync(path.join(ROOT, 'src/components/FacultyCourseworkContainer.jsx')));
  assert.ok(fs.existsSync(path.join(ROOT, 'src/components/DriveImportModal.jsx')));
});
