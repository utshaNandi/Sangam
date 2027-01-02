import './helpers/offlineEnv.mjs';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.TEST_MODE = 'true';
process.env.TOKEN_ENCRYPTION_KEY = 'd'.repeat(64);
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
delete process.env.SANGAM_DEMO_MODE;
delete process.env.LOCAL_DEMO_DRIVE_MODE;

const { GoogleDriveService } = await import('../server/services/googleDriveService.js');
const { encrypt } = await import('../server/services/encryptionService.js');
const { driveSyncCache, buildDriveCacheKey } = await import('../server/services/driveSyncCache.js');

class TxMockFirestore {
  constructor() { this.cols = new Map(); }
  _col(name) {
    if (!this.cols.has(name)) this.cols.set(name, new Map());
    return this.cols.get(name);
  }
  _ref(col, id) {
    const self = this;
    return {
      id,
      async get() {
        const m = self._col(col);
        if (!m.has(id)) return { exists: false, id, data: () => undefined, ref: this };
        return { exists: true, id, data: () => structuredClone(m.get(id)), ref: this };
      },
      async set(data, opts = {}) {
        const m = self._col(col);
        const next = opts.merge && m.has(id)
          ? { ...structuredClone(m.get(id)), ...structuredClone(data) }
          : structuredClone(data);
        m.set(id, next);
      },
      async delete() { self._col(col).delete(id); }
    };
  }
  collection(name) {
    return { doc: (id) => this._ref(name, id) };
  }
  async runTransaction(fn) {
    // Simple serialized tx mock ensuring atomic read-modify-write per call
    const queue = this._txChain || Promise.resolve();
    let release;
    this._txChain = new Promise((r) => { release = r; });
    await queue;
    try {
      return await fn({
        get: (r) => r.get(),
        set: (r, d, o) => r.set(d, o),
        delete: (r) => r.delete()
      });
    } finally {
      release();
    }
  }
}

function seedConnected(db, uid, opts = {}) {
  const ea = encrypt(opts.accessToken || 'old-access');
  const er = encrypt(opts.refreshToken || 'valid-refresh-1');
  return db.collection('faculty_storage_integrations').doc(uid).set({
    facultyUid: uid,
    provider: 'google',
    status: opts.status || 'connected',
    googleAccountId: opts.googleAccountId || 'ga_1',
    accountEmail: opts.email || 'fac@example.edu',
    rootFolderId: opts.rootFolderId || 'root_1',
    encryptedAccessToken: ea.encryptedData,
    accessTokenIv: ea.iv,
    accessTokenAuthTag: ea.authTag,
    encryptedRefreshToken: er.encryptedData,
    refreshTokenIv: er.iv,
    refreshTokenAuthTag: er.authTag,
    tokenExpiresAt: opts.tokenExpiresAt ?? (Date.now() - 1000),
    connectionGeneration: opts.connectionGeneration ?? 1,
    refreshLockUntil: opts.refreshLockUntil ?? null,
    refreshLockOwner: opts.refreshLockOwner ?? null,
    refreshLockGeneration: opts.refreshLockGeneration ?? null
  });
}

describe('Batch 10.2 â€” FD-007, P9-002, P9-001, FD-028, P9-004', () => {
  let db;

  beforeEach(() => {
    driveSyncCache.clear();
    db = new TxMockFirestore();
  });

  it('10.2.1 FD-007 two independent instances share atomic refresh lease (only 1 Google refresh call)', async () => {
    await seedConnected(db, 't1');
    let refreshCalls = 0;
    const makeSvc = () => {
      const svc = new GoogleDriveService({ customDb: db });
      svc.getOAuth2Client = () => ({
        setCredentials() {},
        async refreshAccessToken() {
          refreshCalls++;
          await new Promise((r) => setTimeout(r, 80));
          return { credentials: { access_token: 'fresh-access-token', expiry_date: Date.now() + 3600_000 } };
        }
      });
      return svc;
    };
    const instA = makeSvc();
    const instB = makeSvc();
    const [tokA, tokB] = await Promise.all([instA.getValidAccessToken('t1'), instB.getValidAccessToken('t1')]);
    assert.equal(tokA, 'fresh-access-token');
    assert.equal(tokB, 'fresh-access-token');
    assert.equal(refreshCalls, 1, 'atomic lease must prevent duplicate concurrent refresh across instances');
    const saved = (await db.collection('faculty_storage_integrations').doc('t1').get()).data();
    assert.equal(saved.refreshLockUntil, null);
    assert.equal(saved.refreshLockOwner, null);
  });

  it('10.2.2 FD-007 expired/stale owner cannot clear a newer worker lease on failure', async () => {
    await seedConnected(db, 't1');
    const svc = new GoogleDriveService({ customDb: db });
    svc.getOAuth2Client = () => ({
      setCredentials() {},
      async refreshAccessToken() {
        // Simulate lease expiring and being acquired by worker_new while our request is in flight
        await db.collection('faculty_storage_integrations').doc('t1').set({
          refreshLockOwner: 'worker_new',
          refreshLockUntil: Date.now() + 15000,
          refreshLockGeneration: 1
        }, { merge: true });
        throw new Error('temporary 503');
      }
    });
    await assert.rejects(() => svc.getValidAccessToken('t1'));
    const after = (await db.collection('faculty_storage_integrations').doc('t1').get()).data();
    assert.equal(after.refreshLockOwner, 'worker_new', 'stale worker must NEVER release newer worker lease');
    assert.equal(after.status, 'connected', 'temporary failure must NOT mark integration error');
  });

  it('10.2.3 P9-002 stale invalid_grant after reconnect does NOT overwrite newer connected integration', async () => {
    await seedConnected(db, 't1', { connectionGeneration: 1 });
    const cacheKey = buildDriveCacheKey({ teacherUid: 't1', googleAccountId: 'ga_1', connectionGeneration: 2, rootFolderId: 'root_1' });
    const svc = new GoogleDriveService({ customDb: db });
    svc.getOAuth2Client = () => ({
      setCredentials() {},
      async refreshAccessToken() {
        // While refresh is in flight for gen 1, teacher reconnects (gen 2, fresh valid tokens)
        await seedConnected(db, 't1', { accessToken: 'new-valid-tok', refreshToken: 'new-refresh', tokenExpiresAt: Date.now() + 3600_000, connectionGeneration: 2 });
        driveSyncCache.set(cacheKey, { ok: true }, { teacherUid: 't1', startEpoch: driveSyncCache.beginRead('t1') });
        throw new Error('invalid_grant: old token revoked');
      }
    });
    await assert.rejects(
      () => svc.getValidAccessToken('t1'),
      (e) => e.statusCode === 409 && e.code === 'INTEGRATION_SUPERSEDED'
    );
    const after = (await db.collection('faculty_storage_integrations').doc('t1').get()).data();
    assert.equal(after.status, 'connected', 'newer gen-2 integration MUST remain connected');
    assert.equal(after.connectionGeneration, 2);
    assert.ok(driveSyncCache.get(cacheKey), 'stale invalid_grant must NOT wipe newer gen-2 cache');
  });

  it('10.2.4 P9-002 current-generation invalid_grant marks error, preserves identity/root, invalidates cache', async () => {
    await seedConnected(db, 't1', { connectionGeneration: 1, googleAccountId: 'ga_keep', rootFolderId: 'root_keep' });
    const cacheKey = buildDriveCacheKey({ teacherUid: 't1', googleAccountId: 'ga_keep', connectionGeneration: 1, rootFolderId: 'root_keep' });
    driveSyncCache.set(cacheKey, { files: ['cached'] }, { teacherUid: 't1', startEpoch: driveSyncCache.beginRead('t1') });
    const svc = new GoogleDriveService({ customDb: db });
    svc.getOAuth2Client = () => ({
      setCredentials() {},
      async refreshAccessToken() { throw new Error('invalid_grant'); }
    });
    await assert.rejects(() => svc.getValidAccessToken('t1'), (e) => e.statusCode === 401 && e.code === 'GOOGLE_AUTH_REVOKED');
    const after = (await db.collection('faculty_storage_integrations').doc('t1').get()).data();
    assert.equal(after.status, 'error');
    assert.equal(after.googleAccountId, 'ga_keep');
    assert.equal(after.rootFolderId, 'root_keep');
    assert.equal(after.refreshLockUntil, null);
    assert.equal(driveSyncCache.get(cacheKey), null, 'cache must be invalidated on genuine invalid_grant');
  });

  it('10.2.5 omitted refresh token preserved & rotated refresh token encrypted safely', async () => {
    await seedConnected(db, 't1', { refreshToken: 'orig-refresh' });
    const svc = new GoogleDriveService({ customDb: db });
    svc.getOAuth2Client = () => ({
      setCredentials() {},
      async refreshAccessToken() {
        return { credentials: { access_token: 'acc-2', expiry_date: Date.now() + 3600_000 } };
      }
    });
    await svc.getValidAccessToken('t1');
    const before = (await db.collection('faculty_storage_integrations').doc('t1').get()).data();
    assert.ok(before.encryptedRefreshToken);

    // Expire and rotate
    await db.collection('faculty_storage_integrations').doc('t1').set({ tokenExpiresAt: Date.now() - 1000 }, { merge: true });
    svc.getOAuth2Client = () => ({
      setCredentials() {},
      async refreshAccessToken() {
        return { credentials: { access_token: 'acc-3', refresh_token: 'rotated-refresh-2', expiry_date: Date.now() + 3600_000 } };
      }
    });
    await svc.getValidAccessToken('t1');
    const after = (await db.collection('faculty_storage_integrations').doc('t1').get()).data();
    assert.notEqual(after.encryptedRefreshToken, before.encryptedRefreshToken);
    assert.ok(!JSON.stringify(after).includes('rotated-refresh-2'), 'never store plaintext refresh token');
  });

  it('10.2.6 FD-028 & P9-004 source-contract check: no raw exchangeError.message / 500 error.message leaks in routes', async () => {
    const fsMod = await import('node:fs');
    const storageSrc = fsMod.readFileSync('server/routes/storageRoutes.js', 'utf8');
    const subjectSrc = fsMod.readFileSync('server/routes/subjectRoutes.js', 'utf8');
    assert.equal(storageSrc.includes('`OAuth exchange failed: ${exchangeError.message}`'), false, 'FD-028 raw exchangeError must be removed');
    assert.equal(storageSrc.includes('isIdentityError ? errCode : exchangeError.message'), false, 'FD-028 redirect raw message must be removed');
    assert.equal(subjectSrc.includes('error: error.message\n    });'), false, 'P9-004 subjectRoutes 500 must sanitize raw error.message');
  });

  it('10.2.7 P9-001 source-contract check: demo callback increments connectionGeneration & invalidates cache', async () => {
    const fsMod = await import('node:fs');
    const storageSrc = fsMod.readFileSync('server/routes/storageRoutes.js', 'utf8');
    assert.match(storageSrc, /mock-offline-drive-only[\s\S]{0,900}connectionGeneration/);
    assert.match(storageSrc, /driveSyncCache\.invalidateTeacher\(teacherUid\)/);
  });
});
