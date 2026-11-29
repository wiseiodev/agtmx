import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { signInWithGoogle, startApp } from '../test/app.ts'
import { account, auditEvents, invitation, member, organization, user } from './db/schema.ts'
import { bootstrapOwner } from './db/seed.ts'

const { app, db, pool, databaseUrl } = await startApp()
after(() => pool.end())

const json = (body: unknown, cookie: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie },
  body: JSON.stringify(body),
})

test('Google is the only sign-in method', async () => {
  const response = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ email: 'owner@example.org', password: 'a-long-password' }),
  })

  assert.notEqual(response.status, 200)
  assert.equal(response.headers.getSetCookie().length, 0)
})

test('a Google account without an invitation gets an error and no user row', async () => {
  const { callback } = await signInWithGoogle(app, 'stranger@example.com')

  assert.equal(callback.status, 403)
  assert.deepEqual(await callback.json(), { message: 'An invitation is required' })
  assert.deepEqual(await db.select().from(user).where(eq(user.email, 'stranger@example.com')), [])
})

test('the seed is idempotent and the first Google sign-in reaches owner access', async () => {
  await bootstrapOwner(databaseUrl, 'owner@example.org')
  await bootstrapOwner(databaseUrl, 'owner@example.org')
  assert.equal((await db.select().from(organization)).length, 1)
  assert.equal((await db.select().from(member)).length, 1)

  const unverified = await signInWithGoogle(app, 'owner@example.org', { emailVerified: false })
  assert.equal(unverified.callback.status, 302)
  assert.match(unverified.callback.headers.get('location') ?? '', /error=/)
  assert.deepEqual(await db.select().from(account), [])

  const { callback, cookie } = await signInWithGoogle(app, 'owner@example.org')
  assert.equal(callback.status, 302)
  assert.equal(callback.headers.get('location'), '/')

  const organizations = await (
    await app.request('/api/auth/organization/list', { headers: { cookie } })
  ).json()
  assert.deepEqual(
    organizations.map((org: { name: string; slug: string }) => [org.name, org.slug]),
    [['Agent Messaging', 'agtmx']]
  )
  const [owner] = await db.select().from(user).where(eq(user.email, 'owner@example.org'))
  const [membership] = await db.select().from(member).where(eq(member.userId, owner.id))
  assert.equal(membership.role, 'owner')
})

test('an owner invites a member, link scanners leave the link usable, and the member accepts', async () => {
  const { cookie: ownerCookie } = await signInWithGoogle(app, 'owner@example.org')
  const [org] = await db.select().from(organization)

  const owner = await app.request(
    '/v1/admin/invitations',
    json({ organizationId: org.id, email: 'Pat@Example.com', role: 'owner' }, ownerCookie)
  )
  assert.equal(owner.status, 400)

  const raw = await app.request('/api/auth/organization/invite-member', {
    ...json({ organizationId: org.id, email: 'pat@example.com', role: 'member' }, ownerCookie),
  })
  assert.equal(raw.status, 404)

  const response = await app.request(
    '/v1/admin/invitations',
    json({ organizationId: org.id, email: 'Pat@Example.com', role: 'member' }, ownerCookie)
  )
  assert.equal(response.status, 201)
  const { invitation: created, url } = await response.json()
  assert.equal(url, `http://localhost/v1/invitations/${created.id}/accept`)
  const [audit] = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, 'invitation.create'))
  const retry = await app.request(
    '/v1/admin/invitations',
    json({ organizationId: org.id, email: 'pat@example.com', role: 'member' }, ownerCookie)
  )
  assert.equal(retry.status, 200)
  assert.equal((await retry.json()).url, url)
  const otherRole = await app.request(
    '/v1/admin/invitations',
    json({ organizationId: org.id, email: 'pat@example.com', role: 'admin' }, ownerCookie)
  )
  assert.equal(otherRole.status, 409)
  assert.equal(
    (await db.select().from(auditEvents).where(eq(auditEvents.action, 'invitation.create'))).length,
    1
  )
  assert.equal(audit.organizationId, org.id)
  assert.deepEqual(
    { ...audit.detail, expiresAt: undefined },
    { invitationId: created.id, email: 'pat@example.com', role: 'member', expiresAt: undefined }
  )
  assert.equal(
    (await db.select().from(auditEvents).where(eq(auditEvents.action, 'invitation.resend'))).length,
    1
  )

  const acceptPath = new URL(url).pathname
  for (const method of ['GET', 'GET', 'HEAD']) {
    const scan = await app.request(acceptPath, { method })
    assert.equal(scan.status, 302)
    assert.match(scan.headers.get('location') ?? '', /^https:\/\/accounts\.google\.com\//)
  }
  const [stillPending] = await db.select().from(invitation).where(eq(invitation.id, created.id))
  assert.equal(stillPending.status, 'pending')

  const { callback, cookie } = await signInWithGoogle(app, 'pat@example.com', { path: acceptPath })
  assert.equal(callback.status, 302)
  assert.equal(callback.headers.get('location'), acceptPath)

  const accepted = await app.request(acceptPath, { headers: { cookie } })
  assert.equal(accepted.status, 200)
  const [pat] = await db.select().from(user).where(eq(user.email, 'pat@example.com'))
  const [membership] = await db
    .select()
    .from(member)
    .where(and(eq(member.userId, pat.id), eq(member.organizationId, org.id)))
  assert.equal(membership.role, 'member')
  assert.equal(
    (await app.request('/v1/invitations/not-a-uuid/accept', { headers: { cookie } })).status,
    404
  )
  const again = await app.request(
    '/v1/admin/invitations',
    json({ organizationId: org.id, email: 'pat@example.com', role: 'member' }, ownerCookie)
  )
  assert.equal(again.status, 409)
})

test('concurrent invites for one email create one invitation, and a bad email is rejected', async () => {
  const { cookie: ownerCookie } = await signInWithGoogle(app, 'owner@example.org')
  const [org] = await db.select().from(organization)
  const responses = await Promise.all(
    (['admin', 'member'] as const).map((role) =>
      app.request(
        '/v1/admin/invitations',
        json({ organizationId: org.id, email: 'kim@example.com', role }, ownerCookie)
      )
    )
  )
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409])
  assert.equal(
    (await db.select().from(invitation).where(eq(invitation.email, 'kim@example.com'))).length,
    1
  )

  for (const email of ['a@x.com, b@x.com', 'a,b@x.com', 'a@x..com', 'pat']) {
    const bad = await app.request(
      '/v1/admin/invitations',
      json({ organizationId: org.id, email, role: 'member' }, ownerCookie)
    )
    assert.equal(bad.status, 400, email)
    assert.deepEqual(await bad.json(), { error: 'email must be an email address' })
  }
})

test('an owner withdraws an invitation, and its link stops working', async () => {
  const { cookie: ownerCookie } = await signInWithGoogle(app, 'owner@example.org')
  const [org] = await db.select().from(organization)
  const created = await app.request(
    '/v1/admin/invitations',
    json({ organizationId: org.id, email: 'sam@example.com', role: 'admin' }, ownerCookie)
  )
  const { invitation: sent, url } = await created.json()

  const cancel = await app.request(`/v1/admin/invitations/${sent.id}`, {
    method: 'DELETE',
    headers: { origin: 'http://localhost', cookie: ownerCookie },
  })
  assert.equal(cancel.status, 204)
  const [audit] = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, 'invitation.cancel'))
  assert.deepEqual(audit.detail, { invitationId: sent.id, email: 'sam@example.com', role: 'admin' })

  const { callback } = await signInWithGoogle(app, 'sam@example.com', {
    path: new URL(url).pathname,
  })
  assert.equal(callback.status, 403)
})

test('Better Auth routes that would skip the audit trail are off', async () => {
  const { cookie } = await signInWithGoogle(app, 'owner@example.org')
  const [org] = await db.select().from(organization)
  for (const path of [
    'update-member-role',
    'remove-member',
    'cancel-invitation',
    'leave',
    'update',
  ]) {
    const response = await app.request(
      `/api/auth/organization/${path}`,
      json({ organizationId: org.id }, cookie)
    )
    assert.equal(response.status, 404, path)
  }
  const deletion = await app.request(
    '/api/auth/organization/delete',
    json({ organizationId: org.id }, cookie)
  )
  assert.notEqual(deletion.status, 200)
  assert.equal((await db.select().from(organization)).length, 1)
  assert.equal((await db.select().from(member)).length, 2)
})

test('an unverified Google email cannot use an invitation', async () => {
  const [org] = await db.select().from(organization)
  const [owner] = await db.select().from(user).where(eq(user.email, 'owner@example.org'))
  await db.insert(invitation).values({
    organizationId: org.id,
    email: 'unverified@example.com',
    role: 'member',
    inviterId: owner.id,
    expiresAt: new Date(Date.now() + 60_000),
  })

  const { callback } = await signInWithGoogle(app, 'unverified@example.com', {
    emailVerified: false,
  })

  assert.equal(callback.status, 403)
  assert.deepEqual(await db.select().from(user).where(eq(user.email, 'unverified@example.com')), [])
})

test('an expired invitation does not open sign-up', async () => {
  const [org] = await db.select().from(organization)
  const [owner] = await db.select().from(user).where(eq(user.email, 'owner@example.org'))
  await db.insert(invitation).values({
    organizationId: org.id,
    email: 'late@example.com',
    role: 'member',
    inviterId: owner.id,
    expiresAt: new Date(Date.now() - 1000),
  })

  const { callback } = await signInWithGoogle(app, 'late@example.com')

  assert.equal(callback.status, 403)
  assert.deepEqual(await db.select().from(user).where(eq(user.email, 'late@example.com')), [])
})

async function capturedLogs(run: () => Promise<void>) {
  const lines: string[] = []
  const original = { error: console.error, warn: console.warn }
  console.error = (...args: unknown[]) =>
    lines.push(args.map((arg) => JSON.stringify(arg) ?? String(arg)).join(' '))
  console.warn = console.error
  try {
    await run()
  } finally {
    Object.assign(console, original)
  }
  return lines.join('\n')
}

async function inviteDirectly(email: string) {
  const [org] = await db.select().from(organization)
  const [owner] = await db.select().from(user).where(eq(user.email, 'owner@example.org'))
  const [sent] = await db
    .insert(invitation)
    .values({
      organizationId: org.id,
      email,
      role: 'admin',
      inviterId: owner.id,
      expiresAt: new Date(Date.now() + 60_000),
    })
    .returning()
  return sent
}

test('the database stores no Google tokens', async () => {
  const rows = await db.select().from(account)
  assert.ok(rows.length > 0)
  for (const row of rows) {
    assert.deepEqual([row.accessToken, row.refreshToken, row.idToken], [null, null, null])
  }
})

test('a failed account insert rolls back the new user and logs no token', async () => {
  await inviteDirectly('rollback@example.com')
  await db.execute(sql`alter table agtmx.account add constraint test_block check (false) not valid`)
  let callback: Response | undefined
  const logs = await capturedLogs(async () => {
    callback = (await signInWithGoogle(app, 'rollback@example.com')).callback
  })
  await db.execute(sql`alter table agtmx.account drop constraint test_block`)

  assert.match(callback?.headers.get('location') ?? '', /error=/)
  assert.deepEqual(await db.select().from(user).where(eq(user.email, 'rollback@example.com')), [])
  assert.doesNotMatch(logs, /google-access-token|eyJ/)
})

test('a failed session update rolls back the acceptance and logs no session token', async () => {
  const sent = await inviteDirectly('accept-fail@example.com')
  const path = `/v1/invitations/${sent.id}/accept`
  const { cookie } = await signInWithGoogle(app, 'accept-fail@example.com', { path })
  const sessionToken = decodeURIComponent(cookie.match(/session_token=([^;.]+)/)?.[1] ?? '')
  assert.ok(sessionToken)
  await db.execute(sql`
    create function test_block() returns trigger language plpgsql as $$
    begin raise exception 'blocked'; end $$;
    create trigger test_block before update on agtmx.session for each row execute function test_block();
  `)
  let status = 0
  const logs = await capturedLogs(async () => {
    status = (await app.request(path, { headers: { cookie } })).status
  })
  await db.execute(sql`drop trigger test_block on agtmx.session; drop function test_block();`)

  assert.notEqual(status, 200)
  const [pending] = await db.select().from(invitation).where(eq(invitation.id, sent.id))
  assert.equal(pending.status, 'pending')
  const [invitee] = await db.select().from(user).where(eq(user.email, 'accept-fail@example.com'))
  assert.deepEqual(await db.select().from(member).where(eq(member.userId, invitee.id)), [])
  assert.ok(!logs.includes(sessionToken))
})
