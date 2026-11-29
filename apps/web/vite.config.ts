import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

import { config } from '../../messaging.config.ts'

const api = `http://localhost:${process.env.API_PORT ?? 8788}`

export default defineConfig({
  define: {
    __BRAND__: JSON.stringify(config.brand),
    __MAIL_DOMAIN__: JSON.stringify(config.mailDomain),
  },
  plugins: [tailwindcss()],
  server: {
    port: 8787,
    strictPort: true,
    proxy: Object.fromEntries(['/v1', '/api', '/health', '/sign-in'].map((path) => [path, api])),
  },
})
