import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.TEST_MODE = 'true';
process.env.NODE_ENV = 'test';
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

import { GoogleDriveService, googleDriveService, stateManager } from '../server/services/googleDriveService.js';
import { encrypt } from '../server/services/encryptionService.js';
import { MockGoogleDriveAdapter } from '../scripts/demo_drive_adapter.mjs';
import { app } from '../server.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    failed++;
  }
}

class TransactionalMockFirestore {
  constructor() {
    this.store = {};
    this._txChain = Promise.resolve();
  }

  _coll(name) {
    if (!this.store[name]) this.store[name] = {};
    return this.store[name];
  }

  _clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }

  collection(name) {
    const coll = this._coll(name);
    const makeDocRef = (id) => ({
      id,
      _collName: name,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(coll, id),
        id,
        data: () => this._clone(coll[id])
      }),
      set: async (data, opts = {}) => {
        if (this.failSetOn && this.failSetOn(name, id, data)) {
          throw new Error('SIMULATED_FIRESTORE_WRITE_FAILURE');
        }
        if (opts.merge && coll[id]) {
          coll[id] = { ...coll[id], ...this._clone(data) };
        } else {
          coll[id] = this._clone(data);
        }
      },
      delete: async () => {
        delete coll[id];
      }
    });

    return {
      doc: makeDocRef,
      where: (field, op, val) => ({
        get: async () => {
          const docs = Object.entries(coll)
            .filter(([, d]) => op === '==' && d?.[field] === val)
            .map(([id, d]) => ({
              id,
              exists: true,
              ref: makeDocRef(id),
              data: () => this._clone(d)
            }));
          return { empty: docs.length === 0, size: docs.length, docs };
        }
      })
    };
  }

  async runTransaction(fn) {
    // Serialize transactions so concurrency tests exercise real atomic isolation
    let release;
    const prev = this._txChain;
    this._txChain = new Promise((res) => { release = res; });
    await prev;
    try {
      const writes = [];
      const tx = {
        get: async (docRef) => docRef.get(),
        set: (docRef, data, opts = {}) => writes.push({ type: 'set', docRef, data: this._clone(data), opts }),
        delete: (docRef) => writes.push({ type: 'delete', docRef })
      };
      const result = await fn(tx);
      for (const w of writes) {
        if (w.type === 'set') {
          await w.docRef.set(w.data, w.opts);
        } else {
          await w.docRef.delete();
        }
      }
      return result;
    } finally {
      release();
    }
  }
}

function makeMockDriveApi() {
  let seq = 1;
  const folders = new Map();
  const createCalls = [];
  const api = {
    folders,
    createCalls,
    findFolder: null,
    verifyOverride: null,
    createOverride: null,
    async verifyFolder(folderId) {
      if (api.verifyOverride) return await api.verifyOverride(folderId);
      const f = folders.get(folderId);
      if (!f) {
        const err = new Error('notFound');
        err.statusCode = 404;
        return { exists: false, trashed: false, notFound: true, reason: 'notFound' };
      }
      return {
        exists: !f.trashed,
        trashed: Boolean(f.trashed),
        name: f.name,
        parents: f.parents || [],
        appProperties: f.appProperties || {}
      };
    },
    async createFolder(name, _accessToken, extra = {}) {
      if (api.createOverride) return await api.createOverride(name, extra);
      const id = `drive_master_${seq++}`;
      const f = {
        id,
        name,
        trashed: false,
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['root'],
        appProperties: extra.appProperties || {}
      };
      folders.set(id, f);
      createCalls.push({ id, name, appProperties: f.appProperties });
      return { id, name };
    },
    async findFolderByName(_parentId, targetName) {
      if (api.findFolder) return await api.findFolder(targetName);
      for (const f of folders.values()) {
        if (!f.trashed && f.name === targetName) return { id: f.id, name: f.name, exists: true };
      }
      return null;
    },
    async findExistingMasterFolder(_accessToken) {
      if (api.findExistingMasterOverride) return await api.findExistingMasterOverride();
      for (const f of folders.values()) {
        if (f.trashed) continue;
        if (f.appProperties?.sangamRole === 'master') return { id: f.id, name: f.name, appProperties: f.appProperties };
      }
      for (const f of folders.values()) {
        if (f.trashed) continue;
        if (String(f.name || '').toLowerCase() === 'sangam coursework') {
          return { id: f.id, name: f.name, appProperties: f.appProperties || {} };
        }
      }
      return null;
    }
  };
  return api;
}

function makeTokens(overrides = {}) {
  return {
    access_token: overrides.access_token || 'ya29.test-access-token',
    refresh_token: overrides.refresh_token !== undefined ? overrides.refresh_token : '1//test-refresh-token',
    scope: overrides.scope || 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email',
    expiry_date: overrides.expiry_date || (Date.now() + 3600 * 1000)
  };
}

function makeService(db, driveApi = null) {
  const svc = new GoogleDriveService({ customDb: db });
  if (driveApi) svc.setTestDriveApi(driveApi);
  svc.revokeToken = async () => true;
  return svc;
}

console.log('\n======================================================');
console.log(' SANGAM PHASE 1 â€” MASTER FOLDER & GOOGLE IDENTITY TESTS');
console.log('======================================================\n');

// 1-3: First-time connect, auto master folder creation, exact canonical name + appProperties
await test('1-3: First-time connect persists googleAccountId and creates exact "Sangam coursework" with appProperties', async () => {
  const db = new TransactionalMockFirestore();
  const drive = makeMockDriveApi();
  const svc = makeService(db, drive);

  await svc.saveIntegration('t1', {
    tokens: makeTokens(),
    profile: { id: 'goog_sub_111', email: 't1@example.edu', name: 'Prof One' }
  });
  const saved = await svc.getIntegration('t1');
  assert.equal(saved.googleAccountId, 'goog_sub_111', 'googleAccountId must be persisted');
  assert.equal(saved.status, 'connected');
  assert.ok(saved.connectionGeneration >= 1, 'connectionGeneration must be set');

  const folder = await svc.getOrCreateCourseworkFolder('t1');
  assert.equal(folder.name, 'Sangam coursework', 'Canonical folder name must be exact "Sangam coursework"');
  assert.equal(drive.createCalls.length, 1);
  assert.equal(drive.createCalls[0].appProperties?.sangamRole, 'master');
  const after = await svc.getIntegration('t1');
  assert.equal(after.rootFolderId, folder.id);
  assert.equal(after.rootFolderName, 'Sangam coursework');
});

// 4: Reuse existing legacy "Sangam Coursework" folder ID without duplicating
await test('4: Reuses existing legacy "Sangam Coursework" rootFolderId and preserves legacy capitalization', async () => {
  const db = new TransactionalMockFirestore();
  const drive = makeMockDriveApi();
  drive.folders.set('legacy_root_1', {
    id: 'legacy_root_1',
    name: 'Sangam Coursework',
    trashed: false,
    mimeType: 'application/vnd.google-apps.folder'
  });
  const svc = makeService(db, drive);

  await db.collection('faculty_storage_integrations').doc('t_legacy').set({
    facultyUid: 't_legacy',
    provider: 'google',
    googleAccountId: 'goog_legacy',
    accountEmail: 'legacy@example.edu',
    status: 'connected',
    rootFolderId: 'legacy_root_1',
    rootFolderName: 'Sangam Coursework',
    ...(() => {
      const a = encrypt('ya29.old');
      const r = encrypt('1//old');
      return {
        encryptedAccessToken: a.encryptedData, accessTokenIv: a.iv, accessTokenAuthTag: a.authTag,
        encryptedRefreshToken: r.encryptedData, refreshTokenIv: r.iv, refreshTokenAuthTag: r.authTag
      };
    })(),
    tokenExpiresAt: Date.now() + 3600 * 1000,
    connectionGeneration: 1
  });

  const folder = await svc.getOrCreateCourseworkFolder('t_legacy');
  assert.equal(folder.id, 'legacy_root_1');
  assert.equal(folder.name, 'Sangam Coursework', 'Must preserve legacy capitalization');
  assert.equal(drive.createCalls.length, 0, 'Must never create duplicate folder');
});

// 5 & 6: Repeated connection & persistence across reload
await test('5-6: Repeated connections & fresh service instance preserve single master folder', async () => {
  const db = new TransactionalMockFirestore();
  const drive = makeMockDriveApi();
  const svc1 = makeService(db, drive);

  await svc1.saveIntegration('t_rep', {
    tokens: makeTokens(),
    profile: { id: 'goog_rep', email: 'rep@example.edu', name: 'Rep' }
  });
  const f1 = await svc1.getOrCreateCourseworkFolder('t_rep');

  // Simulate fresh server instance (logout/login/restart)
  const svc2 = makeService(db, drive);
  await svc2.saveIntegration('t_rep', {
    tokens: makeTokens({ access_token: 'ya29.new-access', refresh_token: undefined }),
    profile: { id: 'goog_rep', email: 'rep@example.edu', name: 'Rep' }
  });
  const f2 = await svc2.getOrCreateCourseworkFolder('t_rep');
  assert.equal(f2.id, f1.id);
  assert.equal(drive.createCalls.length, 1);
  const rec = await svc2.getIntegration('t_rep');
  assert.ok(rec.encryptedRefreshToken, 'Refresh token must be preserved on same-account reconnect');
});

// 7-10: Identity validation matrix (FD-001)
await test('7-10: FD-001 account identity matrix (same ID ok, diff ID 409, same email diff ID 409, same ID changed email ok)', async () => {
  const db = new TransactionalMockFirestore();
  const svc = makeService(db, makeMockDriveApi());

  await svc.saveIntegration('t_id', {
    tokens: makeTokens({ refresh_token: '1//orig-refresh' }),
    profile: { id: 'goog_A', email: 'prof@example.edu', name: 'Prof A' }
  });

  // Same ID, changed email -> ALLOWED
  await svc.saveIntegration('t_id', {
    tokens: makeTokens({ access_token: 'ya29.renamed-email', refresh_token: undefined }),
    profile: { id: 'goog_A', email: 'prof.new@example.edu', name: 'Prof A' }
  });
  const afterEmailChange = await svc.getIntegration('t_id');
  assert.equal(afterEmailChange.accountEmail, 'prof.new@example.edu');
  assert.equal(afterEmailChange.googleAccountId, 'goog_A');

  // Different ID, different email -> 409 GOOGLE_ACCOUNT_MISMATCH
  await assert.rejects(
    () => svc.saveIntegration('t_id', {
      tokens: makeTokens({ access_token: 'ya29.evil' }),
      profile: { id: 'goog_B', email: 'other@example.edu', name: 'Prof B' }
    }),
    (err) => err.code === 'GOOGLE_ACCOUNT_MISMATCH' && err.statusCode === 409
  );

  // Different ID, SAME email -> 409 GOOGLE_ACCOUNT_MISMATCH
  await assert.rejects(
    () => svc.saveIntegration('t_id', {
      tokens: makeTokens({ access_token: 'ya29.spoof' }),
      profile: { id: 'goog_C', email: 'prof.new@example.edu', name: 'Spoof' }
    }),
    (err) => err.code === 'GOOGLE_ACCOUNT_MISMATCH' && err.statusCode === 409
  );

  // Original record must be untouched
  const still = await svc.getIntegration('t_id');
  assert.equal(still.googleAccountId, 'goog_A');
  assert.equal(still.accountEmail, 'prof.new@example.edu');
});

// 11-12: Legacy email-only record backfill & missing incoming profile.id rejected
await test('11-12: Legacy email-only doc backfills on same email, rejects mismatch, and rejects missing profile.id', async () => {
  const db = new TransactionalMockFirestore();
  const svc = makeService(db, makeMockDriveApi());

  // Seed legacy record with no googleAccountId
  await db.collection('faculty_storage_integrations').doc('t_leg').set({
    facultyUid: 't_leg',
    provider: 'google',
    accountEmail: 'legacy.prof@example.edu',
    status: 'connected',
    rootFolderId: 'legacy_folder_99',
    ...(() => {
      const a = encrypt('ya29.leg');
      const r = encrypt('1//leg');
      return {
        encryptedAccessToken: a.encryptedData, accessTokenIv: a.iv, accessTokenAuthTag: a.authTag,
        encryptedRefreshToken: r.encryptedData, refreshTokenIv: r.iv, refreshTokenAuthTag: r.authTag
      };
    })(),
    tokenExpiresAt: Date.now() + 3600 * 1000
  });

  // Missing incoming profile.id -> fail safely
  await assert.rejects(
    () => svc.saveIntegration('t_leg', {
      tokens: makeTokens(),
      profile: { id: '', email: 'legacy.prof@example.edu', name: 'Legacy' }
    }),
    (err) => err.code === 'MISSING_GOOGLE_ACCOUNT_ID' && err.statusCode === 400
  );

  // Legacy different email -> 409 GOOGLE_ACCOUNT_MISMATCH
  await assert.rejects(
    () => svc.saveIntegration('t_leg', {
      tokens: makeTokens(),
      profile: { id: 'goog_wrong', email: 'someoneelse@example.edu', name: 'Wrong' }
    }),
    (err) => err.code === 'GOOGLE_ACCOUNT_MISMATCH' && err.statusCode === 409
  );

  // Legacy matching email -> backfill googleAccountId and preserve rootFolderId
  await svc.saveIntegration('t_leg', {
    tokens: makeTokens({ refresh_token: undefined }),
    profile: { id: 'goog_backfilled', email: 'LEGACY.PROF@example.edu', name: 'Legacy' }
  });
  const upgraded = await svc.getIntegration('t_leg');
  assert.equal(upgraded.googleAccountId, 'goog_backfilled');
  assert.equal(upgraded.rootFolderId, 'legacy_folder_99');
});

// 13: Concurrent OAuth callbacks for two different accounts
await test('13: Concurrent saveIntegration calls do not silently overwrite different googleAccountId', async () => {
  const db = new TransactionalMockFirestore();
  const svc = makeService(db, makeMockDriveApi());

  const results = await Promise.allSettled([
    svc.saveIntegration('t_race', {
      tokens: makeTokens({ access_token: 'ya29.a', refresh_token: '1//a' }),
      profile: { id: 'goog_1', email: 'one@example.edu', name: 'One' }
    }),
    svc.saveIntegration('t_race', {
      tokens: makeTokens({ access_token: 'ya29.b', refresh_token: '1//b' }),
      profile: { id: 'goog_2', email: 'two@example.edu', name: 'Two' }
    })
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'Exactly one callback must succeed');
  assert.equal(rejected.length, 1, 'Conflicting callback must be rejected');
  assert.equal(rejected[0].reason.code, 'GOOGLE_ACCOUNT_MISMATCH');
});

// 14: Concurrent folder creation creates exactly one folder
await test('14: Concurrent getOrCreateCourseworkFolder across two service instances creates exactly one folder', async () => {
  const db = new TransactionalMockFirestore();
  const drive = makeMockDriveApi();
  const svcA = makeService(db, drive);
  const svcB = makeService(db, drive);

  await svcA.saveIntegration('t_cf', {
    tokens: makeTokens(),
    profile: { id: 'goog_cf', email: 'cf@example.edu', name: 'CF' }
  });

  drive.createOverride = async (name, extra) => {
    await new Promise((r) => setTimeout(r, 40));
    const id = `drive_master_${drive.createCalls.length + 1}`;
    const f = { id, name, trashed: false, appProperties: extra.appProperties || {} };
    drive.folders.set(id, f);
    drive.createCalls.push(f);
    return { id, name };
  };

  const [fA, fB] = await Promise.all([
    svcA.getOrCreateCourseworkFolder('t_cf'),
    svcB.getOrCreateCourseworkFolder('t_cf')
  ]);
  assert.equal(fA.id, fB.id);
  assert.equal(drive.createCalls.length, 1, 'Must create exactly one master folder');
});

// 15-17: Trashed folder, definitively deleted folder, and ambiguous 404 recovery (FD-046)
await test('15-17: FD-046 trashed/missing folder recreates safely; ambiguous 404 fails closed without blind creation', async () => {
  const db = new TransactionalMockFirestore();
  const drive = makeMockDriveApi();
  const svc = makeService(db, drive);

  await svc.saveIntegration('t_404', {
    tokens: makeTokens(),
    profile: { id: 'goog_404', email: 'f404@example.edu', name: 'F404' }
  });
  const first = await svc.getOrCreateCourseworkFolder('t_404');

  // Case A: ambiguous 404 (not confirmed trashed/deleted) -> must NOT blindly recreate!
  drive.verifyOverride = async () => ({ exists: false, trashed: false, ambiguous: true, statusCode: 404, reason: 'ambiguous_404' });
  await assert.rejects(
    () => svc.getOrCreateCourseworkFolder('t_404'),
    (err) => err.code === 'FOLDER_ACCESS_AMBIGUOUS' || err.statusCode === 503
  );
  assert.equal(drive.createCalls.length, 1, 'Must not blindly create replacement on ambiguous 404');
  assert.equal((await svc.getIntegration('t_404')).rootFolderId, first.id, 'Must preserve existing binding');

  // Case B: confirmed trashed -> safely replaces dead rootFolderId (does NOT return dead ID!)
  drive.verifyOverride = null;
  drive.folders.get(first.id).trashed = true;
  const recreated = await svc.getOrCreateCourseworkFolder('t_404');
  assert.notEqual(recreated.id, first.id, 'Must NOT return trashed/dead rootFolderId');
  assert.equal(recreated.name, 'Sangam coursework');
  assert.equal((await svc.getIntegration('t_404')).rootFolderId, recreated.id);
});

// 18-19: Temporary 429/503 and expired/revoked auth
await test('18-19: Temporary 429/503 and revoked auth fail closed without overwriting rootFolderId', async () => {
  const db = new TransactionalMockFirestore();
  const drive = makeMockDriveApi();
  const svc = makeService(db, drive);

  await svc.saveIntegration('t_err', {
    tokens: makeTokens(),
    profile: { id: 'goog_err', email: 'err@example.edu', name: 'Err' }
  });
  const f = await svc.getOrCreateCourseworkFolder('t_err');

  drive.verifyOverride = async () => {
    const e = new Error('Too Many Requests');
    e.statusCode = 429;
    e.code = 'DRIVE_TEMPORARY_ERROR';
    throw e;
  };
  await assert.rejects(() => svc.getOrCreateCourseworkFolder('t_err'), /429|temporar|Too Many Requests/i);
  assert.equal((await svc.getIntegration('t_err')).rootFolderId, f.id);

  drive.verifyOverride = async () => {
    const e = new Error('Token has been revoked');
    e.statusCode = 401;
    e.code = 'GOOGLE_AUTH_REVOKED';
    throw e;
  };
  await assert.rejects(
    () => svc.getOrCreateCourseworkFolder('t_err'),
    (err) => err.code === 'GOOGLE_AUTH_REVOKED' && err.statusCode === 401
  );
  assert.equal((await svc.getIntegration('t_err')).rootFolderId, f.id);
});

// 20-22: Non-destructive disconnect, root preservation, different-account blocked after disconnect (FD-005)
await test('20-22: FD-005 disconnect clears credentials, preserves rootFolderId/googleAccountId, blocks diff account after disconnect', async () => {
  const db = new TransactionalMockFirestore();
  const drive = makeMockDriveApi();
  const svc = makeService(db, drive);

  await svc.saveIntegration('t_disc', {
    tokens: makeTokens(),
    profile: { id: 'goog_orig', email: 'orig@example.edu', name: 'Orig' }
  });
  const root = await svc.getOrCreateCourseworkFolder('t_disc');

  const res = await svc.disconnect('t_disc');
  assert.equal(res.success, true);

  const afterDisc = await svc.getIntegration('t_disc');
  assert.ok(afterDisc, 'Integration record must be preserved in disconnected state');
  assert.equal(afterDisc.status, 'disconnected');
  assert.equal(afterDisc.encryptedAccessToken, null);
  assert.equal(afterDisc.encryptedRefreshToken, null);
  assert.equal(afterDisc.rootFolderId, root.id, 'rootFolderId must survive disconnect');
  assert.equal(afterDisc.googleAccountId, 'goog_orig', 'googleAccountId must survive disconnect');

  // getValidAccessToken must fail closed with 424 DRIVE_NOT_CONNECTED
  await assert.rejects(
    () => svc.getValidAccessToken('t_disc'),
    (err) => err.statusCode === 424 && err.code === 'DRIVE_NOT_CONNECTED'
  );

  // Connecting a different Google account AFTER disconnect must still be blocked!
  await assert.rejects(
    () => svc.saveIntegration('t_disc', {
      tokens: makeTokens(),
      profile: { id: 'goog_other', email: 'other@example.edu', name: 'Other' }
    }),
    (err) => err.code === 'GOOGLE_ACCOUNT_MISMATCH' && err.statusCode === 409
  );

  // Reconnecting SAME account reuses exact rootFolderId (no duplicate)
  await svc.saveIntegration('t_disc', {
    tokens: makeTokens({ access_token: 'ya29.reconn', refresh_token: '1//reconn' }),
    profile: { id: 'goog_orig', email: 'orig@example.edu', name: 'Orig' }
  });
  const reconnRoot = await svc.getOrCreateCourseworkFolder('t_disc');
  assert.equal(reconnRoot.id, root.id);
  assert.equal(drive.createCalls.length, 1);
});

// 23-24: Token refresh race protection (FD-006)
await test('23-24: FD-006 in-flight refresh aborts if disconnected or superseded by newer connectionGeneration', async () => {
  const db = new TransactionalMockFirestore();
  const svc = makeService(db, makeMockDriveApi());

  // Seed near-expiry token
  await svc.saveIntegration('t_zomb', {
    tokens: makeTokens({ expiry_date: Date.now() + 1000 }),
    profile: { id: 'goog_z', email: 'z@example.edu', name: 'Z' }
  });

  // Override OAuth client to disconnect mid-refresh
  svc.getOAuth2Client = () => ({
    setCredentials: () => {},
    refreshAccessToken: async () => {
      await svc.disconnect('t_zomb');
      return { credentials: { access_token: 'ya29.stale', expiry_date: Date.now() + 3600 * 1000 } };
    }
  });

  await assert.rejects(
    () => svc.getValidAccessToken('t_zomb'),
    (err) => err.code === 'INTEGRATION_SUPERSEDED' || err.code === 'DRIVE_NOT_CONNECTED'
  );
  const after = await svc.getIntegration('t_zomb');
  assert.equal(after.status, 'disconnected');
  assert.equal(after.encryptedAccessToken, null, 'Refresh must NEVER resurrect disconnected tokens');

  // Case B: Superseded by newer connectionGeneration
  await svc.saveIntegration('t_gen', {
    tokens: makeTokens({ expiry_date: Date.now() + 1000 }),
    profile: { id: 'goog_g', email: 'g@example.edu', name: 'G' }
  });
  svc.getOAuth2Client = () => ({
    setCredentials: () => {},
    refreshAccessToken: async () => {
      // Simulate newer authorization completing during refresh
      await svc.saveIntegration('t_gen', {
        tokens: makeTokens({ access_token: 'ya29.newest', refresh_token: '1//newest', expiry_date: Date.now() + 7200 * 1000 }),
        profile: { id: 'goog_g', email: 'g@example.edu', name: 'G' }
      });
      return { credentials: { access_token: 'ya29.stale', expiry_date: Date.now() + 3600 * 1000 } };
    }
  });
  const genBefore = (await svc.getIntegration('t_gen')).connectionGeneration;
  await assert.rejects(
    () => svc.getValidAccessToken('t_gen'),
    (err) => err.code === 'INTEGRATION_SUPERSEDED'
  );
  const genAfter = (await svc.getIntegration('t_gen')).connectionGeneration;
  assert.ok(genAfter > genBefore, 'Newer connectionGeneration must remain intact');
});

// 25: Firestore failure after folder creation -> retry finds appProperties master folder (no duplicate)
await test('25: Firestore write failure after folder creation recovers without duplicating master folder on retry', async () => {
  const db = new TransactionalMockFirestore();
  const drive = makeMockDriveApi();
  const svc = makeService(db, drive);

  await svc.saveIntegration('t_fsfail', {
    tokens: makeTokens(),
    profile: { id: 'goog_fs', email: 'fs@example.edu', name: 'FS' }
  });

  let tripped = false;
  db.failSetOn = (coll, id, data) => {
    if (!tripped && coll === 'faculty_storage_integrations' && id === 't_fsfail' && data.rootFolderId) {
      tripped = true;
      return true;
    }
    return false;
  };

  await assert.rejects(() => svc.getOrCreateCourseworkFolder('t_fsfail'), /SIMULATED_FIRESTORE_WRITE_FAILURE/);
  assert.equal(drive.createCalls.length, 1);

  db.failSetOn = null;
  const recovered = await svc.getOrCreateCourseworkFolder('t_fsfail');
  assert.equal(recovered.id, drive.createCalls[0].id, 'Retry must reuse created master folder');
  assert.equal(drive.createCalls.length, 1, 'Retry must NOT create duplicate master folder');
});

// 26-27: Cross-faculty isolation & existing file reference preservation
await test('26-27: Cross-faculty isolation guarantees separate rootFolderId and googleAccountId', async () => {
  const db = new TransactionalMockFirestore();
  const drive = makeMockDriveApi();
  const svc = makeService(db, drive);

  await svc.saveIntegration('t_a', {
    tokens: makeTokens({ access_token: 'ya29.a' }),
    profile: { id: 'goog_a', email: 'a@example.edu', name: 'A' }
  });
  await svc.saveIntegration('t_b', {
    tokens: makeTokens({ access_token: 'ya29.b' }),
    profile: { id: 'goog_b', email: 'b@example.edu', name: 'B' }
  });

  // Scope discovery strictly per token in mock to simulate separate personal Google Drives
  const ownerByFolder = new Map();
  drive.createOverride = async (name, extra) => {
    const id = `drive_iso_${drive.createCalls.length + 1}`;
    const f = { id, name, trashed: false, appProperties: extra.appProperties || {} };
    drive.folders.set(id, f);
    ownerByFolder.set(id, extra.appProperties?.teacherUid || 'unknown');
    drive.createCalls.push(f);
    return { id, name };
  };
  drive.findExistingMasterOverride = async () => null;

  const fa = await svc.getOrCreateCourseworkFolder('t_a');
  const fb = await svc.getOrCreateCourseworkFolder('t_b');
  assert.notEqual(fa.id, fb.id);
  assert.equal((await svc.getIntegration('t_a')).googleAccountId, 'goog_a');
  assert.equal((await svc.getIntegration('t_b')).googleAccountId, 'goog_b');
});

// 28: OAuth callback provisioning failure keeps tokens & marks retryable state
await test('28: OAuth callback preserves valid credentials and sets retryable provisioning state on transient failure', async () => {
  const db = new TransactionalMockFirestore();
  const origDb = googleDriveService.customDb;
  const origExchange = googleDriveService.exchangeCodeForTokens;
  const origProfile = googleDriveService.fetchUserProfile;
  const origFolder = googleDriveService.getOrCreateCourseworkFolder;
  const origState = stateManager.consumeState;

  let server;
  try {
    googleDriveService.customDb = db;
    stateManager.consumeState = async () => ({ teacherUid: 't_cb_fail' });
    googleDriveService.exchangeCodeForTokens = async () => makeTokens();
    googleDriveService.fetchUserProfile = async () => ({ id: 'goog_cb', email: 'cb@example.edu', name: 'CB' });
    googleDriveService.getOrCreateCourseworkFolder = async () => {
      const e = new Error('Drive API 503');
      e.statusCode = 503;
      throw e;
    };

    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    const res = await fetch(`http://127.0.0.1:${port}/api/storage/google/callback?code=ok&state=s1`, {
      redirect: 'manual',
      headers: { Accept: 'application/json' }
    });
    assert.equal(res.status, 200);
    const saved = await googleDriveService.getIntegration('t_cb_fail');
    assert.equal(saved.status, 'connected', 'Valid OAuth credentials must be preserved');
    assert.equal(saved.rootFolderStatus, 'pending_retry', 'Must record retryable state');
  } finally {
    if (server) server.close();
    googleDriveService.customDb = origDb;
    googleDriveService.exchangeCodeForTokens = origExchange;
    googleDriveService.fetchUserProfile = origProfile;
    googleDriveService.getOrCreateCourseworkFolder = origFolder;
    stateManager.consumeState = origState;
  }
});

// 29: MockGoogleDriveAdapter soft-disconnect & canonical naming compatibility
await test('29: Demo adapter supports soft-disconnect preserving rootFolderId & googleAccountId', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-p1-demo-'));
  try {
    const adapter = new MockGoogleDriveAdapter({ rootDir: tmpRoot, env: process.env });
    adapter.connect('demo-fac-p1', { accountEmail: 'demo@example.edu', googleAccountId: 'mock_goog_p1' });
    adapter.createFolder('demo-fac-p1', 'Sangam coursework', { folderId: 'mock_root_p1', appProperties: { sangamRole: 'master' } });

    const disc = adapter.disconnect('demo-fac-p1');
    assert.equal(disc.disconnected, true);
    assert.equal(adapter.getStatus('demo-fac-p1').connected, false);

    // Reconnecting same identity allowed
    adapter.connect('demo-fac-p1', { accountEmail: 'demo@example.edu', googleAccountId: 'mock_goog_p1' });
    assert.equal(adapter.getStatus('demo-fac-p1').connected, true);

    // Reconnecting different identity blocked
    assert.throws(
      () => adapter.connect('demo-fac-p1', { accountEmail: 'other@example.edu', googleAccountId: 'mock_goog_other' }),
      /GOOGLE_ACCOUNT_MISMATCH/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
