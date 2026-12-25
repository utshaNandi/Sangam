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

const ALLOWED_DEV_PROXY_TARGETS = new Set([
  'http://localhost:3001',
  'http://127.0.0.1:3001',
  'https://esangam.vercel.app',
])

function resolveDevApiProxyTarget(env) {
  const raw = (env.VITE_DEV_API_PROXY_TARGET || '').trim().replace(/\/$/, '')
  if (!raw) {
    return 'http://localhost:3001'
  }
  if (!ALLOWED_DEV_PROXY_TARGETS.has(raw)) {
    throw new Error(
      `Invalid VITE_DEV_API_PROXY_TARGET '${raw}'. Allowed targets: ${[...ALLOWED_DEV_PROXY_TARGETS].join(', ')}`
    )
  }
  return raw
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

  // Standard modes (`npm run dev`, `npm run build`) — unchanged existing behavior
  // Load ONLY the explicit dev proxy variable — never read or expose backend secrets
  const devProxyEnv = loadEnv(mode, process.cwd(), 'VITE_DEV_API_PROXY_TARGET')
  const apiProxyTarget = resolveDevApiProxyTarget(devProxyEnv)

  return {
    plugins: [react()],
    server: {
      host: true,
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
