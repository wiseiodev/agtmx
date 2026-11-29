import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { signInWithGoogle, startApp } from '../test/app.ts'
import { member, organization, user } from './db/schema.ts'
import { bootstrapOwner } from './db/seed.ts'

const { app, db, pool, databaseUrl } = await startApp()
after(() => pool.end())

const post = (path: string, body: unknown, cookie: string) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie },
    body: JSON.stringify(body),
  })

async function fillTo(organizationId: string, count: number) {
  const missing = count - (await db.select().from(member)).length
  const people = await db
    .insert(user)
    .values(
      Array.from({ length: missing }, (_, index) => ({
        name: `Filler ${count}-${index}`,
        email: `filler-${count}-${index}@example.com`,
        emailVerified: true,
      }))
    )
    .returning({ id: user.id })
  await db
    .insert(member)
    .values(people.map(({ id }) => ({ organizationId, userId: id, role: 'member' })))
}

test('invitations work at 99, at 100, and past 100 members', async () => {
  await bootstrapOwner(databaseUrl, 'owner@example.org')
  const [org] = await db.select().from(organization)
  const { cookie: owner } = await signInWithGoogle(app, 'owner@example.org')

  async function invite(email: string) {
    const response = await post(
      '/v1/admin/invitations',
      { organizationId: org.id, email, role: 'member' },
      owner
    )
    assert.equal(response.status, 201)
    return (await response.json()) as { invitation: { id: string }; url: string }
  }
  async function joinedByLink(email: string) {
    const { url } = await invite(email)
    const path = new URL(url).pathname
    const { cookie } = await signInWithGoogle(app, email, { path })
    return (await app.request(path, { headers: { cookie } })).status
  }

  const ownerReads = await Promise.all(
    [
      `/api/auth/organization/list-members?organizationId=${org.id}`,
      `/api/auth/organization/list-members?organizationId=${org.id}&limit=10`,
      `/api/auth/organization/get-full-organization?organizationId=${org.id}`,
      `/api/auth/organization/get-full-organization?organizationId=${org.id}&membersLimit=10`,
    ].map((path) => app.request(path, { headers: { cookie: owner } }))
  )
  assert.deepEqual(
    ownerReads.map((response) => response.status),
    [200, 200, 200, 200]
  )
  const [ownerMember] = await db.select().from(member)
  for (const response of ownerReads) {
    const body = await response.json()
    assert.deepEqual(
      body.members.map((row: { id: string; userId: string }) => [row.id, row.userId]),
      [[ownerMember.id, ownerMember.userId]]
    )
  }

  await fillTo(org.id, 99)
  assert.equal(await joinedByLink('ninety-nine@example.com'), 200)
  assert.equal((await db.select().from(member)).length, 100)

  assert.equal(await joinedByLink('one-hundred@example.com'), 200)

  const { invitation } = await invite('direct@example.com')
  const { cookie } = await signInWithGoogle(app, 'direct@example.com')
  const direct = await post(
    '/api/auth/organization/accept-invitation',
    { invitationId: invitation.id },
    cookie
  )
  assert.equal(direct.status, 200)
  const [invitee] = await db.select().from(user).where(eq(user.email, 'direct@example.com'))
  assert.equal((await db.select().from(member).where(eq(member.userId, invitee.id))).length, 1)
  assert.equal((await db.select().from(member)).length, 102)

  const all = await app.request(
    `/api/auth/organization/list-members?organizationId=${org.id}&limit=200`,
    { headers: { cookie: owner } }
  )
  assert.equal(all.status, 200)
  assert.equal((await all.json()).members.length, 102)
})
