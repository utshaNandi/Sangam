import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  resolveGoogleOAuthRedirectUri,
  GoogleDriveService,
  parseMaxMarks
} from '../server/services/googleDriveService.js';

const ROOT = process.cwd();

test('11B-1: resolveGoogleOAuthRedirectUri prevents VERCEL_URL overriding production host', () => {
  // Vercel prod with NO explicit GOOGLE_REDIRECT_URI uses VERCEL_PROJECT_PRODUCTION_URL, NOT ephemeral VERCEL_URL
  assert.equal(
    resolveGoogleOAuthRedirectUri({
      env: {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        VERCEL_URL: 'sangam-abc123.vercel.app',
        VERCEL_PROJECT_PRODUCTION_URL: 'esangam.vercel.app'
      }
    }),
    'https://esangam.vercel.app/api/storage/google/callback'
  );

  // Unidentified Vercel deployment (no prod/staging markers, no project ID, no VERCEL_PROJECT_PRODUCTION_URL) fails closed (12B2-3)
  assert.throws(
    () => resolveGoogleOAuthRedirectUri({
      env: {
        VERCEL: '1',
        VERCEL_URL: 'sangam-ephemeral.vercel.app'
      }
    }),
    /DEPLOYMENT IDENTITY ERROR/
  );

  // Positively identified Vercel prod with unset VERCEL_ENV uses production host (never ephemeral preview)
  assert.equal(
    resolveGoogleOAuthRedirectUri({
      env: {
        VERCEL: '1',
        VERCEL_URL: 'sangam-ephemeral.vercel.app',
        FIREBASE_PROJECT_ID: 'sangam-30ac8'
      }
    }),
    'https://esangam.vercel.app/api/storage/google/callback'
  );

  // Vercel prod overrides accidental localhost GOOGLE_REDIRECT_URI
  assert.equal(
    resolveGoogleOAuthRedirectUri({
      env: {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        GOOGLE_REDIRECT_URI: 'http://localhost:3001/api/storage/google/callback',
        VERCEL_PROJECT_PRODUCTION_URL: 'esangam.vercel.app'
      }
    }),
    'https://esangam.vercel.app/api/storage/google/callback'
  );

  // Vercel preview explicitly allows VERCEL_URL when GOOGLE_REDIRECT_URI is unset
  assert.equal(
    resolveGoogleOAuthRedirectUri({
      env: {
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        VERCEL_URL: 'sangam-preview-99.vercel.app'
      }
    }),
    'https://sangam-preview-99.vercel.app/api/storage/google/callback'
  );

  // Explicit non-loopback staging/custom callback is always respected
  assert.equal(
    resolveGoogleOAuthRedirectUri({
      env: {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        GOOGLE_REDIRECT_URI: 'https://staging.esangam.edu/api/storage/google/callback/'
      }
    }),
    'https://staging.esangam.edu/api/storage/google/callback'
  );

  // Local dev keeps explicit localhost URI
  assert.equal(
    resolveGoogleOAuthRedirectUri({
      env: {
        GOOGLE_REDIRECT_URI: 'http://localhost:3001/api/storage/google/callback'
      }
    }),
    'http://localhost:3001/api/storage/google/callback'
  );

  // Outside Vercel with nothing configured returns undefined (fail-closed)
  assert.equal(resolveGoogleOAuthRedirectUri({ env: {} }), undefined);
});

test('11B-2: GoogleDriveService constructor does not latch stale VERCEL_URL', () => {
  const prevVercel = process.env.VERCEL;
  const prevEnv = process.env.VERCEL_ENV;
  const prevUrl = process.env.VERCEL_URL;
  const prevProd = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const prevRedir = process.env.GOOGLE_REDIRECT_URI;
  const prevCid = process.env.GOOGLE_CLIENT_ID;
  const prevSec = process.env.GOOGLE_CLIENT_SECRET;
  try {
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_URL = 'stale-preview-1.vercel.app';
    process.env.VERCEL_PROJECT_PRODUCTION_URL = 'esangam.vercel.app';
    delete process.env.GOOGLE_REDIRECT_URI;
    process.env.GOOGLE_CLIENT_ID = 'synth-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'synth-client-secret';

    const svc = new GoogleDriveService();
    assert.equal(svc.redirectUri, undefined);
    const client = svc.getOAuth2Client();
    assert.equal(client.redirectUri, 'https://esangam.vercel.app/api/storage/google/callback');
  } finally {
    if (prevVercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = prevVercel;
    if (prevEnv === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = prevEnv;
    if (prevUrl === undefined) delete process.env.VERCEL_URL; else process.env.VERCEL_URL = prevUrl;
    if (prevProd === undefined) delete process.env.VERCEL_PROJECT_PRODUCTION_URL; else process.env.VERCEL_PROJECT_PRODUCTION_URL = prevProd;
    if (prevRedir === undefined) delete process.env.GOOGLE_REDIRECT_URI; else process.env.GOOGLE_REDIRECT_URI = prevRedir;
    if (prevCid === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = prevCid;
    if (prevSec === undefined) delete process.env.GOOGLE_CLIENT_SECRET; else process.env.GOOGLE_CLIENT_SECRET = prevSec;
  }
});

test('11B-3: Academic data consistency — parseMaxMarks preserves 0, returns null for unset, zero hardcoded || 20 fallbacks', () => {
  assert.equal(parseMaxMarks(0), 0);
  assert.equal(parseMaxMarks('0'), 0);
  assert.equal(parseMaxMarks(50), 50);
  assert.equal(parseMaxMarks(''), null);
  assert.equal(parseMaxMarks(null), null);
  assert.equal(parseMaxMarks(undefined), null);
  assert.equal(parseMaxMarks(-5), null);

  for (const rel of [
    'src/pages/Teacher/AssignmentPage.jsx',
    'src/pages/Director/DirectorAssignmentsOversightView.jsx',
    'server/services/googleDriveService.js'
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/\|\|\s*20\b/.test(src), `${rel} must not contain hardcoded || 20 marks fallback`);
  }
});
