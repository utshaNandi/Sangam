import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createDiffAuditor } = require('../scripts/diff_audit.cjs');

let passed = 0;
let failed = 0;

function run(name, fn) {
  try {
    fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    failed++;
  }
}

console.log('\n======================================================');
console.log(' DIFF AUDIT LARGE DIFF & STREAMING REGRESSION TESTS');
console.log('======================================================\n');

run('1. Streaming auditor handles >2MB clean diff without error', () => {
  const auditor = createDiffAuditor();
  auditor.processLine('diff --git a/big.txt b/big.txt');
  auditor.processLine('+++ b/big.txt');
  auditor.processLine('@@ -0,0 +1,25000 @@');
  const padding = '+'.padEnd(100, 'a'); // 100 bytes/line x 25,000 = 2.5 MB
  for (let i = 0; i < 25000; i++) {
    auditor.processLine(padding);
  }
  assert.strictEqual(auditor.getFindings().length, 0);
});

run('2. Streaming auditor detects synthetic secret at tail of >2MB diff', () => {
  const auditor = createDiffAuditor();
  auditor.processLine('diff --git a/server/leak.js b/server/leak.js');
  auditor.processLine('+++ b/server/leak.js');
  auditor.processLine('@@ -0,0 +1,25001 @@');
  const padding = '+'.padEnd(100, 'b');
  for (let i = 0; i < 25000; i++) {
    auditor.processLine(padding);
  }
  auditor.processLine('+const token = "ghp_' + 'A'.repeat(36) + '";');
  const findings = auditor.getFindings();
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].file, 'server/leak.js');
  assert.strictEqual(findings[0].line, 25001);
});

run('3. Real git repo with >2MB staged diff passes cleanly via streaming CLI (no ENOBUFS)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-diff-audit-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    const bigFile = path.join(tmpDir, 'large_clean.txt');
    const chunk = ('clean data line without any secrets 0123456789\n').repeat(50000); // ~2.35 MB
    fs.writeFileSync(bigFile, chunk, 'utf8');
    execFileSync('git', ['add', 'large_clean.txt'], { cwd: tmpDir, stdio: 'ignore' });

    const scriptPath = path.resolve('scripts/diff_audit.cjs');
    const res = spawnSync(process.execPath, [scriptPath, '--staged'], {
      cwd: tmpDir,
      encoding: 'utf8'
    });
    assert.strictEqual(res.status, 0, `Expected exit 0, got ${res.status}: ${res.stderr}`);
    assert.ok(res.stdout.includes('AUDIT PASSED'), 'Expected AUDIT PASSED message');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

run('4. Scanner fails closed (exit 1) when invoked outside a git repository', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-diff-nogit-'));
  try {
    const scriptPath = path.resolve('scripts/diff_audit.cjs');
    const res = spawnSync(process.execPath, [scriptPath, '--staged'], {
      cwd: tmpDir,
      encoding: 'utf8'
    });
    assert.strictEqual(res.status, 1, `Expected fail-closed exit 1, got ${res.status}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
