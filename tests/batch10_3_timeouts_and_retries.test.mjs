import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const {
  TIMEOUT_CATEGORIES,
  parseRetryAfterMs,
  isRateLimit403Body,
  driveFetch,
  readResponseWithTimeout
} = await import('../server/utils/driveFetch.js');

describe('Batch 10.3 — FD-017 Centralized Timeouts, Retries & Body-Read Protection', () => {
  it('10.3.1 zero raw fetch() calls remain inside server/services/googleDriveService.js', () => {
    const src = fs.readFileSync('server/services/googleDriveService.js', 'utf8');
    const rawMatches = src.match(/\bfetch\(/g) || [];
    assert.equal(rawMatches.length, 0, `Expected 0 raw fetch() calls in googleDriveService.js, found ${rawMatches.length}`);
  });

  it('10.3.2 TIMEOUT_CATEGORIES exposes operation-specific caps with OAUTH < 15s refresh lease', () => {
    assert.ok(TIMEOUT_CATEGORIES.OAUTH < 15_000, 'OAUTH timeout must stay below 15s refresh lease TTL');
    assert.ok(TIMEOUT_CATEGORIES.PERMISSION <= 15_000);
    assert.ok(TIMEOUT_CATEGORIES.UPLOAD >= 15_000);
    assert.ok(TIMEOUT_CATEGORIES.DOWNLOAD >= 15_000);
  });

  it('10.3.3 parseRetryAfterMs parses seconds, HTTP-date, caps at maxWaitMs, rejects invalid', () => {
    assert.equal(parseRetryAfterMs('2', 5000), 2000);
    assert.equal(parseRetryAfterMs('99', 3000), 3000);
    assert.equal(parseRetryAfterMs('not-a-date', 3000), null);
    assert.equal(parseRetryAfterMs('', 3000), null);
    const future = new Date(Date.now() + 1000).toUTCString();
    const ms = parseRetryAfterMs(future, 5000);
    assert.ok(ms !== null && ms >= 0 && ms <= 5000);
  });

  it('10.3.4 timeout before headers throws 504 DRIVE_TIMEOUT without leaking Authorization header', async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async (_url, opts) => new Promise((_res, rej) => {
      opts.signal.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        rej(e);
      });
    });
    try {
      await assert.rejects(
        () => driveFetch('https://example.invalid/drive', { headers: { Authorization: 'Bearer super-secret' } }, { timeoutMs: 40, retries: 0 }),
        (e) => e.statusCode === 504 && e.code === 'DRIVE_TIMEOUT' && !e.message.includes('super-secret')
      );
    } finally {
      globalThis.fetch = orig;
    }
  });

  it('10.3.5 caller cancellation throws 499 REQUEST_CANCELLED immediately', async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => driveFetch('https://example.invalid/drive', { signal: ac.signal }, { timeoutMs: 5000, retries: 2 }),
      (e) => e.statusCode === 499 && e.code === 'REQUEST_CANCELLED'
    );
  });

  it('10.3.6 idempotent GET retries transient 429 and 503 with Retry-After and succeeds', async () => {
    const orig = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 429, headers: new Headers({ 'retry-after': '0' }), clone: () => ({ text: async () => '' }) };
      if (calls === 2) return { ok: false, status: 503, headers: new Headers(), clone: () => ({ text: async () => '' }) };
      return { ok: true, status: 200, json: async () => ({ id: 'ok' }) };
    };
    try {
      const res = await driveFetch('https://example.invalid/meta', {}, { timeoutMs: 1000, retries: 2, baseBackoffMs: 10 });
      assert.equal(res.status, 200);
      assert.equal(calls, 3);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it('10.3.7 permanent 400 and authz 403 are NOT retried; rateLimitExceeded 403 IS retried', async () => {
    assert.equal(isRateLimit403Body('{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}'), true);
    assert.equal(isRateLimit403Body('{"error":{"errors":[{"reason":"insufficientPermissions"}]}}'), false);

    const orig = globalThis.fetch;
    try {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return { ok: false, status: 403, headers: new Headers(), clone: () => ({ text: async () => 'insufficientPermissions' }) };
      };
      const rPerm = await driveFetch('https://example.invalid/authz', {}, { timeoutMs: 500, retries: 2, baseBackoffMs: 10 });
      assert.equal(rPerm.status, 403);
      assert.equal(calls, 1, 'authz 403 must NOT retry');

      calls = 0;
      globalThis.fetch = async () => {
        calls++;
        if (calls === 1) return { ok: false, status: 403, headers: new Headers(), clone: () => ({ text: async () => 'userRateLimitExceeded' }) };
        return { ok: true, status: 200 };
      };
      const rRl = await driveFetch('https://example.invalid/rl', {}, { timeoutMs: 500, retries: 1, baseBackoffMs: 10 });
      assert.equal(rRl.status, 200);
      assert.equal(calls, 2, 'rateLimitExceeded 403 SHOULD retry');
    } finally {
      globalThis.fetch = orig;
    }
  });

  it('10.3.8 stalled response body read times out cleanly via readResponseWithTimeout', async () => {
    let cancelled = false;
    const stalledRes = {
      body: { cancel() { cancelled = true; } },
      arrayBuffer: () => new Promise(() => {}) // never resolves
    };
    await assert.rejects(
      () => readResponseWithTimeout(stalledRes, 'arrayBuffer', 40),
      (e) => e.statusCode === 504 && e.code === 'DRIVE_TIMEOUT'
    );
    assert.equal(cancelled, true, 'must cancel stalled response body stream');
  });

  it('10.3.9 overall deadlineAt stops retrying before exceeding deadline', async () => {
    const orig = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return { ok: false, status: 503, headers: new Headers(), clone: () => ({ text: async () => '' }) };
    };
    try {
      await assert.rejects(
        () => driveFetch('https://example.invalid/dl', {}, { timeoutMs: 500, retries: 3, baseBackoffMs: 50, deadlineAt: Date.now() - 5 }),
        (e) => e.statusCode === 504 && e.code === 'DRIVE_TIMEOUT'
      );
      assert.equal(calls, 0);
    } finally {
      globalThis.fetch = orig;
    }
  });
});
