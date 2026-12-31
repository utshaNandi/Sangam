import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isStagingEnvironment,
  hasPositiveProductionIdentity,
  assertPositiveDeploymentIdentity,
  assertValidStagingBackendConfig,
  resolveStagingFrontendUrl
} from '../server/config/stagingIsolation.js';
import { getProjectId } from '../server/config/firebaseAdmin.js';
import { resolveGoogleOAuthRedirectUri } from '../server/services/googleDriveService.js';
import {
  isStagingFrontendEnvironment,
  assertValidStagingFrontendConfig
} from '../src/firebase/localDevSafety.js';
import viteConfigFn from '../vite.config.js';

function makeValidStagingBackendEnv(overrides = {}) {
  return {
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'production',
    SANGAM_ENVIRONMENT: 'staging',
    FIREBASE_PROJECT_ID: 'sangam-staging-synth',
    VITE_FIREBASE_PROJECT_ID: 'sangam-staging-synth',
    VITE_FIREBASE_AUTH_DOMAIN: 'sangam-staging-synth.firebaseapp.com',
    VITE_FIREBASE_STORAGE_BUCKET: 'sangam-staging-synth.firebasestorage.app',
    FIREBASE_CLIENT_EMAIL: 'firebase-adminsdk-abc@sangam-staging-synth.iam.gserviceaccount.com',
    FIREBASE_PRIVATE_KEY: 'SYNTHETIC_NOT_A_REAL_KEY',
    GOOGLE_CLIENT_ID: 'synth-staging-client.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'synth-staging-secret',
    GOOGLE_REDIRECT_URI: 'https://sangam-staging.vercel.app/api/storage/google/callback',
    FRONTEND_URL: 'https://sangam-staging.vercel.app',
    ALLOWED_ORIGINS: 'https://sangam-staging.vercel.app',
    GOOGLE_PICKER_APP_ID: '123456789012',
    TOKEN_ENCRYPTION_KEY: '0'.repeat(64),
    ...overrides
  };
}

function makeValidStagingFrontendEnv(overrides = {}) {
  return {
    VITE_SANGAM_ENVIRONMENT: 'staging',
    FIREBASE_PROJECT_ID: 'sangam-staging-synth',
    VITE_FIREBASE_PROJECT_ID: 'sangam-staging-synth',
    VITE_FIREBASE_API_KEY: 'synth-staging-web-key',
    VITE_FIREBASE_AUTH_DOMAIN: 'sangam-staging-synth.firebaseapp.com',
    VITE_FIREBASE_STORAGE_BUCKET: 'sangam-staging-synth.firebasestorage.app',
    VITE_FIREBASE_APP_ID: '1:123456789012:web:synthstaging',
    VITE_API_BASE_URL: '',
    ...overrides
  };
}

test('12B1-1: Staging detection never relies solely on NODE_ENV or VERCEL_ENV', () => {
  assert.equal(isStagingEnvironment({ NODE_ENV: 'production', VERCEL_ENV: 'production' }), false);
  assert.equal(isStagingEnvironment({ NODE_ENV: 'development', VERCEL_ENV: 'preview' }), false);
  assert.equal(isStagingEnvironment({ NODE_ENV: 'production', VERCEL_ENV: 'production', SANGAM_ENVIRONMENT: 'staging' }), true);
  assert.equal(isStagingEnvironment({ NODE_ENV: 'production', VERCEL_ENV: 'production', VITE_SANGAM_ENVIRONMENT: 'staging' }), true);
  assert.equal(isStagingFrontendEnvironment({ NODE_ENV: 'production', VERCEL_ENV: 'preview' }), false);
  assert.equal(isStagingFrontendEnvironment({ VITE_SANGAM_ENVIRONMENT: 'staging' }), true);
  assert.equal(isStagingFrontendEnvironment({ SANGAM_ENVIRONMENT: 'staging' }), true);
});

test('12B1-2: Valid isolated staging backend config succeeds even when NODE_ENV=production & VERCEL_ENV=production', () => {
  const res = assertValidStagingBackendConfig(makeValidStagingBackendEnv());
  assert.equal(res.environment, 'staging');
  assert.equal(res.projectId, 'sangam-staging-synth');
  assert.equal(res.credentialMode, 'service_account_env');
  assert.equal(res.redirectUri, 'https://sangam-staging.vercel.app/api/storage/google/callback');
  assert.equal(res.frontendUrl, 'https://sangam-staging.vercel.app');
  assert.equal(resolveStagingFrontendUrl(makeValidStagingBackendEnv()), 'https://sangam-staging.vercel.app');
});

test('12B1-3: Staging backend refuses missing required config and production fallbacks', () => {
  for (const field of [
    'FIREBASE_PROJECT_ID',
    'VITE_FIREBASE_PROJECT_ID',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'GOOGLE_REDIRECT_URI',
    'FRONTEND_URL',
    'TOKEN_ENCRYPTION_KEY'
  ]) {
    assert.throws(
      () => assertValidStagingBackendConfig(makeValidStagingBackendEnv({ [field]: '' })),
      /STAGING ISOLATION ERROR/,
      `Expected missing ${field} to fail closed`
    );
  }
  assert.throws(
    () => assertValidStagingBackendConfig(makeValidStagingBackendEnv({
      FIREBASE_CLIENT_EMAIL: '',
      FIREBASE_PRIVATE_KEY: ''
    })),
    /STAGING ISOLATION ERROR.*credentials/i
  );
});

test('12B1-4: Staging backend refuses production project IDs, URLs, OAuth callbacks, and mismatched projects', () => {
  const badOverrides = [
    { FIREBASE_PROJECT_ID: 'sangam-30ac8' },
    { VITE_FIREBASE_PROJECT_ID: 'sangam-30ac8' },
    { FIREBASE_PROJECT_ID: 'demo-sangam-local' },
    { VITE_FIREBASE_PROJECT_ID: 'other-staging-proj' },
    { GOOGLE_CLOUD_PROJECT: 'sangam-30ac8' },
    { GCLOUD_PROJECT: 'other-proj' },
    { VITE_FIREBASE_AUTH_DOMAIN: 'sangam-30ac8.firebaseapp.com' },
    { VITE_FIREBASE_STORAGE_BUCKET: 'sangam-30ac8.appspot.com' },
    { FIREBASE_CLIENT_EMAIL: 'firebase-adminsdk@sangam-30ac8.iam.gserviceaccount.com' },
    { FIREBASE_CLIENT_EMAIL: 'firebase-adminsdk@different-proj.iam.gserviceaccount.com' },
    { GOOGLE_REDIRECT_URI: 'https://esangam.vercel.app/api/storage/google/callback' },
    { GOOGLE_REDIRECT_URI: 'http://localhost:3001/api/storage/google/callback' },
    { GOOGLE_REDIRECT_URI: 'https://sangam-staging.vercel.app/wrong/path' },
    { FRONTEND_URL: 'https://esangam.vercel.app' },
    { FRONTEND_URL: 'http://localhost:5173' },
    { ALLOWED_ORIGINS: 'https://sangam-staging.vercel.app,https://esangam.vercel.app' },
    { VITE_API_BASE_URL: 'https://esangam.vercel.app' },
    { VERCEL_PROJECT_PRODUCTION_URL: 'esangam.vercel.app' },
    { VERCEL_URL: 'esangam.vercel.app' },
    { GOOGLE_PICKER_APP_ID: 'not-numeric' },
    { SANGAM_DEMO_MODE: 'true' },
    { VITE_USE_EMULATORS: 'true' },
    { USE_LOCAL_ADC: 'true' },
    { LOCAL_READ_ONLY_MODE: 'true' },
    { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' },
    { K_SERVICE: 'cloud-run-svc' },
    { VITE_DEV_API_PROXY_TARGET: 'http://localhost:3001' }
  ];
  for (const override of badOverrides) {
    assert.throws(
      () => assertValidStagingBackendConfig(makeValidStagingBackendEnv(override)),
      /STAGING ISOLATION ERROR/,
      `Expected override ${JSON.stringify(override)} to fail closed`
    );
  }
});

test('12B1-5: Staging backend inspects GOOGLE_APPLICATION_CREDENTIALS JSON metadata and blocks prod SA', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-12b1-sa-'));
  try {
    const prodSa = path.join(tmpDir, 'sa-one.json');
    fs.writeFileSync(prodSa, JSON.stringify({
      project_id: 'sangam-30ac8',
      client_email: 'firebase-adminsdk@sangam-30ac8.iam.gserviceaccount.com'
    }));
    assert.throws(
      () => assertValidStagingBackendConfig(makeValidStagingBackendEnv({
        FIREBASE_CLIENT_EMAIL: '',
        FIREBASE_PRIVATE_KEY: '',
        GOOGLE_APPLICATION_CREDENTIALS: prodSa
      })),
      /STAGING ISOLATION ERROR.*project_id/i
    );

    const stagingSa = path.join(tmpDir, 'sa-staging.json');
    fs.writeFileSync(stagingSa, JSON.stringify({
      project_id: 'sangam-staging-synth',
      client_email: 'firebase-adminsdk@sangam-staging-synth.iam.gserviceaccount.com'
    }));
    const ok = assertValidStagingBackendConfig(makeValidStagingBackendEnv({
      FIREBASE_CLIENT_EMAIL: '',
      FIREBASE_PRIVATE_KEY: '',
      GOOGLE_APPLICATION_CREDENTIALS: stagingSa
    }));
    assert.equal(ok.credentialMode, 'service_account_file');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12B1-6: resolveGoogleOAuthRedirectUri blocks prod fallback in staging and for explicit non-prod projects', () => {
  assert.throws(
    () => resolveGoogleOAuthRedirectUri({
      env: { SANGAM_ENVIRONMENT: 'staging', VERCEL: '1', VERCEL_ENV: 'production' }
    }),
    /STAGING ISOLATION ERROR/
  );
  assert.throws(
    () => resolveGoogleOAuthRedirectUri({
      env: {
        SANGAM_ENVIRONMENT: 'staging',
        VERCEL: '1',
        GOOGLE_REDIRECT_URI: 'https://esangam.vercel.app/api/storage/google/callback'
      }
    }),
    /STAGING ISOLATION ERROR/
  );
  assert.throws(
    () => resolveGoogleOAuthRedirectUri({
      env: {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        FIREBASE_PROJECT_ID: 'sangam-staging-synth'
      }
    }),
    /STAGING ISOLATION ERROR/
  );
  assert.equal(
    resolveGoogleOAuthRedirectUri({
      env: {
        SANGAM_ENVIRONMENT: 'staging',
        VERCEL: '1',
        VERCEL_ENV: 'production',
        GOOGLE_REDIRECT_URI: 'https://sangam-staging.vercel.app/api/storage/google/callback/'
      }
    }),
    'https://sangam-staging.vercel.app/api/storage/google/callback'
  );
});

test('12B1-7: getProjectId refuses fallback to sangam-30ac8 when SANGAM_ENVIRONMENT=staging', () => {
  const prevEnv = process.env.SANGAM_ENVIRONMENT;
  const prevPid = process.env.FIREBASE_PROJECT_ID;
  const prevVPid = process.env.VITE_FIREBASE_PROJECT_ID;
  const prevDemo = process.env.SANGAM_DEMO_MODE;
  const prevTestEmu = process.env.SANGAM_TEST_EMULATOR_MODE;
  try {
    delete process.env.SANGAM_DEMO_MODE;
    delete process.env.SANGAM_TEST_EMULATOR_MODE;
    process.env.SANGAM_ENVIRONMENT = 'staging';
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.VITE_FIREBASE_PROJECT_ID;
    assert.throws(() => getProjectId(), /STAGING ISOLATION ERROR/);

    process.env.FIREBASE_PROJECT_ID = 'sangam-30ac8';
    process.env.VITE_FIREBASE_PROJECT_ID = 'sangam-30ac8';
    assert.throws(() => getProjectId(), /STAGING ISOLATION ERROR/);
  } finally {
    if (prevEnv === undefined) delete process.env.SANGAM_ENVIRONMENT; else process.env.SANGAM_ENVIRONMENT = prevEnv;
    if (prevPid === undefined) delete process.env.FIREBASE_PROJECT_ID; else process.env.FIREBASE_PROJECT_ID = prevPid;
    if (prevVPid === undefined) delete process.env.VITE_FIREBASE_PROJECT_ID; else process.env.VITE_FIREBASE_PROJECT_ID = prevVPid;
    if (prevDemo === undefined) delete process.env.SANGAM_DEMO_MODE; else process.env.SANGAM_DEMO_MODE = prevDemo;
    if (prevTestEmu === undefined) delete process.env.SANGAM_TEST_EMULATOR_MODE; else process.env.SANGAM_TEST_EMULATOR_MODE = prevTestEmu;
  }
});

test('12B1-8: Frontend & Vite build reject invalid/production staging config and allow valid staging config', () => {
  assert.equal(assertValidStagingFrontendConfig(makeValidStagingFrontendEnv()).projectId, 'sangam-staging-synth');
  for (const override of [
    { VITE_FIREBASE_PROJECT_ID: '' },
    { VITE_FIREBASE_PROJECT_ID: 'sangam-30ac8' },
    { VITE_FIREBASE_PROJECT_ID: 'demo-sangam-local' },
    { VITE_FIREBASE_API_KEY: 'demo-api-key' },
    { VITE_FIREBASE_AUTH_DOMAIN: 'sangam-30ac8.firebaseapp.com' },
    { FIREBASE_PROJECT_ID: 'other-backend-proj' },
    { VITE_API_BASE_URL: 'https://esangam.vercel.app' },
    { VITE_USE_EMULATORS: 'true' },
    { VITE_SANGAM_DEMO_MODE: 'true' },
    { GOOGLE_REDIRECT_URI: 'https://esangam.vercel.app/api/storage/google/callback' }
  ]) {
    assert.throws(
      () => assertValidStagingFrontendConfig(makeValidStagingFrontendEnv(override)),
      /STAGING ISOLATION ERROR/,
      `Expected frontend override ${JSON.stringify(override)} to fail closed`
    );
  }

  // Verify vite.config.js build command fails closed on staging targeting prod
  const prevFlag = process.env.VITE_SANGAM_ENVIRONMENT;
  const prevProj = process.env.VITE_FIREBASE_PROJECT_ID;
  try {
    process.env.VITE_SANGAM_ENVIRONMENT = 'staging';
    process.env.VITE_FIREBASE_PROJECT_ID = 'sangam-30ac8';
    assert.throws(
      () => viteConfigFn({ mode: 'production', command: 'build' }),
      /STAGING ISOLATION ERROR/
    );
  } finally {
    if (prevFlag === undefined) delete process.env.VITE_SANGAM_ENVIRONMENT; else process.env.VITE_SANGAM_ENVIRONMENT = prevFlag;
    if (prevProj === undefined) delete process.env.VITE_FIREBASE_PROJECT_ID; else process.env.VITE_FIREBASE_PROJECT_ID = prevProj;
  }
});

test('12B2-1: Single staging marker activates fail-closed staging validation (either backend or frontend)', () => {
  assert.equal(isStagingEnvironment({ SANGAM_ENVIRONMENT: 'staging' }), true);
  assert.equal(isStagingEnvironment({ VITE_SANGAM_ENVIRONMENT: 'staging' }), true);
  assert.throws(
    () => assertValidStagingBackendConfig(makeValidStagingBackendEnv({
      SANGAM_ENVIRONMENT: '',
      VITE_SANGAM_ENVIRONMENT: 'staging',
      FIREBASE_PROJECT_ID: 'sangam-30ac8'
    })),
    /STAGING ISOLATION ERROR/
  );
  assert.throws(
    () => assertValidStagingFrontendConfig(makeValidStagingFrontendEnv({
      VITE_SANGAM_ENVIRONMENT: '',
      SANGAM_ENVIRONMENT: 'staging',
      VITE_FIREBASE_PROJECT_ID: 'sangam-30ac8'
    })),
    /STAGING ISOLATION ERROR/
  );
});

test('12B2-2: Conflicting frontend vs backend environment markers fail closed', () => {
  assert.throws(
    () => assertValidStagingBackendConfig(makeValidStagingBackendEnv({
      SANGAM_ENVIRONMENT: 'staging',
      VITE_SANGAM_ENVIRONMENT: 'production'
    })),
    /Environment marker mismatch/
  );
  assert.throws(
    () => assertValidStagingBackendConfig(makeValidStagingBackendEnv({
      SANGAM_ENVIRONMENT: 'production',
      VITE_SANGAM_ENVIRONMENT: 'staging'
    })),
    /Environment marker mismatch/
  );
  assert.throws(
    () => assertValidStagingFrontendConfig(makeValidStagingFrontendEnv({
      VITE_SANGAM_ENVIRONMENT: 'staging',
      SANGAM_ENVIRONMENT: 'production'
    })),
    /Environment marker mismatch/
  );
  assert.throws(
    () => assertValidStagingFrontendConfig(makeValidStagingFrontendEnv({
      VITE_SANGAM_ENVIRONMENT: 'production',
      SANGAM_ENVIRONMENT: 'staging'
    })),
    /Environment marker mismatch/
  );
});

test('12B2-3: Gap 12B2-3 resolved — unidentified deployments fail closed and cannot fall back to production', () => {
  // Explicit non-prod project ID + NO staging markers -> still blocks esangam.vercel.app fallback on Vercel prod
  assert.throws(
    () => resolveGoogleOAuthRedirectUri({
      env: {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        FIREBASE_PROJECT_ID: 'sangam-staging-unmarked'
      }
    }),
    /STAGING ISOLATION ERROR/
  );

  // Completely missing deployment config on Vercel / NODE_ENV=production MUST fail closed
  assert.equal(hasPositiveProductionIdentity({ VERCEL: '1', VERCEL_ENV: 'production' }), false);
  assert.throws(
    () => resolveGoogleOAuthRedirectUri({ env: { VERCEL: '1', VERCEL_ENV: 'production' } }),
    /DEPLOYMENT IDENTITY ERROR/
  );
  assert.throws(
    () => assertPositiveDeploymentIdentity({ VERCEL: '1', VERCEL_ENV: 'production' }),
    /DEPLOYMENT IDENTITY ERROR/
  );
  assert.throws(
    () => assertPositiveDeploymentIdentity({ NODE_ENV: 'production' }),
    /DEPLOYMENT IDENTITY ERROR/
  );

  // Unknown deployment identities fail closed
  assert.throws(
    () => assertPositiveDeploymentIdentity({ VERCEL: '1', SANGAM_ENVIRONMENT: 'qa' }),
    /DEPLOYMENT IDENTITY ERROR.*Unknown/
  );
  assert.throws(
    () => assertPositiveDeploymentIdentity({
      VERCEL: '1',
      VERCEL_PROJECT_PRODUCTION_URL: 'random-unknown.vercel.app'
    }),
    /DEPLOYMENT IDENTITY ERROR/
  );

  // Inconsistent frontend vs backend identities fail closed
  assert.throws(
    () => assertPositiveDeploymentIdentity({
      VERCEL: '1',
      FIREBASE_PROJECT_ID: 'sangam-30ac8',
      VITE_FIREBASE_PROJECT_ID: 'sangam-staging-other'
    }),
    /DEPLOYMENT IDENTITY ERROR.*disagrees/
  );
  assert.throws(
    () => assertPositiveDeploymentIdentity({
      VERCEL: '1',
      SANGAM_ENVIRONMENT: 'production',
      VITE_SANGAM_ENVIRONMENT: 'staging'
    }),
    /Conflicting environment markers/
  );

  // Legitimate existing production passes positively with zero cloud changes
  assert.equal(
    hasPositiveProductionIdentity({
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_PROJECT_PRODUCTION_URL: 'esangam.vercel.app'
    }),
    true
  );
  assert.equal(
    assertPositiveDeploymentIdentity({
      VERCEL: '1',
      VERCEL_ENV: 'production',
      FIREBASE_PROJECT_ID: 'sangam-30ac8',
      VITE_FIREBASE_PROJECT_ID: 'sangam-30ac8'
    }).projectId,
    'sangam-30ac8'
  );
  assert.equal(
    resolveGoogleOAuthRedirectUri({
      env: {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        FIREBASE_PROJECT_ID: 'sangam-30ac8'
      }
    }),
    'https://esangam.vercel.app/api/storage/google/callback'
  );
});

test('12B2-4: Staging Vercel project with VERCEL_ENV=production rejects prod creds, URLs, and mismatched projects', () => {
  const validWithProdVercelEnv = makeValidStagingBackendEnv({
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'production'
  });
  assert.equal(assertValidStagingBackendConfig(validWithProdVercelEnv).projectId, 'sangam-staging-synth');
  assert.throws(
    () => assertValidStagingBackendConfig(makeValidStagingBackendEnv({
      NODE_ENV: 'production',
      VERCEL: '1',
      VERCEL_ENV: 'production',
      FIREBASE_CLIENT_EMAIL: 'admin@sangam-30ac8.iam.gserviceaccount.com'
    })),
    /STAGING ISOLATION ERROR/
  );
  assert.throws(
    () => assertValidStagingBackendConfig(makeValidStagingBackendEnv({
      NODE_ENV: 'production',
      VERCEL: '1',
      VERCEL_ENV: 'production',
      FRONTEND_URL: 'https://esangam.vercel.app'
    })),
    /STAGING ISOLATION ERROR/
  );
});
