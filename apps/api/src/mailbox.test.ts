import assert from 'node:assert/strict'
import { test } from 'node:test'
import { config } from '../../../messaging.config.ts'
import { OWNER_EMAIL, signInWithGoogle, startApp } from '../test/app.ts'
import { bootstrapOwner } from './db/seed.ts'

test('a new installation receives email and replies once with a scoped agent token', async (t) => {
  const { app, pool, databaseUrl: url } = await startApp()
  t.after(() => pool.end())
  await bootstrapOwner(url, OWNER_EMAIL)
  await bootstrapOwner(url, 'other@example.org')
  assert.equal((await pool.query('select count(*) from agtmx.member')).rows[0].count, '1')
  const { createMailbox } = await import('./mailbox-cli.ts')
  const { cookie } = await signInWithGoogle(app, OWNER_EMAIL)
  const session = await (await app.request('/api/auth/get-session', { headers: { cookie } })).json()
  assert.equal(session?.user.email, OWNER_EMAIL)
  const address = `demo@${config.mailDomain}`
  const { mailboxId, token } = await createMailbox(address)
  const another = await createMailbox(`another@${config.mailDomain}`)
  await assert.rejects(createMailbox(address))
  const { S3Client } = await import('@aws-sdk/client-s3')
  const mime = [
    'From: sender@example.org',
    `To: ${address}`,
    'Subject: First email',
    'Message-ID: <hello@example.org>',
    '',
    'Hello',
  ].join('\r\n')
  t.mock.method(S3Client.prototype, 'send', async () => ({
    Body: { transformToByteArray: async () => Buffer.from(mime) },
  }))
  const { receive } = await import('./ses-events.ts')
  const receipt = {
    mail: {
      messageId: 'receipt-1',
      timestamp: new Date().toISOString(),
      source: 'sender@example.org',
    },
    receipt: {
      recipients: [address],
      virusVerdict: { status: 'PASS' },
      spamVerdict: { status: 'PASS' },
    },
  }
  const [original] = await receive(receipt)
  assert.ok(original.created)
  assert.equal((await receive(receipt))[0].created, false)
  const base = `/v1/mailboxes/${mailboxId}/messages`
  const headers = {
    authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': 'reply-1',
  }
  assert.equal((await app.request(base)).status, 401)
  assert.equal(
    (await app.request(base, { headers: { authorization: `Bearer ${another.token}` } })).status,
    404
  )
  const path = `${base}/${original.message.id}/replies`
  const reply = await app.request(path, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Hi!' }),
  })
  assert.equal(reply.status, 201)
  const message = await reply.json()
  assert.equal(message.threadId, original.message.threadId)
  assert.equal(message.sendAttempt.transport, 'synthetic')
  assert.equal(
    (await app.request(path, { method: 'POST', headers, body: JSON.stringify({ text: 'Hi!' }) }))
      .status,
    200
  )
  const first = await (await app.request(`${base}?limit=1`, { headers })).json()
  const next = await (
    await app.request(`${base}?limit=1&cursor=${first.nextCursor}`, { headers })
  ).json()
  assert.equal(first.messages.length, 1)
  assert.equal(next.messages.length, 1)
  assert.equal(next.nextCursor, null)
  assert.notEqual(first.messages[0].id, next.messages[0].id)
  const forward = await app.request(`${base}/${original.message.id}/forwards`, {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': 'forward-1' },
    body: JSON.stringify({ to: 'forwarded@example.org' }),
  })
  assert.equal(forward.status, 201)
  assert.equal((await forward.json()).sendAttempt.transport, 'synthetic')
  await t.test('concurrent admin demotion prevents admin writes', async () => {
    const {
      rows: [{ id: organizationId }],
    } = await pool.query('select id from agtmx.organization limit 1')
    const endpoints = [
      { path: `/v1/admin/agents/${another.agentId}/tokens`, body: {} },
      {
        path: `/v1/admin/mailboxes/${mailboxId}/grants`,
        body: { agentId: another.agentId, permission: 'read' },
      },
      {
        path: '/v1/admin/invitations',
        body: { organizationId, email: 'invitee@example.org', role: 'member' },
      },
      {
        path: '/v1/admin/agents',
        body: { organizationId, name: 'Demoted agent' },
      },
    ]
    const lock = await pool.connect()
    const {
      rows: [{ pid }],
    } = await lock.query('select pg_backend_pid() as pid')
    try {
      for (const endpoint of endpoints) {
        await lock.query("update agtmx.member set role='admin' where user_id=$1", [session.user.id])
        await lock.query('begin')
        await lock.query("update agtmx.member set role='member' where user_id=$1", [
          session.user.id,
        ])
        const request = app.request(endpoint.path, {
          method: 'POST',
          headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' },
          body: JSON.stringify(endpoint.body),
        })
        const deadline = Date.now() + 5000
        let waiting = false
        while (!waiting && Date.now() < deadline) {
          const result = await pool.query(
            'select exists (select 1 from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))) as waiting',
            [pid]
          )
          waiting = result.rows[0].waiting
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10))
        }
        await lock.query('commit')
        const response = await request
        assert.ok(
          waiting,
          `expected membership lock for ${endpoint.path}, got HTTP ${response.status}`
        )
        assert.equal(response.status, 403)
      }
    } finally {
      await lock.query('rollback')
      lock.release()
    }
  })
})
