import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import {
  DEMO_CONFIG,
  assertSafeDemoConfig,
} from './src/firebase/demoConfig.js'
import {
  validateFrontendDemoConfig,
  assertLoopbackDemoApiUrl,
  verifyDemoBackendIdentity,
} from './src/firebase/demoGuard.js'

import {
  assertSafeDevApiProxyTarget,
  assertSafeLocalDevFirebaseConfig,
  isStagingFrontendEnvironment,
  assertValidStagingFrontendConfig,
} from './src/firebase/localDevSafety.js'

function resolveDevApiProxyTarget(env, allowProductionOptIn = false) {
  return assertSafeDevApiProxyTarget(env.VITE_DEV_API_PROXY_TARGET || '', {
    allowProductionOptIn,
  })
}

/**
 * Builds isolated frontend-demo configuration strictly from the committed,
 * non-sensitive `DEMO_CONFIG` module. Never reads `.env` or `.env.local`.
 */
function loadIsolatedDemoEnv() {
  assertSafeDemoConfig(DEMO_CONFIG)

  const effectiveEnv = {
    PROD: false,
    DEV: true,
    MODE: 'frontend-demo',
    NODE_ENV: 'development',
    VITE_SANGAM_DEMO_MODE: 'true',
    VITE_USE_EMULATORS: 'true',
    VITE_FIREBASE_API_KEY: process.env.VITE_FIREBASE_API_KEY || DEMO_CONFIG.apiKey,
    VITE_FIREBASE_AUTH_DOMAIN: DEMO_CONFIG.authDomain,
    VITE_FIREBASE_PROJECT_ID: process.env.VITE_FIREBASE_PROJECT_ID || DEMO_CONFIG.projectId,
    VITE_FIREBASE_STORAGE_BUCKET: DEMO_CONFIG.storageBucket,
    VITE_FIREBASE_MESSAGING_SENDER_ID: DEMO_CONFIG.messagingSenderId,
    VITE_FIREBASE_APP_ID: DEMO_CONFIG.appId,
    VITE_AUTH_EMULATOR_HOST: process.env.VITE_AUTH_EMULATOR_HOST || DEMO_CONFIG.authEmulatorHost,
    VITE_FIRESTORE_EMULATOR_HOST: process.env.VITE_FIRESTORE_EMULATOR_HOST || DEMO_CONFIG.firestoreEmulatorHost,
    VITE_API_BASE_URL: process.env.VITE_API_BASE_URL ?? DEMO_CONFIG.apiBaseUrl,
    VITE_DEV_API_PROXY_TARGET: process.env.VITE_DEV_API_PROXY_TARGET || DEMO_CONFIG.backendOrigin,
  }

  const validated = validateFrontendDemoConfig(effectiveEnv)
  const proxyTarget = assertLoopbackDemoApiUrl(
    effectiveEnv.VITE_DEV_API_PROXY_TARGET,
    'VITE_DEV_API_PROXY_TARGET'
  )

  return { parsed: effectiveEnv, validated, proxyTarget }
}

/**
 * Vite dev-server middleware that verifies the backend target is genuinely running
 * in isolated offline demo mode (`demoMode: true`, `projectId: 'demo-sangam-local'`,
 * `authMode: 'local_demo_emulator'`) before allowing ANY `/api` proxy traffic.
 */
function sangamDemoBackendGatePlugin(proxyTarget) {
  let lastVerifiedAt = 0
  const VERIFY_TTL_MS = 5000

  return {
    name: 'sangam-demo-backend-gate',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api', async (_req, res, next) => {
        const now = Date.now()
        if (now - lastVerifiedAt < VERIFY_TTL_MS) {
          return next()
        }
        try {
          await verifyDemoBackendIdentity(proxyTarget)
          lastVerifiedAt = now
          return next()
        } catch (err) {
          lastVerifiedAt = 0
          res.statusCode = 503
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              success: false,
              code: 'DEMO_BACKEND_NOT_VERIFIED',
              error: err?.message || 'Demo backend identity verification failed.',
            })
          )
        }
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode, command }) => {
  // Strictly forbid running production builds in frontend-demo mode
  if (mode === 'frontend-demo' && command === 'build') {
    throw new Error(
      'DEMO ISOLATION ERROR: Production builds (vite build) are forbidden with --mode frontend-demo.'
    )
  }

  if (mode === 'frontend-demo') {
    const { parsed, validated, proxyTarget } = loadIsolatedDemoEnv()
    return {
      // Prevent Vite from reading `.env` or `.env.local` in frontend-demo mode
      envDir: false,
      plugins: [react(), sangamDemoBackendGatePlugin(proxyTarget)],
      define: {
        'import.meta.env.VITE_SANGAM_DEMO_MODE': JSON.stringify('true'),
        'import.meta.env.VITE_USE_EMULATORS': JSON.stringify('true'),
        'import.meta.env.VITE_FIREBASE_API_KEY': JSON.stringify(DEMO_CONFIG.apiKey),
        'import.meta.env.VITE_FIREBASE_AUTH_DOMAIN': JSON.stringify(`${validated.projectId}.firebaseapp.com`),
        'import.meta.env.VITE_FIREBASE_PROJECT_ID': JSON.stringify(validated.projectId),
        'import.meta.env.VITE_FIREBASE_STORAGE_BUCKET': JSON.stringify(`${validated.projectId}.appspot.com`),
        'import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID': JSON.stringify(parsed.VITE_FIREBASE_MESSAGING_SENDER_ID),
        'import.meta.env.VITE_FIREBASE_APP_ID': JSON.stringify(parsed.VITE_FIREBASE_APP_ID),
        'import.meta.env.VITE_AUTH_EMULATOR_HOST': JSON.stringify(`${validated.authHost}:${validated.authPort}`),
        'import.meta.env.VITE_FIRESTORE_EMULATOR_HOST': JSON.stringify(`${validated.firestoreHost}:${validated.firestorePort}`),
        'import.meta.env.VITE_API_BASE_URL': JSON.stringify(''),
      },
      server: {
        // Dedicated demo port (5174) bound to loopback only with strictPort
        // so conflicts fail safely without touching normal dev (5173) or killing processes.
        host: DEMO_CONFIG.frontendHost,
        port: DEMO_CONFIG.frontendPort,
        strictPort: true,
        proxy: {
          '/api': {
            target: proxyTarget,
            changeOrigin: true,
            secure: false,
          },
        },
        watch: {
          ignored: ['**/dist/**', '**/.git/**', '**/.emulator-data/**'],
        },
      },
    }
  }

  // Production / staging builds (`npm run build`)
  if (command === 'build') {
    const fileBuildEnv = loadEnv(mode, process.cwd(), '')
    const validationEnv = {
      ...fileBuildEnv,
      ...process.env,
    }
    if (isStagingFrontendEnvironment(validationEnv)) {
      assertValidStagingFrontendConfig(validationEnv)
    }
    return {
      plugins: [react()],
      build: {
        outDir: 'dist',
      },
    }
  }

  // Ordinary local dev (`npm run dev`, port 5173) — FD-044 fail-closed by default.
  // Never expose backend secrets to Vite client bundle; inspect only VITE_* + explicit opt-in flag.
  const devEnv = loadEnv(mode, process.cwd(), 'VITE_')
  const effectiveDevEnv = {
    ...devEnv,
    ...(process.env.VITE_DEV_API_PROXY_TARGET !== undefined
      ? { VITE_DEV_API_PROXY_TARGET: process.env.VITE_DEV_API_PROXY_TARGET }
      : {}),
    ...(process.env.VITE_FIREBASE_PROJECT_ID !== undefined
      ? { VITE_FIREBASE_PROJECT_ID: process.env.VITE_FIREBASE_PROJECT_ID }
      : {}),
    ...(process.env.VITE_FIREBASE_AUTH_DOMAIN !== undefined
      ? { VITE_FIREBASE_AUTH_DOMAIN: process.env.VITE_FIREBASE_AUTH_DOMAIN }
      : {}),
    ...(process.env.VITE_FIREBASE_STORAGE_BUCKET !== undefined
      ? { VITE_FIREBASE_STORAGE_BUCKET: process.env.VITE_FIREBASE_STORAGE_BUCKET }
      : {}),
    ...(process.env.VITE_ALLOW_PROD_IN_LOCAL_DEV !== undefined
      ? { VITE_ALLOW_PROD_IN_LOCAL_DEV: process.env.VITE_ALLOW_PROD_IN_LOCAL_DEV }
      : {}),
    ...(process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV !== undefined
      ? { SANGAM_ALLOW_PROD_IN_LOCAL_DEV: process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV }
      : {}),
  }
  const allowProductionOptIn =
    effectiveDevEnv.SANGAM_ALLOW_PROD_IN_LOCAL_DEV === 'true' ||
    effectiveDevEnv.VITE_ALLOW_PROD_IN_LOCAL_DEV === 'true'

  const apiProxyTarget = resolveDevApiProxyTarget(effectiveDevEnv, allowProductionOptIn)
  assertSafeLocalDevFirebaseConfig(effectiveDevEnv, { allowProductionOptIn })

  if (allowProductionOptIn) {
    console.warn(
      '[Sangam FD-044 Safety Warning] Explicit production opt-in is enabled in local dev (SANGAM_ALLOW_PROD_IN_LOCAL_DEV / VITE_ALLOW_PROD_IN_LOCAL_DEV). ' +
      'Prefer `npm run dev:frontend` (http://127.0.0.1:5174) for all local testing.'
    )
  }

  return {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      proxy: {
        '/api': {
          target: apiProxyTarget,
          changeOrigin: true,
          secure: true,
        },
      },
      watch: {
        ignored: ['**/dist/**', '**/.git/**'],
      },
    },
  }
})
