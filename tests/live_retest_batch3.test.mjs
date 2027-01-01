import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

async function loadCoordinator() {
  return await import(pathToFileURL(path.join(ROOT, 'src/utils/driveRefreshCoordinator.js')).href);
}

function createFakeClock() {
  let now = 100000;
  let seq = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = seq++;
      timers.set(id, { id, fn, fireAt: now + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    activeCount: () => timers.size,
    async advance(ms) {
      const target = now + ms;
      while (true) {
        let next = null;
        for (const t of timers.values()) {
          if (t.fireAt <= target && (!next || t.fireAt < next.fireAt || (t.fireAt === next.fireAt && t.id < next.id))) {
            next = t;
          }
        }
        if (!next) break;
        now = next.fireAt;
        timers.delete(next.id);
        await next.fn();
      }
      now = target;
    }
  };
}

// =============================================================================
// 1. AUTO-SYNC SCHEDULER: debounce, duplicate suppression, cooldown, trailing,
//    in-flight coalescing, manual bypass, dispose cleanup
// =============================================================================

test('LRB3-1: createDriveAutoSyncScheduler coalesces focus+visibility, enforces cooldown, schedules bounded trailing refresh, bypasses on manual, and disposes cleanly', async () => {
  const mod = await loadCoordinator();
  assert.equal(typeof mod.createDriveAutoSyncScheduler, 'function', 'Missing createDriveAutoSyncScheduler in driveRefreshCoordinator.js');

  const clock = createFakeClock();
  const calls = [];
  const scheduler = mod.createDriveAutoSyncScheduler({
    debounceMs: 300,
    cooldownMs: 15000,
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    runRefresh: async (opts) => {
      calls.push({ at: clock.now(), ...opts });
      return true;
    }
  });

  // Simultaneous focus + visibility events coalesce into ONE refresh
  scheduler.requestSync({ reason: 'focus' });
  scheduler.requestSync({ reason: 'visibility' });
  await clock.advance(300);
  assert.equal(calls.length, 1, 'Duplicate focus + visibility events must coalesce into 1 refresh');
  assert.equal(calls[0].silent, true);

  // Event arriving shortly after (within 15s cooldown) MUST schedule a bounded trailing refresh (never dropped permanently!)
  await clock.advance(2000);
  scheduler.requestSync({ reason: 'focus' });
  await clock.advance(300);
  assert.equal(calls.length, 1, 'Cooldown must suppress immediate second request');
  await clock.advance(13000);
  assert.equal(calls.length, 2, 'Trailing refresh must fire once cooldown expires');

  // Manual refresh bypasses cooldown immediately and clears pending auto timer
  scheduler.requestSync({ reason: 'focus' });
  await scheduler.requestSync({ reason: 'manual', immediate: true, silent: false });
  assert.equal(calls.length, 3, 'Manual refresh must execute immediately bypassing cooldown');
  assert.equal(calls[2].silent, false);
  assert.equal(calls[2].reason, 'manual');
  await clock.advance(20000);
  assert.equal(calls.length, 3, 'Manual refresh must cancel redundant pending timer');

  // Dispose cancels any pending timer and ignores future triggers
  scheduler.requestSync({ reason: 'visibility' });
  assert.ok(clock.activeCount() > 0);
  scheduler.dispose();
  assert.equal(clock.activeCount(), 0, 'dispose() must cancel all active timers');
  scheduler.requestSync({ reason: 'focus' });
  await clock.advance(20000);
  assert.equal(calls.length, 3, 'Disposed scheduler must never fire again');
});

test('LRB3-2: In-flight coalescing, stale response rejection, network recovery, and account isolation', async () => {
  const mod = await loadCoordinator();
  assert.equal(typeof mod.createDriveAutoSyncScheduler, 'function', 'Missing createDriveAutoSyncScheduler');
  const { createDriveAutoSyncScheduler, createLatestRequestGuard } = mod;

  const clock = createFakeClock();
  let resolveFirst = null;
  let callCount = 0;
  let activeUid = 't1';
  const renderedByUser = new Map();

  const scheduler = createDriveAutoSyncScheduler({
    debounceMs: 100,
    cooldownMs: 1000,
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    canSync: () => Boolean(activeUid),
    runRefresh: async () => {
      callCount += 1;
      if (callCount === 1) {
        await new Promise((r) => { resolveFirst = r; });
      }
      return true;
    }
  });

  // Start request #1 (hangs in-flight)
  scheduler.requestSync({ reason: 'focus' });
  await clock.advance(100);
  assert.equal(callCount, 1);

  // Trigger another refresh while #1 is still in-flight -> coalesced into trailing run
  scheduler.requestSync({ reason: 'online' });
  await clock.advance(100);
  assert.equal(callCount, 1, 'Overlapping event must not launch concurrent request');

  // Finish #1 -> trailing run fires cleanly once cooldown allows
  resolveFirst();
  await Promise.resolve();
  await Promise.resolve();
  await clock.advance(1100);
  assert.equal(callCount, 2, 'Queued trailing sync must run after in-flight finishes');

  // Logout disables sync completely
  activeUid = null;
  scheduler.requestSync({ reason: 'focus' });
  await clock.advance(5000);
  assert.equal(callCount, 2, 'Logged-out user must not trigger sync');

  // Stale response rejection prevents user A response from overwriting user B
  const guard = createLatestRequestGuard();
  const reqUserA = guard.nextId();
  guard.reset(); // User B signed in / account switched
  const reqUserB = guard.nextId();
  renderedByUser.set('t2', ['user_b_doc.pdf']);
  if (guard.isLatest(reqUserA)) renderedByUser.set('t2', ['USER_A_LEAK.pdf']);
  assert.deepEqual(renderedByUser.get('t2'), ['user_b_doc.pdf']);
  assert.equal(guard.isLatest(reqUserB), true);
  scheduler.dispose();
});

// =============================================================================
// 2. FACULTY DRIVE VIEW WIRING: events, cleanup, no polling, transient safety
// =============================================================================

test('LRB3-3: FacultyDriveView wires visibilitychange/focus/online/navigation auto-sync with cleanup, silent mode, account reset, and zero polling', () => {
  const driveView = readSrc('src/pages/Teacher/FacultyDriveView.jsx');
  const teacherApp = readSrc('src/pages/Teacher/TeacherApp.jsx');

  assert.ok(driveView.includes('createDriveAutoSyncScheduler('), 'FacultyDriveView must use createDriveAutoSyncScheduler');
  assert.ok(driveView.includes("'visibilitychange'"), 'Must listen to visibilitychange');
  assert.ok(driveView.includes("'focus'"), 'Must listen to window focus');
  assert.ok(driveView.includes("'online'"), 'Must listen to network online recovery');
  assert.ok(driveView.includes('removeEventListener'), 'Must clean up listeners on unmount');
  assert.ok(driveView.includes('.dispose()'), 'Must dispose scheduler on unmount');
  assert.ok(driveView.includes('silent'), 'Background auto-sync must support silent mode without flicker');
  assert.ok(!driveView.includes('setInterval('), 'Must NOT use setInterval polling');
  assert.ok(teacherApp.includes("isActive={activeTab === 'Drive'"), 'TeacherApp must pass isActive flag to FacultyDriveView');
});

// =============================================================================
// 3. GOOGLE PICKER COMPATIBILITY & LEAST-PRIVILEGE OAUTH SCOPE
// =============================================================================

test('LRB3-4: Google Picker sets origin safely, preserves drive.file scope, handles cancel/init failure, and never expands OAuth scope', () => {
  const importClient = readSrc('src/services/driveImportService.js');
  const gdsSrc = readSrc('server/services/googleDriveService.js');

  assert.ok(
    importClient.includes('.setOrigin('),
    'PickerBuilder must call .setOrigin(window.location.origin) when supported'
  );
  assert.ok(
    importClient.includes("scope: 'https://www.googleapis.com/auth/drive.file'"),
    'Browser OAuth scope must remain strictly drive.file'
  );
  assert.ok(
    !/googleapis\.com\/auth\/drive['"`]/.test(importClient) &&
    !importClient.includes('drive.readonly'),
    'Browser OAuth scope must NEVER expand to full drive or drive.readonly'
  );
  assert.ok(
    !/googleapis\.com\/auth\/drive['"`,]/.test(gdsSrc) &&
    !gdsSrc.includes('drive.readonly'),
    'Backend OAuth scope must NEVER expand to full drive or drive.readonly'
  );
  assert.ok(
    importClient.includes('prompt: promptMode') &&
    importClient.includes("'select_account'"),
    'Interactive auth fallback must remain intact'
  );
  assert.ok(
    /Brave|Shields/i.test(importClient),
    'Picker error handling should provide clear non-weakening guidance for strict privacy browsers'
  );
});
