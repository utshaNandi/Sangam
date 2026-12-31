/**
 * Single-Command Windows-Compatible Frontend Demo Environment Launcher (`npm run dev:frontend`).
 *
 * Orchestrates ONLY isolated, credential-free loopback services for `demo-sangam-local`:
 *   - Firebase Auth Emulator:      http://127.0.0.1:9099
 *   - Cloud Firestore Emulator:    http://127.0.0.1:8080
 *   - Firebase Emulator UI:        http://127.0.0.1:4000
 *   - Express Demo Backend:        http://127.0.0.1:3002
 *   - Vite Frontend (HMR):         http://127.0.0.1:5174
 *
 * SAFETY:
 *   - Requires zero Firebase login, zero gcloud/ADC, zero Vercel access, zero .env files.
 *   - Strips all cloud/production/credential env vars from child processes.
 *   - Checks all 5 ports first and exits cleanly without killing unrelated processes.
 *   - Preserves developer edits across clean restarts via `.emulator-data/firebase-export/`.
 *   - Cleans up only processes spawned by this launcher on Ctrl+C or failure.
 */

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEMO_CONFIG,
  DEMO_PROJECT_ID,
  assertSafeDemoConfig
} from '../src/firebase/demoConfig.js';
import { verifyDemoBackendIdentity } from '../src/firebase/demoGuard.js';
import { DEMO_DEFAULT_PASSWORD, DEMO_ACCOUNTS } from './fixtures/demoAcademicData.mjs';
import { MockGoogleDriveAdapter, DEFAULT_MOCK_DRIVE_ROOT } from './demo_drive_adapter.mjs';

const SEED_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'seed_demo_data.mjs');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const EMULATOR_DATA_DIR = path.join(REPO_ROOT, '.emulator-data');
export const EMULATOR_EXPORT_DIR = path.join(EMULATOR_DATA_DIR, 'firebase-export');
const FIREBASE_BIN = path.join(REPO_ROOT, 'node_modules', 'firebase-tools', 'lib', 'bin', 'firebase.js');
const VITE_BIN = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const SERVER_ENTRY = path.join(REPO_ROOT, 'server.js');

const REQUIRED_PORTS = [
  { port: 9099, name: 'Firebase Auth Emulator' },
  { port: 8080, name: 'Cloud Firestore Emulator' },
  { port: 4000, name: 'Firebase Emulator UI' },
  { port: 3002, name: 'Sangam Demo Backend' },
  { port: 5174, name: 'Sangam Demo Frontend (Vite)' }
];

const ALLOWLISTED_OS_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'SYSTEMDRIVE',
  'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'HOMEDRIVE',
  'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'JAVA_HOME', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'OS', 'LANG', 'LC_ALL', 'TERM', 'COLORTERM'
];

/**
 * Constructs a strictly sanitized environment for demo child processes.
 * Strips all production, cloud, ADC, API key, encryption, and Vite/Vercel env vars.
 */
export function buildCleanDemoChildEnv(baseEnv = process.env) {
  const clean = {};
  for (const key of ALLOWLISTED_OS_KEYS) {
    if (baseEnv[key] !== undefined) {
      clean[key] = baseEnv[key];
    }
  }
  clean.NODE_ENV = 'development';
  clean.SANGAM_DEMO_MODE = 'true';
  clean.FIREBASE_PROJECT_ID = DEMO_PROJECT_ID;
  clean.FIREBASE_AUTH_EMULATOR_HOST = DEMO_CONFIG.authEmulatorHost;
  clean.FIRESTORE_EMULATOR_HOST = DEMO_CONFIG.firestoreEmulatorHost;
  clean.PORT = String(DEMO_CONFIG.backendPort);
  clean.BIND_HOST = DEMO_CONFIG.backendHost;
  return clean;
}

function parseMajorVersion(raw) {
  const m = String(raw || '').match(/(\d+)/);
  return m ? Number(m[1]) : 0;
}

export function checkPrerequisites() {
  assertSafeDemoConfig(DEMO_CONFIG);

  // 1. Node.js >= 20
  const nodeMajor = parseMajorVersion(process.versions.node);
  if (nodeMajor < 20) {
    throw new Error(
      `Incompatible Node.js version (${process.versions.node}). Install Node.js 20 LTS or newer.`
    );
  }

  // 2. Java >= 11 (required by Firestore Emulator)
  let javaVersionRaw = '';
  try {
    // `java -version` writes to stderr
    execFileSync('java', ['-version'], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  } catch (err) {
    javaVersionRaw = `${err?.stderr || ''}\n${err?.stdout || ''}`;
    if (!/version/i.test(javaVersionRaw)) {
      throw new Error(
        'Java is required to run the local Cloud Firestore Emulator, but `java` was not found in PATH. Install Temurin OpenJDK 17 or 21+ and restart your terminal.',
        { cause: err }
      );
    }
  }
  // Successful execution puts version in stderr via child_process if captured separately
  if (!javaVersionRaw) {
    try {
      const res = execFileSync(process.execPath, ['-e', "const cp=require('child_process'); const r=cp.spawnSync('java',['-version'],{encoding:'utf8'}); process.stdout.write((r.stderr||'')+(r.stdout||''));"], { encoding: 'utf8' });
      javaVersionRaw = res;
    } catch {
      javaVersionRaw = '';
    }
  }
  const javaMatch = javaVersionRaw.match(/version\s+"(\d+)(?:\.(\d+))?/i);
  const javaMajor = javaMatch
    ? (Number(javaMatch[1]) === 1 && javaMatch[2] ? Number(javaMatch[2]) : Number(javaMatch[1]))
    : 0;
  if (javaMajor > 0 && javaMajor < 11) {
    throw new Error(
      `Incompatible Java version detected (Java ${javaMajor}). Firestore Emulator requires Java 11 or newer (recommended: Java 17 or 21 LTS).`
    );
  }

  // 3. Local pinned dependencies (no global Firebase CLI required)
  if (!fs.existsSync(FIREBASE_BIN)) {
    throw new Error('Missing local firebase-tools dependency. Run `npm ci` in the repository root.');
  }
  if (!fs.existsSync(VITE_BIN)) {
    throw new Error('Missing local vite dependency. Run `npm ci` in the repository root.');
  }
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error('Missing server.js in repository root.');
  }

  return { nodeVersion: process.versions.node, javaMajor: javaMajor || 'detected' };
}

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

async function checkPortsAvailable() {
  const occupied = [];
  for (const entry of REQUIRED_PORTS) {
    const free = await isPortFree(entry.port, '127.0.0.1');
    if (!free) occupied.push(entry);
  }
  if (occupied.length > 0) {
    const lines = occupied.map((o) => `  - Port ${o.port} (${o.name})`).join('\n');
    throw new Error(
      `Cannot start frontend demo mode because required loopback ports are already in use:\n${lines}\n` +
      'No unrelated processes were terminated. Stop the process using those ports and re-run `npm run dev:frontend`.'
    );
  }
}

async function waitForHttpOk(url, label, timeoutMs = 45000, isAborted = () => false) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (isAborted()) {
      throw new Error(`${label} startup aborted because a required service exited early.`);
    }
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 1500);
      const res = await fetch(url, { method: 'GET', signal: controller.signal });
      clearTimeout(t);
      if (res.ok) return;
    } catch {
      // keep polling until timeout
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for ${label} at ${url} after ${Math.round(timeoutMs / 1000)}s.`);
}

function killProcessTree(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || !child.pid) {
      return resolve();
    }
    if (process.platform === 'win32') {
      // Kill ONLY this spawned child's process tree (e.g. firebase wrapper + its Java emulator child)
      try {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        // Process already exited
      }
      return resolve();
    }
    try {
      child.kill('SIGTERM');
    } catch {
      return resolve();
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

let exportInFlightPromise = null;

/**
 * Validates that an emulator export directory contains a readable manifest
 * and the expected Firestore / Auth export metadata files.
 */
export function verifyExportSnapshot(exportDir) {
  try {
    const manifestPath = path.join(exportDir, 'firebase-export-metadata.json');
    if (!fs.existsSync(manifestPath)) return { valid: false, reason: 'missing manifest' };
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!manifest || typeof manifest !== 'object') return { valid: false, reason: 'invalid manifest JSON' };
    if (manifest.firestore?.metadata_file) {
      const fsMeta = path.join(exportDir, manifest.firestore.metadata_file);
      if (!fs.existsSync(fsMeta)) return { valid: false, reason: 'missing firestore metadata' };
    } else if (manifest.firestore?.path) {
      const fsMeta = path.join(exportDir, manifest.firestore.path, 'firestore_export.overall_export_metadata');
      if (!fs.existsSync(fsMeta)) return { valid: false, reason: 'missing firestore overall metadata' };
    }
    if (manifest.auth?.path) {
      const authAccounts = path.join(exportDir, manifest.auth.path, 'accounts.json');
      if (!fs.existsSync(authAccounts)) return { valid: false, reason: 'missing auth accounts.json' };
    }
    return { valid: true, manifest };
  } catch (err) {
    return { valid: false, reason: err?.message || 'corrupt snapshot' };
  }
}

/**
 * Safely swaps a validated staged snapshot directory into `targetDir` without
 * destroying the previous valid snapshot if copying or renaming fails.
 */
export function atomicSwapExportDirectory(stagedDir, targetDir) {
  const check = verifyExportSnapshot(stagedDir);
  if (!check.valid) {
    throw new Error(`Refusing to overwrite demo export with incomplete snapshot (${check.reason}).`);
  }
  const parent = path.dirname(targetDir);
  const base = path.basename(targetDir);
  const nextDir = path.join(parent, `${base}.next-${process.pid}-${Date.now()}`);
  const prevDir = path.join(parent, `${base}.prev-${process.pid}-${Date.now()}`);
  fs.mkdirSync(parent, { recursive: true });
  fs.cpSync(stagedDir, nextDir, { recursive: true, force: true });
  const nextCheck = verifyExportSnapshot(nextDir);
  if (!nextCheck.valid) {
    fs.rmSync(nextDir, { recursive: true, force: true });
    throw new Error(`Copied snapshot failed verification (${nextCheck.reason}).`);
  }
  const hadExisting = fs.existsSync(targetDir);
  const renameWithTransientRetry = (fromPath, toPath) => {
    const maxAttempts = 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        fs.renameSync(fromPath, toPath);
        return;
      } catch (err) {
        const isTransient = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (!isTransient || attempt === maxAttempts) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150 * attempt);
      }
    }
  };
  try {
    if (hadExisting) {
      renameWithTransientRetry(targetDir, prevDir);
    }
    renameWithTransientRetry(nextDir, targetDir);
    if (hadExisting && fs.existsSync(prevDir)) {
      fs.rmSync(prevDir, { recursive: true, force: true });
    }
    return true;
  } catch (err) {
    // Restore previous valid snapshot if swap failed midway
    if (hadExisting && fs.existsSync(prevDir) && !fs.existsSync(targetDir)) {
      try { renameWithTransientRetry(prevDir, targetDir); } catch { /* preserve prevDir for manual recovery */ }
    }
    if (fs.existsSync(nextDir)) {
      try { fs.rmSync(nextDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw err;
  }
}

export async function exportEmulatorStateCleanly({
  exportUrl = 'http://127.0.0.1:4400/_admin/export',
  exportDir = EMULATOR_EXPORT_DIR,
  fetchImpl = globalThis.fetch,
  quiet = false,
  allowedStagingRoot = REPO_ROOT
} = {}) {
  if (exportInFlightPromise) {
    return await exportInFlightPromise;
  }
  exportInFlightPromise = (async () => {
    try {
      if (!quiet) {
        console.log('[dev:frontend] Exporting demo emulator state to .emulator-data/firebase-export/...');
      }
      const res = await fetchImpl(exportUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: exportDir, initiatedBy: 'sangam-dev-frontend' })
      });
      if (res.ok) {
        const verified = verifyExportSnapshot(exportDir);
        if (verified.valid) {
          if (!quiet) console.log('[dev:frontend] Export saved and verified cleanly.');
          return true;
        }
        console.warn(`[dev:frontend] Warning: export returned HTTP 200 but snapshot failed verification (${verified.reason}).`);
        return false;
      }
      const errBody = await res.text();
      // On Windows, Firebase Emulator Hub frequently throws EPERM on cross-folder fs.rename()
      // after writing a complete snapshot to `<repoRoot>/firebase-export-*`.
      const match = errBody.match(/rename '([^']*firebase-export-[^']+)'/i);
      if (match && match[1]) {
        const stagedDir = path.resolve(match[1]);
        const safeBase = path.resolve(allowedStagingRoot) + path.sep;
        if (stagedDir.startsWith(safeBase) && verifyExportSnapshot(stagedDir).valid) {
          atomicSwapExportDirectory(stagedDir, exportDir);
          fs.rmSync(stagedDir, { recursive: true, force: true });
          if (!quiet) console.log('[dev:frontend] Export saved cleanly (atomic swap from Windows staging directory).');
          return true;
        }
      }
      console.warn(`[dev:frontend] Warning: export returned HTTP ${res.status}: ${errBody}`);
      return false;
    } catch (expErr) {
      console.warn(`[dev:frontend] Warning: could not export emulator state (${expErr?.message || expErr}).`);
      return false;
    } finally {
      exportInFlightPromise = null;
    }
  })();
  return await exportInFlightPromise;
}

function hasValidEmulatorExport() {
  return verifyExportSnapshot(EMULATOR_EXPORT_DIR).valid;
}

function printBanner() {
  const dir = DEMO_ACCOUNTS.find((a) => a.uid === 'demo-dir-001');
  const fac1 = DEMO_ACCOUNTS.find((a) => a.uid === 'demo-fac-001');
  const fac2 = DEMO_ACCOUNTS.find((a) => a.uid === 'demo-fac-002');
  const fac3 = DEMO_ACCOUNTS.find((a) => a.uid === 'demo-fac-003');
  const stu1 = DEMO_ACCOUNTS.find((a) => a.uid === 'demo-stu-001');
  const pendStu = DEMO_ACCOUNTS.find((a) => a.uid === 'demo-pend-stu-001');
  const pendFac = DEMO_ACCOUNTS.find((a) => a.uid === 'demo-pend-fac-001');

  console.log('\n==============================================================');
  console.log('  Sangam Offline Frontend Demo Environment — READY');
  console.log('==============================================================');
  console.log(`  Project ID (isolated):   ${DEMO_PROJECT_ID}`);
  console.log(`  Frontend (Vite + HMR):   http://127.0.0.1:${DEMO_CONFIG.frontendPort}`);
  console.log(`  Demo Backend API:        http://127.0.0.1:${DEMO_CONFIG.backendPort}`);
  console.log(`  Auth Emulator:           http://${DEMO_CONFIG.authEmulatorHost}`);
  console.log(`  Firestore Emulator:      http://${DEMO_CONFIG.firestoreEmulatorHost}`);
  console.log(`  Emulator UI:             http://${DEMO_CONFIG.emulatorUiHost}`);
  console.log('--------------------------------------------------------------');
  console.log(`  Demo Password (all):     ${DEMO_DEFAULT_PASSWORD}`);
  console.log(`  Director:                ${dir.email}`);
  console.log(`  Faculty (Drive ON):      ${fac1.email}`);
  console.log(`  Faculty (Drive OFF):     ${fac2.email}`);
  console.log(`  Faculty (No Allocs):     ${fac3.email}`);
  console.log(`  Student (CS 2Y Sec A):   ${stu1.email} (student01..12)`);
  console.log(`  Pending Student:         ${pendStu.email}`);
  console.log(`  Pending Faculty:         ${pendFac.email}`);
  console.log('--------------------------------------------------------------');
  console.log('  Normal dev (5173/3001):  Untouched & isolated');
  console.log('  External Google/AI:      Disabled (offline Mock Drive only)');
  console.log('  Reset dummy data:        npm run dev:reset');
  console.log('  Stop all demo services:  Press Ctrl+C');
  console.log('==============================================================\n');
}

async function main() {
  console.log('[dev:frontend] Checking prerequisites...');
  const prereq = checkPrerequisites();
  console.log(`[dev:frontend] Node ${prereq.nodeVersion}, Java ${prereq.javaMajor} — OK`);

  console.log('[dev:frontend] Checking dedicated demo ports (9099, 8080, 4000, 3002, 5174)...');
  await checkPortsAvailable();
  console.log('[dev:frontend] All 5 demo ports are available.');

  fs.mkdirSync(EMULATOR_DATA_DIR, { recursive: true });
  const cleanEnv = buildCleanDemoChildEnv(process.env);
  const children = [];
  let shuttingDown = false;
  let startupFailed = false;
  let emulatorsReady = false;
  let periodicExportTimer = null;
  let periodicPartCleanupTimer = null;

  const shutdown = async (reason = 'signal', exitCode = 0, { skipExport = false } = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (periodicExportTimer) {
      clearInterval(periodicExportTimer);
      periodicExportTimer = null;
    }
    if (periodicPartCleanupTimer) {
      clearInterval(periodicPartCleanupTimer);
      periodicPartCleanupTimer = null;
    }
    console.log(`\n[dev:frontend] Stopping demo services (${reason})...`);
    // Flush emulator state on graceful shutdown AND on non-emulator child exits
    // (e.g., backend-only or Vite restart/crash) so Firestore writes never lag behind disk files.
    if (emulatorsReady && !skipExport) {
      await exportEmulatorStateCleanly();
    }
    // Stop Vite first, then demo backend, then emulators
    const reversed = [...children].reverse();
    for (const item of reversed) {
      if (item.child.exitCode !== null) continue;
      await killProcessTree(item.child);
    }
    console.log('[dev:frontend] All spawned demo services stopped.');
    process.exit(exitCode);
  };

  process.on('SIGINT', () => { void shutdown('Ctrl+C', 0); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM', 0); });

  const spawnTracked = (name, args, { prefix }) => {
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const forward = (stream, isErr) => {
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        for (const line of String(chunk).split(/\r?\n/)) {
          if (!line.trim()) continue;
          if (isErr) console.error(`[${prefix}] ${line}`);
          else console.log(`[${prefix}] ${line}`);
        }
      });
    };
    forward(child.stdout, false);
    forward(child.stderr, true);
    child.on('exit', (code, signal) => {
      if (!shuttingDown) {
        startupFailed = true;
        console.error(`[dev:frontend] ${name} exited unexpectedly (code=${code}, signal=${signal}).`);
        const isEmulatorExit = name === 'Firebase Emulators';
        void shutdown(`${name} exited`, 1, { skipExport: isEmulatorExit });
      }
    });
    children.push({ name, child });
    return child;
  };

  try {
    // 1. Start Firebase Auth + Firestore Emulators (with persistence if export exists)
    const emuArgs = [
      FIREBASE_BIN,
      'emulators:start',
      '--only', 'auth,firestore',
      '--project', DEMO_PROJECT_ID,
      '--export-on-exit', EMULATOR_EXPORT_DIR
    ];
    if (hasValidEmulatorExport()) {
      console.log('[dev:frontend] Found saved demo data in .emulator-data/firebase-export/ — importing...');
      emuArgs.push('--import', EMULATOR_EXPORT_DIR);
    } else {
      console.log('[dev:frontend] No prior demo export found — starting fresh emulators...');
    }
    spawnTracked('Firebase Emulators', emuArgs, { prefix: 'emulators' });

    await waitForHttpOk(`http://${DEMO_CONFIG.authEmulatorHost}/`, 'Firebase Auth Emulator', 45000, () => startupFailed || shuttingDown);
    await waitForHttpOk(`http://${DEMO_CONFIG.firestoreEmulatorHost}/`, 'Cloud Firestore Emulator', 45000, () => startupFailed || shuttingDown);
    await waitForHttpOk(`http://${DEMO_CONFIG.emulatorUiHost}/`, 'Firebase Emulator UI', 45000, () => startupFailed || shuttingDown);
    emulatorsReady = true;

    // 2. Idempotently seed synthetic dataset in a sanitized child process
    // (guarantees zero .env/.env.local loading and exact demo emulator env vars)
    console.log('[dev:frontend] Initializing synthetic dataset (idempotent)...');
    execFileSync(process.execPath, [SEED_SCRIPT], {
      cwd: REPO_ROOT,
      env: cleanEnv,
      stdio: 'inherit'
    });

    // 3. Start isolated Express demo backend on 127.0.0.1:3002
    console.log('[dev:frontend] Starting isolated demo backend on http://127.0.0.1:3002...');
    spawnTracked('Demo Backend', [SERVER_ENTRY], { prefix: 'backend' });
    await waitForHttpOk(`http://127.0.0.1:${DEMO_CONFIG.backendPort}/api/health`, 'Sangam Demo Backend', 20000, () => startupFailed || shuttingDown);

    // 4. Verify backend identity is genuinely offline demo mode for demo-sangam-local
    const verified = await verifyDemoBackendIdentity(DEMO_CONFIG.backendOrigin);
    console.log(`[dev:frontend] Verified backend identity: projectId='${verified.projectId}', authMode='${verified.authMode}'.`);

    // 5. Start Vite frontend in explicit `frontend-demo` mode on 127.0.0.1:5174
    console.log('[dev:frontend] Starting Vite frontend (frontend-demo mode) on http://127.0.0.1:5174...');
    spawnTracked('Vite Frontend', [VITE_BIN, '--mode', 'frontend-demo'], { prefix: 'frontend' });
    await waitForHttpOk(`http://127.0.0.1:${DEMO_CONFIG.frontendPort}/`, 'Sangam Demo Frontend', 25000, () => startupFailed || shuttingDown);

    // Periodic write-through snapshot (every 2 min) minimizes data loss on unexpected termination
    periodicExportTimer = setInterval(() => {
      if (!shuttingDown && emulatorsReady) {
        void exportEmulatorStateCleanly({ quiet: true });
      }
    }, 120000);
    if (typeof periodicExportTimer.unref === 'function') {
      periodicExportTimer.unref();
    }

    // Safe startup + periodic (30 min) cleanup of >=24h abandoned demo .part files ONLY
    const runDemoPartCleanup = () => {
      try {
        const adapter = new MockGoogleDriveAdapter({ rootDir: DEFAULT_MOCK_DRIVE_ROOT, env: cleanEnv });
        const summary = adapter.cleanupExpiredPartFiles({ maxAgeMs: 24 * 60 * 60 * 1000, dryRun: false });
        if (summary.removedCount > 0) {
          console.log(`[dev:frontend] Cleaned ${summary.removedCount} expired (>24h) abandoned demo .part file(s).`);
        }
      } catch {
        // Non-fatal demo housekeeping
      }
    };
    runDemoPartCleanup();
    periodicPartCleanupTimer = setInterval(() => {
      if (!shuttingDown) runDemoPartCleanup();
    }, 30 * 60 * 1000);
    if (typeof periodicPartCleanupTimer.unref === 'function') {
      periodicPartCleanupTimer.unref();
    }

    printBanner();
  } catch (err) {
    console.error(`[dev:frontend] Startup failed: ${err.message}`);
    await shutdown('startup failure', 1);
  }
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectExecution) {
  main().catch((err) => {
    console.error(`[dev:frontend] FATAL: ${err.message}`);
    process.exit(1);
  });
}
