/**
 * Isolated Firebase Emulator Regression Test Runner (`npm run test:emulators`)
 *
 * Launches a dedicated disposable Firebase Auth + Firestore Emulator instance on
 * isolated ports (`127.0.0.1:19099` / `127.0.0.1:18080`, project `demo-sangam-test`)
 * via `firebase.test.json`, executes all emulator-backed regression suites, propagates
 * failures, handles SIGINT/SIGTERM cleanly, and tears down only its own processes.
 *
 * Completely safe to run while `npm run dev:frontend` is running on 9099/8080.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const FIREBASE_TEST_CONFIG = path.join(REPO_ROOT, 'firebase.test.json');
const FIREBASE_BIN = path.join(REPO_ROOT, 'node_modules', 'firebase-tools', 'lib', 'bin', 'firebase.js');

const TEST_PORTS = [
  { port: 19099, name: 'Isolated Test Auth Emulator' },
  { port: 18080, name: 'Isolated Test Firestore Emulator' },
  { port: 19150, name: 'Isolated Test Firestore WebSocket' },
  { port: 14400, name: 'Isolated Test Emulator Hub' },
  { port: 14500, name: 'Isolated Test Logging Emulator' }
];

const EMULATOR_SUITES = [
  ['tests/emulator_isolation_safety.test.mjs'],
  ['tests/attendance_bulk_backend.test.mjs'],
  ['tests/phase_3b1b_attendance_validation.test.mjs'],
  ['tests/phase_3b2b_query_efficiency.test.mjs'],
  ['tests/phase_3b2b1_batch3_allocation_rules.test.mjs'],
  ['tests/phase_3b2b1_batch4_cross_service_auth.test.mjs', '--with-emulators'],
  ['tests/batch_f2_demo_fixtures_and_seed.test.mjs', '--with-emulators'],
  ['tests/attendance_integrity_regression.test.mjs'],
  ['tests/attendance_rules.test.mjs'],
  ['tests/faculty_allocation_system.test.mjs'],
  ['tests/director_timetable_management.test.mjs'],
  ['tests/student_approval_rules.test.mjs'],
  ['tests/timetable_backend.test.mjs'],
  ['tests/timetable_e2e_verification.test.mjs'],
  ['tests/timetable_live_integration.test.mjs']
];

function checkPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

function buildSanitizedChildEnv() {
  const allowKeys = [
    'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC',
    'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
    'LOCALAPPDATA', 'APPDATA', 'JAVA_HOME', 'NUMBER_OF_PROCESSORS',
    'PROGRAMFILES', 'ProgramFiles', 'PROGRAMFILES(X86)', 'ProgramFiles(x86)'
  ];
  const clean = {};
  for (const key of allowKeys) {
    if (process.env[key] !== undefined) clean[key] = process.env[key];
  }
  clean.NODE_ENV = 'test';
  clean.SANGAM_TEST_EMULATOR_MODE = 'true';
  clean.FIREBASE_PROJECT_ID = 'demo-sangam-test';
  clean.GOOGLE_CLOUD_PROJECT = 'demo-sangam-test';
  clean.GCLOUD_PROJECT = 'demo-sangam-test';
  clean.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:19099';
  clean.FIRESTORE_EMULATOR_HOST = '127.0.0.1:18080';
  return clean;
}

function runInnerSuites() {
  const failed = [];
  for (const args of EMULATOR_SUITES) {
    const label = args.join(' ');
    console.log(`\n[test:emulators] Running ${label}...`);
    const res = spawnSync(process.execPath, args, {
      cwd: REPO_ROOT,
      env: buildSanitizedChildEnv(),
      stdio: 'inherit'
    });
    if (res.status !== 0) {
      failed.push({ label, code: res.status ?? 1 });
      console.error(`[test:emulators] FAILED: ${label} (exit ${res.status ?? 1})`);
    } else {
      console.log(`[test:emulators] PASSED: ${label}`);
    }
  }
  console.log('\n[test:emulators] ====================================');
  console.log(`[test:emulators] Suites passed: ${EMULATOR_SUITES.length - failed.length} / ${EMULATOR_SUITES.length}`);
  if (failed.length > 0) {
    console.error('[test:emulators] Failed suites:', failed.map((f) => f.label).join(', '));
    process.exit(1);
  }
  process.exit(0);
}

function cleanupDebugLog(hadDebugLog, debugLogPath) {
  if (!hadDebugLog && fs.existsSync(debugLogPath)) {
    try {
      fs.unlinkSync(debugLogPath);
    } catch {
      // non-fatal
    }
  }
}

if (process.argv.includes('--inner')) {
  runInnerSuites();
} else {
  const main = async () => {
    if (!fs.existsSync(FIREBASE_BIN)) {
      throw new Error('Missing local firebase-tools dependency. Run `npm ci` first.');
    }
    if (!fs.existsSync(FIREBASE_TEST_CONFIG)) {
      throw new Error('Missing firebase.test.json.');
    }

    // Fail fast if any dedicated test port is already occupied (never kill unrelated processes)
    const occupied = [];
    for (const entry of TEST_PORTS) {
      const free = await checkPortFree(entry.port);
      if (!free) occupied.push(`${entry.name} (127.0.0.1:${entry.port})`);
    }
    if (occupied.length > 0) {
      throw new Error(
        `Dedicated test emulator port(s) already in use:\n  - ${occupied.join('\n  - ')}\nRefusing to terminate unrelated processes.`
      );
    }

    const debugLogPath = path.join(REPO_ROOT, 'firestore-debug.log');
    const hadDebugLog = fs.existsSync(debugLogPath);
    const scriptPath = fileURLToPath(import.meta.url);
    const innerCommand = `"${process.execPath}" "${scriptPath}" --inner`;

    let child = null;
    let shuttingDown = false;

    const forwardSignal = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.warn(`\n[test:emulators] Received ${signal}; shutting down isolated test emulator child...`);
      if (child && !child.killed) {
        try {
          child.kill('SIGINT');
        } catch {
          try {
            child.kill();
          } catch {
            // ignore
          }
        }
      }
    };

    process.once('SIGINT', () => forwardSignal('SIGINT'));
    process.once('SIGTERM', () => forwardSignal('SIGTERM'));

    let exitCode = 1;
    try {
      exitCode = await new Promise((resolve, reject) => {
        child = spawn(
          process.execPath,
          [
            FIREBASE_BIN,
            'emulators:exec',
            '--config', FIREBASE_TEST_CONFIG,
            '--only', 'auth,firestore',
            '--project', 'demo-sangam-test',
            innerCommand
          ],
          {
            cwd: REPO_ROOT,
            env: buildSanitizedChildEnv(),
            stdio: 'inherit'
          }
        );
        child.once('error', reject);
        child.once('close', (code, signal) => {
          if (signal) resolve(1);
          else resolve(code ?? 1);
        });
      });
    } finally {
      cleanupDebugLog(hadDebugLog, debugLogPath);
    }

    process.exit(exitCode);
  };

  main().catch((err) => {
    console.error(`[test:emulators] ERROR: ${err.message}`);
    process.exit(1);
  });
}
