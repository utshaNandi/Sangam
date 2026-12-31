import './helpers/offlineEnv.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getTimeGreeting, msUntilNextGreetingBoundary } from '../src/utils/greeting.js';
import { mapDriveConnectionError, normalizeStorageConnectionState } from '../src/utils/driveConnectionErrors.js';

const ROOT = path.resolve(process.cwd());

test('Dynamic time-based greetings cover all 4 local-time windows and boundaries', () => {
  assert.strictEqual(getTimeGreeting(new Date(2026, 11, 29, 5, 0)), 'Good morning');
  assert.strictEqual(getTimeGreeting(new Date(2026, 11, 29, 11, 59)), 'Good morning');
  assert.strictEqual(getTimeGreeting(new Date(2026, 11, 29, 12, 0)), 'Good afternoon');
  assert.strictEqual(getTimeGreeting(new Date(2026, 11, 29, 14, 25)), 'Good afternoon');
  assert.strictEqual(getTimeGreeting(new Date(2026, 11, 29, 16, 59)), 'Good afternoon');
  assert.strictEqual(getTimeGreeting(new Date(2026, 11, 29, 17, 0)), 'Good evening');
  assert.strictEqual(getTimeGreeting(new Date(2026, 11, 29, 20, 59)), 'Good evening');
  assert.strictEqual(getTimeGreeting(new Date(2026, 11, 29, 21, 0)), 'Welcome back');
  assert.strictEqual(getTimeGreeting(new Date(2026, 11, 29, 3, 15)), 'Welcome back');

  const ms = msUntilNextGreetingBoundary(new Date(2026, 11, 29, 14, 25));
  assert.ok(ms > 2 * 3600_000 && ms < 3 * 3600_000, 'Next boundary from 2:25 PM is 5:00 PM');
});

test('FD-014b: connection error mapping covers all categories without leaking secrets', () => {
  const cases = [
    ['SANGAM_AUTH_EXPIRED', 'Sangam session expired'],
    ['GOOGLE_AUTH_REVOKED', 'reconnect in Settings'],
    ['ACCESS_DENIED', 'denied'],
    ['OAUTH_CANCELLED', 'cancelled'],
    ['GOOGLE_ACCOUNT_MISMATCH', 'different Google account'],
    ['MISSING_GOOGLE_ACCOUNT_ID', 'verified account identity'],
    ['DRIVE_NOT_CONNECTED', 'not connected'],
    ['MISSING_INSTITUTION', 'institutional assignment'],
    ['ACCOUNT_INACTIVE', 'inactive'],
    ['FORBIDDEN_SUBJECT', 'not authorized'],
    ['FOLDER_NOT_FOUND', 'could not be found'],
    ['DRIVE_TEMPORARY_ERROR', 'temporarily unavailable'],
    ['NETWORK_ERROR', 'Network interruption'],
    ['TIMEOUT', 'timed out'],
    ['QUOTA_EXCEEDED', 'rate limit'],
    ['INSUFFICIENT_STORAGE', 'storage is full'],
    ['PRIVATE_FOLDER_SHARED_EXTERNALLY', 'external sharing'],
    ['PRIVATE_FOLDER_UNVERIFIED', 'verify submission folder privacy'],
    ['UPLOAD_SESSION_EXPIRED', 'upload session expired'],
    ['FILE_TOO_LARGE', '50 MB'],
    ['UPLOAD_CANCELLED', 'cancelled'],
    ['FILE_NOT_FOUND', 'currently unavailable']
  ];
  for (const [code, substr] of cases) {
    const out = mapDriveConnectionError(code);
    assert.ok(out.message.toLowerCase().includes(substr.toLowerCase()), `${code} -> "${out.message}"`);
  }

  // Never leak raw stack traces / tokens from unknown errors
  const secretErr = mapDriveConnectionError({ message: 'Bearer ya29.SUPER_SECRET_TOKEN stack at /srv/app.js:99' });
  assert.strictEqual(secretErr.message.includes('ya29.'), false);
  assert.strictEqual(secretErr.message.includes('/srv/app.js'), false);

  // Authoritative 5-state normalization
  assert.strictEqual(normalizeStorageConnectionState({ connected: true }).state, 'connected');
  assert.strictEqual(normalizeStorageConnectionState({ connected: true, folderProvisioningPending: true }).state, 'connected_pending');
  assert.strictEqual(normalizeStorageConnectionState({ connected: false, status: 'revoked' }).state, 'reauth_required');
  assert.strictEqual(normalizeStorageConnectionState({ connected: false }).state, 'disconnected');
  assert.strictEqual(normalizeStorageConnectionState(null, { code: 'NETWORK_ERROR' }).state, 'temporarily_unavailable');
});

test('FD-004, OBS-10.7B3-MOBILE, sidebar clipping, greetings & Director refinements source contracts', () => {
  const teacherApp = fs.readFileSync(path.join(ROOT, 'src/pages/Teacher/TeacherApp.jsx'), 'utf8');
  const settingsView = fs.readFileSync(path.join(ROOT, 'src/pages/Teacher/SettingsView.jsx'), 'utf8');
  const directorApp = fs.readFileSync(path.join(ROOT, 'src/pages/Director/DirectorApp.jsx'), 'utf8');
  const studentApp = fs.readFileSync(path.join(ROOT, 'src/pages/Student/StudentApp.jsx'), 'utf8');
  const studentDash = fs.readFileSync(path.join(ROOT, 'src/pages/Student/StudentDashboard.jsx'), 'utf8');
  const dirOversight = fs.readFileSync(path.join(ROOT, 'src/pages/Director/DirectorAssignmentsOversightView.jsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/App.jsx'), 'utf8');

  // FD-004 OAuth return directly to Settings & URL cleanup
  assert.match(teacherApp, /storage_status/);
  assert.match(settingsView, /replaceState/);
  assert.match(settingsView, /mapDriveConnectionError/);
  assert.match(settingsView, /normalizeStorageConnectionState/);

  // OBS-10.7B3-MOBILE fixed on mobile (no trailing `relative` override!) + min-w-0
  assert.match(teacherApp, /lg:relative/);
  assert.match(teacherApp, /<main className="flex-1 min-w-0/);
  assert.match(directorApp, /<main className="flex-1 min-w-0/);
  assert.match(studentApp, /<main className="flex-1 min-w-0/);

  // Sidebar scrollable min-h-0 & bottom clearance
  assert.match(directorApp, /min-h-0 overflow-y-auto/);
  assert.match(studentApp, /min-h-0 overflow-y-auto/);
  assert.match(teacherApp, /min-h-0 py-2/);

  // Dynamic greetings everywhere (no hardcoded Good morning)
  assert.doesNotMatch(directorApp, /Good morning, Director/);
  assert.doesNotMatch(studentDash, /Good morning,/);
  assert.match(directorApp, /useTimeGreeting/);
  assert.match(studentDash, /useTimeGreeting/);

  // Role-specific document titles preserved
  assert.match(appSrc, /Sangam - Director Dashboard/);
  assert.match(appSrc, /Sangam - Faculty Dashboard/);
  assert.match(appSrc, /Sangam - Student Dashboard/);

  // Director refinement: redundant faculty name removed from row + separator between filter groups
  assert.doesNotMatch(dirOversight, /asg\.teacherName \|\| activeFaculty\.teacherName/);
  assert.match(dirOversight, /w-px bg-slate-200/);
  assert.match(dirOversight, /Completion/);
  assert.match(dirOversight, /Roll unavailable/);
});
