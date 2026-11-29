import { randomBytes } from 'node:crypto'
import { serve } from '@hono/node-server'

process.env.STAGE = 'local'
if (!process.env.BETTER_AUTH_SECRET)
  process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('base64url')

const port = Number(process.env.PORT ?? 8788)
process.env.BETTER_AUTH_URL ??= 'http://localhost:8787'

const { app } = await import('./app.ts')

serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => {
  console.log(`Messaging API on http://localhost:${port}`)
})
