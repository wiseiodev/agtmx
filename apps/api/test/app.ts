import type { Hono } from 'hono'
import { createTestDatabase } from './postgres.ts'

export const OWNER_EMAIL = 'owner@example.org'

export async function startApp() {
  const databaseUrl = await createTestDatabase()
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl,
    BETTER_AUTH_URL: 'http://localhost',
    BETTER_AUTH_SECRET: 'test-secret-with-at-least-32-characters',
    GOOGLE_CLIENT_ID: 'test-client-id',
    GOOGLE_CLIENT_SECRET: 'test-client-secret',
    ATTACHMENTS_BUCKET: 'test-attachments',
    AWS_REGION: 'us-west-2',
    AWS_ACCESS_KEY_ID: 'test-access-key',
    AWS_SECRET_ACCESS_KEY: 'test-secret-key',
  })
  delete process.env.AWS_SESSION_TOKEN
  const { app } = await import('../src/app.ts')
  const { db, pool } = await import('../src/db/client.ts')
  pool.options.connectionTimeoutMillis = 5_000
  return { app, db, pool, databaseUrl }
}

function cookieHeader(response: Response, previous = '') {
  const cookies = new Map(
    previous
      .split('; ')
      .filter(Boolean)
      .map((cookie) => cookie.split('=', 2) as [string, string])
  )
  for (const cookie of response.headers.getSetCookie()) {
    const [name, value] = cookie.split(';')[0].split('=', 2)
    cookies.set(name, value)
  }
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ')
}

function unsignedIdToken(claims: Record<string, unknown>) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.`
}

export async function signInWithGoogle(
  app: Hono,
  email: string,
  { path = '/sign-in', emailVerified = true } = {}
) {
  const start = await app.request(path)
  const authorizationUrl = new URL(start.headers.get('location') ?? '')
  const state = authorizationUrl.searchParams.get('state')
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    if (
      !String(input instanceof Request ? input.url : input).startsWith(
        'https://oauth2.googleapis.com/token'
      )
    ) {
      return realFetch(input, init)
    }
    return Response.json({
      access_token: 'google-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      id_token: unsignedIdToken({
        sub: `google-${email}`,
        email,
        email_verified: emailVerified,
        name: email.split('@')[0],
      }),
    })
  }
  try {
    const callback = await app.request(`/api/auth/callback/google?code=test-code&state=${state}`, {
      headers: { cookie: cookieHeader(start) },
    })
    return { callback, cookie: cookieHeader(callback, cookieHeader(start)) }
  } finally {
    globalThis.fetch = realFetch
  }
}
