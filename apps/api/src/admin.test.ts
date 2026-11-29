import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { eq } from 'drizzle-orm'
import pg from 'pg'
import { signInWithGoogle, startApp } from '../test/app.ts'
import { auditEvents, mailboxes, mailboxGrants, member, organization, user } from './db/schema.ts'
import { bootstrapOwner } from './db/seed.ts'

const { app, db, pool, databaseUrl } = await startApp()
const { requireMailboxAccess } = await import('./access.ts')
after(() => pool.end())

const sessions: Record<string, string> = {}
const ids: Record<string, string> = {}

before(async () => {
  await bootstrapOwner(databaseUrl, 'owner@example.org')
  const [org] = await db.select().from(organization)
  const [other] = await db.insert(organization).values({ name: 'Other', slug: 'other' }).returning()
  const people = await db
    .insert(user)
    .values([
      { name: 'Member', email: 'member@example.org', emailVerified: true },
      { name: 'Other owner', email: 'owner@other.example', emailVerified: true },
      { name: 'Admin', email: 'admin@example.org', emailVerified: true },
    ])
    .returning()
  await db.insert(member).values([
    { organizationId: org.id, userId: people[0].id, role: 'member' },
    { organizationId: other.id, userId: people[1].id, role: 'owner' },
    { organizationId: org.id, userId: people[2].id, role: 'admin' },
  ])
  Object.assign(ids, {
    org: org.id,
    other: other.id,
    member: people[0].id,
    admin: people[2].id,
  })
  for (const email of [
    'owner@example.org',
    'member@example.org',
    'owner@other.example',
    'admin@example.org',
  ]) {
    sessions[email] = (await signInWithGoogle(app, email)).cookie
  }
  const [owner] = await db.select().from(user).where(eq(user.email, 'owner@example.org'))
  ids.owner = owner.id
})

async function call(method: string, path: string, auth: string, body?: unknown) {
  const headers: Record<string, string> = auth.startsWith('agtmx_')
    ? { authorization: `Bearer ${auth}` }
    : { cookie: auth }
  if (method !== 'GET') headers.origin = 'http://localhost'
  if (body) headers['content-type'] = 'application/json'
  const response = await app.request(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

const owner = () => sessions['owner@example.org']

test('an owner sets up a mailbox with one email endpoint on the mail domain', async () => {
  const mailbox = await call('POST', '/v1/admin/mailboxes', owner(), {
    organizationId: ids.org,
    name: 'Front desk',
  })
  assert.equal(mailbox.status, 201)
  ids.mailbox = mailbox.body.id
  assert.deepEqual(
    mailbox.body.grants.map((grant: { userId: string; permission: string }) => [
      grant.userId,
      grant.permission,
    ]),
    [
      [ids.owner, 'read'],
      [ids.owner, 'send'],
    ]
  )
  ids.ownerRead = mailbox.body.grants[0].id
  ids.ownerSend = mailbox.body.grants[1].id
  assert.equal((await call('GET', `/v1/mailboxes/${ids.mailbox}`, owner())).status, 200)

  const email = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/endpoints`, owner(), {
    channel: 'email',
    address: ' Desk@Agents.Example.Com ',
  })
  assert.equal(email.status, 201)
  assert.equal(email.body.address, 'desk@agents.example.com')
  ids.emailEndpoint = email.body.id

  const secondEmail = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/endpoints`, owner(), {
    channel: 'email',
    address: 'other@agents.example.com',
  })
  assert.equal(secondEmail.status, 409)
  const tagged = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/endpoints`, owner(), {
    channel: 'email',
    address: 'desk+vip@agents.example.com',
  })
  assert.equal(tagged.status, 400)
  const long = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/endpoints`, owner(), {
    channel: 'email',
    address: `${'x'.repeat(250)}@agents.example.com`,
  })
  assert.equal(long.status, 400)
  const otherDomain = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/endpoints`, owner(), {
    channel: 'email',
    address: 'desk@other.example',
  })
  assert.equal(otherDomain.status, 400)
  const sms = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/endpoints`, owner(), {
    channel: 'sms',
    address: '+15035550100',
  })
  assert.equal(sms.status, 400)

  const list = await call('GET', `/v1/admin/mailboxes?organizationId=${ids.org}`, owner())
  const configured = (body: { endpoints: { address: string; transport: string | null }[] }[]) =>
    body[0].endpoints.map((endpoint) => [endpoint.address, endpoint.transport]).sort()
  assert.deepEqual(configured(list.body), [['desk@agents.example.com', 'synthetic']])
  process.env.STAGE = 'prod'
  try {
    const prod = await call('GET', `/v1/admin/mailboxes?organizationId=${ids.org}`, owner())
    assert.deepEqual(configured(prod.body), [['desk@agents.example.com', null]])
  } finally {
    delete process.env.STAGE
  }
})

test('an address belongs to one endpoint across all organizations', async () => {
  const otherOwner = sessions['owner@other.example']
  const mailbox = await call('POST', '/v1/admin/mailboxes', otherOwner, {
    organizationId: ids.other,
    name: 'Other desk',
  })
  const taken = await call('POST', `/v1/admin/mailboxes/${mailbox.body.id}/endpoints`, otherOwner, {
    channel: 'email',
    address: 'DESK@agents.example.com',
  })
  assert.equal(taken.status, 409)
})

test('an owner removes an endpoint, and the address can be assigned again', async () => {
  const path = `/v1/admin/mailboxes/${ids.mailbox}/endpoints/${ids.emailEndpoint}`
  assert.equal((await call('DELETE', path, owner())).status, 204)
  assert.equal((await call('DELETE', path, owner())).status, 404)
  const again = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/endpoints`, owner(), {
    channel: 'email',
    address: 'desk@agents.example.com',
  })
  assert.equal(again.status, 201)
})

test('an owner creates an agent and a token that the API shows one time', async () => {
  const path = '/v1/admin/agents'
  const body = {
    organizationId: ids.org.toUpperCase(),
    name: 'Reservations agent',
    id: crypto.randomUUID(),
  }
  const agent = await call('POST', path, owner(), body)
  assert.equal(agent.status, 201)
  assert.equal(agent.body.id, body.id)
  const replay = await call('POST', path, owner(), body)
  assert.equal(replay.status, 200)
  assert.deepEqual(replay.body, agent.body)
  assert.equal((await call('POST', path, owner(), { ...body, name: 'Changed' })).status, 409)
  ids.agent = agent.body.id

  const token = await call('POST', `/v1/admin/agents/${ids.agent}/tokens`, owner())
  assert.equal(token.status, 201)
  assert.match(token.body.token, /^agtmx_[A-Za-z0-9_-]{43}$/)
  assert.equal(token.body.prefix, token.body.token.slice(0, 12))
  sessions.token = token.body.token
  ids.token = token.body.id

  const list = await call('GET', `/v1/admin/agents?organizationId=${ids.org}`, owner())
  assert.deepEqual(Object.keys(list.body[0].tokens[0]).sort(), [
    'agentId',
    'createdAt',
    'id',
    'prefix',
  ])
  assert.doesNotMatch(JSON.stringify(list.body), new RegExp(token.body.token))
})

test('admin writes from another origin or without an origin are rejected', async () => {
  for (const origin of ['https://other.example', undefined]) {
    const response = await app.request(`/v1/admin/agents/${ids.agent}/tokens`, {
      method: 'POST',
      headers: { cookie: owner(), ...(origin ? { origin } : {}) },
    })
    assert.equal(response.status, 403)
  }
})

test('a HEAD request needs no origin', async () => {
  const response = await app.request(`/v1/admin/agents?organizationId=${ids.org}`, {
    method: 'HEAD',
    headers: { cookie: owner() },
  })
  assert.equal(response.status, 200)
})

test('admin routes reject bearer tokens', async () => {
  const response = await call('GET', `/v1/admin/agents?organizationId=${ids.org}`, sessions.token)
  assert.equal(response.status, 401)
})

test('read and send are granted and revoked separately, and revocation applies on the next request', async () => {
  const mailboxPath = `/v1/mailboxes/${ids.mailbox}`
  assert.equal((await call('GET', mailboxPath, sessions.token)).status, 404)

  const send = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/grants`, owner(), {
    agentId: ids.agent,
    permission: 'send',
  })
  assert.equal(send.status, 201)
  assert.equal((await call('GET', mailboxPath, sessions.token)).status, 404)
  const agent = { kind: 'agent', agentId: ids.agent } as const
  assert.equal((await requireMailboxAccess(agent, ids.mailbox, 'send')).id, ids.mailbox)

  const read = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/grants`, owner(), {
    agentId: ids.agent,
    permission: 'read',
  })
  assert.equal(read.status, 201)
  const duplicate = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/grants`, owner(), {
    agentId: ids.agent,
    permission: 'read',
  })
  assert.equal(duplicate.status, 409)
  const visible = await call('GET', mailboxPath, sessions.token)
  assert.equal(visible.status, 200)
  assert.equal(visible.body.name, 'Front desk')

  const grants = await call('GET', `/v1/admin/mailboxes/${ids.mailbox}/grants`, owner())
  assert.deepEqual(
    grants.body
      .filter((grant: { agentId: string | null }) => grant.agentId === ids.agent)
      .map((grant: { permission: string }) => grant.permission)
      .sort(),
    ['read', 'send']
  )

  const revoke = `/v1/admin/mailboxes/${ids.mailbox}/grants/${read.body.id}`
  assert.equal((await call('DELETE', revoke, owner())).status, 204)
  assert.equal((await call('GET', mailboxPath, sessions.token)).status, 404)
  assert.equal((await requireMailboxAccess(agent, ids.mailbox, 'send')).id, ids.mailbox)

  const again = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/grants`, owner(), {
    agentId: ids.agent,
    permission: 'read',
  })
  assert.equal(again.status, 201)
  assert.equal((await call('GET', mailboxPath, sessions.token)).status, 200)
})

test('a revoked token fails on the next request', async () => {
  const path = `/v1/admin/agents/${ids.agent}/tokens/${ids.token}`
  assert.equal((await call('DELETE', path, owner())).status, 204)
  assert.equal((await call('GET', `/v1/mailboxes/${ids.mailbox}`, sessions.token)).status, 401)
  assert.equal((await call('DELETE', path, owner())).status, 404)
})

test('a role alone gives no mail access, and an admin without a grant learns why', async () => {
  const mailboxPath = `/v1/mailboxes/${ids.mailbox}`
  const grantsPath = `/v1/admin/mailboxes/${ids.mailbox}/grants`
  const ownerUser = { kind: 'user', userId: ids.owner } as const
  assert.equal((await call('GET', mailboxPath, owner())).status, 200)
  assert.equal((await call('GET', mailboxPath, '')).status, 401)

  assert.equal((await call('DELETE', `${grantsPath}/${ids.ownerRead}`, owner())).status, 204)
  const noRead = await call('GET', mailboxPath, owner())
  assert.deepEqual(noRead, { status: 403, body: { error: 'No read grant for this mailbox' } })
  assert.equal((await requireMailboxAccess(ownerUser, ids.mailbox, 'send')).id, ids.mailbox)
  assert.equal((await call('DELETE', `${grantsPath}/${ids.ownerSend}`, owner())).status, 204)
  await assert.rejects(requireMailboxAccess(ownerUser, ids.mailbox, 'send'), {
    status: 403,
    message: 'No send grant for this mailbox',
  })

  const memberSession = sessions['member@example.org']
  assert.equal((await call('GET', mailboxPath, memberSession)).status, 404)
  const grant = await call('POST', grantsPath, owner(), { userId: ids.member, permission: 'read' })
  assert.equal(grant.status, 201)
  assert.equal((await call('GET', mailboxPath, memberSession)).status, 200)
  assert.equal((await call('GET', mailboxPath, owner())).status, 403)
})

test('a member without the admin role cannot use admin routes', async () => {
  const memberSession = sessions['member@example.org']
  const responses = await Promise.all([
    call('POST', '/v1/admin/mailboxes', memberSession, { organizationId: ids.org, name: 'X' }),
    call('GET', `/v1/admin/agents?organizationId=${ids.org}`, memberSession),
    call('POST', `/v1/admin/agents/${ids.agent}/tokens`, memberSession),
    call('POST', `/v1/admin/mailboxes/${ids.mailbox}/grants`, memberSession, {
      userId: ids.member,
      permission: 'send',
    }),
    call('POST', '/v1/admin/invitations', memberSession, {
      organizationId: ids.org,
      email: 'friend@example.com',
      role: 'member',
    }),
  ])
  assert.deepEqual(
    responses.map((response) => response.status),
    [403, 403, 403, 403, 403]
  )
})

test('an admin of another organization cannot see or change this organization', async () => {
  const otherOwner = sessions['owner@other.example']
  const responses = await Promise.all([
    call('POST', '/v1/admin/mailboxes', otherOwner, { organizationId: ids.org, name: 'X' }),
    call('GET', `/v1/admin/mailboxes?organizationId=${ids.org}`, otherOwner),
    call('GET', `/v1/admin/mailboxes/${ids.mailbox}/grants`, otherOwner),
    call('POST', `/v1/admin/agents/${ids.agent}/tokens`, otherOwner),
    call('GET', `/v1/mailboxes/${ids.mailbox}`, otherOwner),
  ])
  assert.deepEqual(
    responses.map((response) => response.status),
    [404, 404, 404, 404, 404]
  )

  const otherAgent = await call('POST', '/v1/admin/agents', otherOwner, {
    organizationId: ids.other,
    name: 'Other agent',
  })
  const crossGrant = await call('POST', `/v1/admin/mailboxes/${ids.mailbox}/grants`, owner(), {
    agentId: otherAgent.body.id,
    permission: 'read',
  })
  assert.equal(crossGrant.status, 404)
})

test('each admin write adds an audit event without the token', async () => {
  const events = await db.select().from(auditEvents).where(eq(auditEvents.organizationId, ids.org))

  assert.deepEqual(
    events.map((event) => event.action).sort(),
    [
      'mailbox.create',
      'grant.create',
      'grant.create',
      'endpoint.create',
      'endpoint.create',
      'endpoint.delete',
      'agent.create',
      'agent_token.create',
      'grant.create',
      'grant.create',
      'grant.revoke',
      'grant.create',
      'agent_token.revoke',
      'grant.revoke',
      'grant.revoke',
      'grant.create',
    ].sort()
  )
  for (const event of events) {
    assert.equal(event.actorUserId, ids.owner)
    assert.ok(event.mailboxId ?? event.agentId)
  }
  const only = (action: string, match = (_detail: Record<string, unknown>) => true) => {
    const found = events.filter((event) => event.action === action && match(event.detail))
    assert.equal(found.length, 1, action)
    return found[0]
  }
  assert.equal(only('mailbox.create').mailboxId, ids.mailbox)
  for (const [grantId, permission] of [
    [ids.ownerRead, 'read'],
    [ids.ownerSend, 'send'],
  ]) {
    const event = only('grant.create', (detail) => detail.grantId === grantId)
    assert.deepEqual(
      [event.mailboxId, event.detail],
      [ids.mailbox, { grantId, permission, userId: ids.owner }]
    )
  }
  assert.equal(only('agent.create').agentId, ids.agent)
  assert.deepEqual(only('endpoint.delete').detail, {
    endpointId: ids.emailEndpoint,
    channel: 'email',
    address: 'desk@agents.example.com',
  })
  assert.doesNotMatch(JSON.stringify(events), new RegExp(sessions.token))
})

test('an admin creates and reads a mailbox, and gets 403 on a mailbox without a grant', async () => {
  const adminSession = sessions['admin@example.org']
  const created = await call('POST', '/v1/admin/mailboxes', adminSession, {
    organizationId: ids.org,
    name: 'Concierge',
  })
  assert.equal(created.status, 201)
  assert.deepEqual(
    created.body.grants.map((grant: { userId: string; permission: string }) => [
      grant.userId,
      grant.permission,
    ]),
    [
      [ids.admin, 'read'],
      [ids.admin, 'send'],
    ]
  )
  assert.equal((await call('GET', `/v1/mailboxes/${created.body.id}`, adminSession)).status, 200)
  assert.deepEqual(await call('GET', `/v1/mailboxes/${ids.mailbox}`, adminSession), {
    status: 403,
    body: { error: 'No read grant for this mailbox' },
  })
})

async function waitForLockWait(blocker: pg.Client) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { rows } = await blocker.query(
      'select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))'
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('The request never waited for the membership lock')
}

test('mailbox creation uses the role that holds when the membership lock is granted', {
  timeout: 10_000,
}, async () => {
  const blocker = new pg.Client({ connectionString: databaseUrl })
  await blocker.connect()
  let creating: ReturnType<typeof call>
  try {
    await blocker.query('begin')
    await blocker.query(`update agtmx.member set role = 'member' where user_id = $1`, [ids.admin])
    creating = call('POST', '/v1/admin/mailboxes', sessions['admin@example.org'], {
      organizationId: ids.org,
      name: 'Demoted',
    })
    await waitForLockWait(blocker)
    await blocker.query('commit')
  } finally {
    await blocker.end()
  }
  assert.equal((await creating).status, 403)
  assert.deepEqual(await db.select().from(mailboxes).where(eq(mailboxes.name, 'Demoted')), [])
  await db.update(member).set({ role: 'admin' }).where(eq(member.userId, ids.admin))
})

test('mailbox creation rolls back when a creator grant fails', async () => {
  await pool.query(`create function fail_send_grant() returns trigger language plpgsql as $$
    begin
      if new.action = 'grant.create' and new.detail->>'permission' = 'send' then
        raise exception 'forced failure';
      end if;
      return new;
    end $$`)
  await pool.query(
    'create trigger fail_send_grant before insert on agtmx.audit_events for each row execute function fail_send_grant()'
  )
  try {
    const response = await call('POST', '/v1/admin/mailboxes', owner(), {
      organizationId: ids.org,
      name: 'Rolled back',
    })
    assert.equal(response.status, 500)
  } finally {
    await pool.query('drop trigger fail_send_grant on agtmx.audit_events')
    await pool.query('drop function fail_send_grant')
  }
  assert.deepEqual(await db.select().from(mailboxes).where(eq(mailboxes.name, 'Rolled back')), [])
  const creations = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, 'mailbox.create'))
  assert.ok(creations.every((event) => (event.detail as { name: string }).name !== 'Rolled back'))
})

test('an owner removes a member, which revokes the member grants and keeps owners', async () => {
  const [membership] = await db.select().from(member).where(eq(member.userId, ids.member))
  const [ownerMembership] = await db.select().from(member).where(eq(member.userId, ids.owner))

  assert.equal(
    (await call('DELETE', `/v1/admin/members/${ownerMembership.id}`, owner())).status,
    403
  )
  const [grant, removal] = await Promise.all([
    call('POST', `/v1/admin/mailboxes/${ids.mailbox}/grants`, owner(), {
      userId: ids.member,
      permission: 'send',
    }),
    call('DELETE', `/v1/admin/members/${membership.id}`, owner()),
  ])
  assert.equal(removal.status, 204)
  assert.ok([201, 404].includes(grant.status))

  const grants = await db.select().from(mailboxGrants).where(eq(mailboxGrants.userId, ids.member))
  assert.ok(grants.every((grant) => grant.revokedAt && grant.revokedBy === ids.owner))
  const [event] = await db.select().from(auditEvents).where(eq(auditEvents.action, 'member.remove'))
  assert.equal(event.actorUserId, ids.owner)
  assert.deepEqual(event.detail, {
    memberId: membership.id,
    userId: ids.member,
    role: 'member',
    revokedGrantIds: grants.map((grant) => grant.id),
  })
})

test('a mailbox create with a client id replays instead of duplicating', async () => {
  const id = '01a21700-0000-7000-8000-000000000001'
  const request = { id, organizationId: ids.org.toUpperCase(), name: 'Replayed desk' }
  const first = await call('POST', '/v1/admin/mailboxes', owner(), request)
  assert.equal(first.status, 201)
  assert.equal(first.body.id, id)
  const replay = await call('POST', '/v1/admin/mailboxes', owner(), request)
  assert.equal(replay.status, 200)
  assert.equal(replay.body.id, id)
  assert.deepEqual(
    replay.body.grants.map((grant: { id: string }) => grant.id),
    first.body.grants.map((grant: { id: string }) => grant.id)
  )
  const audits = await pool.query(
    "select count(*)::int as n from agtmx.audit_events where action = 'mailbox.create' and mailbox_id = $1",
    [id]
  )
  assert.equal(audits.rows[0].n, 1)
  const renamed = await call('POST', '/v1/admin/mailboxes', owner(), { ...request, name: 'Other' })
  assert.equal(renamed.status, 409)
  const invalid = await call('POST', '/v1/admin/mailboxes', owner(), { ...request, id: 'nope' })
  assert.equal(invalid.status, 400)
})

test('admin lists attach endpoints and active tokens only to their owner', async () => {
  const list = async (resource: string) => {
    const response = await call('GET', `/v1/admin/${resource}?organizationId=${ids.org}`, owner())
    assert.equal(response.status, 200)
    return response.body
  }
  const create = async (path: string, body?: object) => {
    const response = await call('POST', `/v1/admin/${path}`, owner(), body)
    assert.equal(response.status, 201)
    const id: unknown = response.body.id
    assert(typeof id === 'string')
    return id
  }

  const expected = []
  for (const name of ['first', 'second', 'empty']) {
    const mailboxId = await create('mailboxes', { name, organizationId: ids.org })
    const agentId = await create('agents', { name, organizationId: ids.org })
    const endpoints = []
    const tokens = []
    const tokenId = await create(`agents/${agentId}/tokens`)
    if (name === 'empty') {
      const revoked = await call('DELETE', `/v1/admin/agents/${agentId}/tokens/${tokenId}`, owner())
      assert.equal(revoked.status, 204)
    } else {
      endpoints.push(
        await create(`mailboxes/${mailboxId}/endpoints`, {
          channel: 'email',
          address: `${name}@agents.example.com`,
        })
      )
      tokens.push(tokenId)
    }
    expected.push({ mailboxId, agentId, endpoints, tokens })
  }
  const configured: { id: string; endpoints: { id: string }[] }[] = await list('mailboxes')
  const agents: { id: string; tokens: { id: string }[] }[] = await list('agents')
  for (const { mailboxId, agentId, endpoints, tokens } of expected) {
    assert.deepEqual(
      configured.find((row) => row.id === mailboxId)?.endpoints.map((row) => row.id),
      endpoints
    )
    assert.deepEqual(
      agents.find((row) => row.id === agentId)?.tokens.map((row) => row.id),
      tokens
    )
  }
})

test('token issuance and grant creation for one agent can run at the same time', async () => {
  for (let round = 0; round < 10; round++) {
    const body = { organizationId: ids.org, name: `Concurrent ${round}` }
    const agent = await call('POST', '/v1/admin/agents', owner(), body)
    const mailbox = await call('POST', '/v1/admin/mailboxes', owner(), body)
    const grant = (permission: string) =>
      call('POST', `/v1/admin/mailboxes/${mailbox.body.id}/grants`, owner(), {
        agentId: agent.body.id,
        permission,
      })
    const token = () => call('POST', `/v1/admin/agents/${agent.body.id}/tokens`, owner())
    const responses = await Promise.all([token(), grant('read'), token(), grant('send')])
    assert.deepEqual(
      responses.map((response) => response.status),
      [201, 201, 201, 201]
    )
  }
})
