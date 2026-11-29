import { APIError } from 'better-auth/api'
import { sql } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { isUuid } from './access.ts'
import { admin } from './admin.ts'
import { auth } from './auth.ts'
import { db } from './db/client.ts'
import { mailboxRoutes } from './messages.ts'

export const app = new Hono()

app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status)
  if (error instanceof APIError) {
    return c.json({ error: error.message }, error.statusCode as ContentfulStatusCode)
  }
  const cause = error.cause instanceof Error ? error.cause : error
  console.error('Unhandled error', {
    name: error.name,
    code: 'code' in cause ? cause.code : undefined,
  })
  return c.json({ error: 'Internal server error' }, 500)
})

app.get('/health', async (c) => {
  await db.execute(sql`select 1`)
  return c.json({
    ok: true,
    stage: process.env.STAGE ?? 'local',
    commit: process.env.COMMIT_SHA ?? 'local',
  })
})

app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw))

async function googleSignIn(c: Context, callbackURL: string) {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET)
    throw new HTTPException(503, {
      message: 'Set Google OAuth credentials to enable console sign-in.',
    })
  const { headers, response } = await auth.api.signInSocial({
    body: { provider: 'google', callbackURL },
    headers: c.req.raw.headers,
    returnHeaders: true,
  })
  if (!response.url) throw new HTTPException(500, { message: 'Google sign-in did not start' })
  for (const cookie of headers.getSetCookie()) c.header('set-cookie', cookie, { append: true })
  return c.redirect(response.url)
}

app.get('/sign-in', (c) => googleSignIn(c, '/'))

app.get('/v1/invitations/:id/accept', async (c) => {
  const invitationId = c.req.param('id')
  if (!isUuid(invitationId)) throw new HTTPException(404, { message: 'Invitation not found' })
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) {
    return googleSignIn(c, `/v1/invitations/${invitationId}/accept`)
  }
  const accepted = await auth.api.acceptInvitation({
    headers: c.req.raw.headers,
    body: { invitationId },
  })
  if (c.req.header('accept')?.includes('text/html')) return c.redirect('/')
  return c.json(accepted)
})

app.route('/v1/admin', admin)
app.route('/v1/mailboxes', mailboxRoutes)
