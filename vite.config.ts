import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { SERVER, PROXY } from './src/services/remoteData'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

/** Stands in for functions/gmt-server, which only runs on Cloudflare. */
const proxy = { [PROXY]: { target: SERVER, changeOrigin: true, rewrite: (p: string) => '/' + p.slice(PROXY.length) } }

export default defineConfig({
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  worker: { format: 'es' },
  server: { headers: isolationHeaders, proxy },
  preview: { headers: isolationHeaders, proxy },
  build: { outDir: 'dist', chunkSizeWarningLimit: 4000 },
})
