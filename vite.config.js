import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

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

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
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
