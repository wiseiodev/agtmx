import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, mock, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { count, eq, inArray, sql } from 'drizzle-orm'
import { signInWithGoogle, startApp } from '../test/app.ts'
import {
  attachments,
  endpoints,
  messages,
  organization,
  outboundRequests,
  sendAttempts,
  threads,
} from './db/schema.ts'
import { bootstrapOwner } from './db/seed.ts'

const { app, db, pool, databaseUrl } = await startApp()
const { attachmentStore } = await import('./storage.ts')
const { syntheticTransport } = await import('./transport.ts')
const { recordInbound } = await import('./inbound.ts')
after(() => pool.end())

const stored = new Map<string, Uint8Array>()
mock.method(attachmentStore, 'put', async (key: string, body: Uint8Array) => {
  stored.set(key, body)
})

let owner = ''
const tokens: Record<string, string> = {}
const ids: Record<string, string> = {}

async function call(
  method: string,
  path: string,
  auth: string,
  body?: unknown,
  headers: Record<string, string> = {}
) {
  const all: Record<string, string> = auth.startsWith('agtmx_')
    ? { authorization: `Bearer ${auth}`, ...headers }
    : { cookie: auth, origin: 'http://localhost', ...headers }
  if (body !== undefined) all['content-type'] = 'application/json'
  const response = await app.request(path, {
    method,
    headers: all,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

const send = (auth: string, mailbox: string, key: string, body: unknown, path = '') =>
  call('POST', `/v1/mailboxes/${mailbox}/messages${path}`, auth, body, { 'idempotency-key': key })

const email = (overrides: Record<string, unknown> = {}) => ({
  channel: 'email',
  to: ['Guest@Example.com'],
  subject: 'Your stay',
  text: 'See you soon.',
  ...overrides,
})

async function createMailbox(name: string, endpoints: { channel: string; address: string }[]) {
  const mailbox = await call('POST', '/v1/admin/mailboxes', owner, {
    organizationId: ids.org,
    name,
  })
  for (const endpoint of endpoints) {
    await call('POST', `/v1/admin/mailboxes/${mailbox.body.id}/endpoints`, owner, endpoint)
  }
  return mailbox.body.id as string
}

async function createAgent(name: string) {
  const agent = await call('POST', '/v1/admin/agents', owner, { organizationId: ids.org, name })
  const token = await call('POST', `/v1/admin/agents/${agent.body.id}/tokens`, owner)
  tokens[name] = token.body.token
  return agent.body.id as string
}

async function grant(mailbox: string, agentId: string, permission: 'read' | 'send') {
  const created = await call('POST', `/v1/admin/mailboxes/${mailbox}/grants`, owner, {
    agentId,
    permission,
  })
  assert.equal(created.status, 201)
  return created.body.id as string
}

before(async () => {
  await bootstrapOwner(databaseUrl, 'owner@example.org')
  ids.org = (await db.select().from(organization))[0].id
  owner = (await signInWithGoogle(app, 'owner@example.org')).cookie
  ids.desk = await createMailbox('Front desk', [
    { channel: 'email', address: 'desk@agents.example.com' },
  ])
  ids.other = await createMailbox('Other desk', [
    { channel: 'email', address: 'other@agents.example.com' },
  ])
  ids.emailOnly = await createMailbox('Email only', [
    { channel: 'email', address: 'email-only@agents.example.com' },
  ])
  ids.a = await createAgent('a')
  ids.b = await createAgent('b')
  for (const permission of ['read', 'send'] as const) {
    await grant(ids.desk, ids.a, permission)
    await grant(ids.emailOnly, ids.a, permission)
    await grant(ids.other, ids.b, permission)
  }
})

const rowCount = async (table: typeof outboundRequests | typeof messages | typeof sendAttempts) =>
  (await db.select({ n: count() }).from(table))[0].n

test('fixture: an agent sends a synthetic email with an attachment, lists it, and downloads it', async () => {
  const content = Buffer.from('fixture attachment bytes')
  const sent = await send(
    tokens.a,
    ids.desk,
    'email-1',
    email({
      attachments: [
        {
          filename: 'folio.pdf',
          contentType: 'application/pdf',
          content: content.toString('base64'),
        },
      ],
    })
  )
  assert.equal(sent.status, 201)
  assert.equal(sent.body.status, 'accepted')
  assert.equal(sent.body.fromAddress, 'desk@agents.example.com')
  assert.deepEqual(sent.body.to, ['guest@example.com'])
  assert.equal(sent.body.sendAttempt.transport, 'synthetic')
  assert.match(sent.body.sendAttempt.providerMessageId, /^synthetic-/)
  assert.match(sent.body.wireMessageId, /^<[0-9a-f-]+@agents\.example\.com>$/)
  const [file] = sent.body.attachments
  assert.equal(file.size, content.length)
  ids.emailMessage = sent.body.id
  ids.attachment = file.id
  assert.deepEqual(stored.get(`attachments/${ids.desk}/${file.sha256}`), content)

  const outbox = await call(
    'GET',
    `/v1/mailboxes/${ids.desk}/messages?direction=outbound`,
    tokens.a
  )
  assert.equal(outbox.status, 200)
  assert.deepEqual(
    outbox.body.messages.map((message: { id: string }) => message.id),
    [ids.emailMessage]
  )
  assert.equal(outbox.body.nextCursor, null)
  assert.deepEqual(Object.keys(outbox.body.messages[0]).sort(), [
    'channel',
    'createdAt',
    'direction',
    'fromAddress',
    'id',
    'mailboxId',
    'parentId',
    'receivedAt',
    'status',
    'subject',
    'threadId',
    'to',
  ])

  const download = await call(
    'GET',
    `/v1/mailboxes/${ids.desk}/messages/${ids.emailMessage}/attachments/${ids.attachment}`,
    tokens.a
  )
  assert.equal(download.status, 200)
  const url = new URL(download.body.url)
  assert.equal(url.pathname, `/attachments/${ids.desk}/${file.sha256}`)
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300')
  assert.match(url.searchParams.get('response-content-disposition') ?? '', /folio\.pdf/)
  const lifetime = new Date(download.body.expiresAt).getTime() - Date.now()
  assert.ok(lifetime > 0 && lifetime <= 300_000)
})

test('GET /v1/mailboxes lists only the mailboxes that the caller has a grant for', async () => {
  const forA = await call('GET', '/v1/mailboxes', tokens.a)
  assert.deepEqual(
    forA.body.map((mailbox: { id: string; permissions: string[] }) => [
      mailbox.id,
      mailbox.permissions,
    ]),
    [
      [ids.desk, ['read', 'send']],
      [ids.emailOnly, ['read', 'send']],
    ].toSorted(([a], [b]) => String(a).localeCompare(String(b)))
  )
  const forB = await call('GET', '/v1/mailboxes', tokens.b)
  assert.deepEqual(
    forB.body.map((mailbox: { id: string }) => mailbox.id),
    [ids.other]
  )
})

test('a staff session with a read grant reads messages, but cannot send', async () => {
  const outbox = await call('GET', `/v1/mailboxes/${ids.desk}/messages?direction=outbound`, owner)
  assert.equal(outbox.status, 200)
  const sent = await send(owner, ids.desk, 'staff-1', email())
  assert.equal(sent.status, 403)
})

test('another mailbox cannot list, get, reply to, or download this mailbox messages', async () => {
  const message = `/v1/mailboxes/${ids.desk}/messages/${ids.emailMessage}`
  const download = `${message}/attachments/${ids.attachment}`
  for (const [method, path] of [
    ['GET', `/v1/mailboxes/${ids.desk}/messages?direction=outbound`],
    ['GET', message],
    ['GET', download],
  ]) {
    assert.equal((await call(method, path, tokens.b)).status, 404, path)
  }
  assert.equal(
    (await send(tokens.b, ids.desk, 'b-1', { text: 'Hi' }, `/${ids.emailMessage}/replies`)).status,
    404
  )

  const otherMessage = await send(tokens.b, ids.other, 'b-2', email())
  assert.equal(otherMessage.status, 201)
  const crossed = `/v1/mailboxes/${ids.desk}/messages/${otherMessage.body.id}`
  assert.equal((await call('GET', crossed, tokens.a)).status, 404)
  assert.equal(
    (await send(tokens.a, ids.desk, 'a-cross', { text: 'Hi' }, `/${otherMessage.body.id}/replies`))
      .status,
    404
  )
  assert.equal(
    (await call('GET', `/v1/mailboxes/${ids.other}/messages/${ids.emailMessage}`, tokens.b)).status,
    404
  )
  assert.equal(
    (
      await call(
        'GET',
        `/v1/mailboxes/${ids.other}/messages/${ids.emailMessage}/attachments/${ids.attachment}`,
        tokens.b
      )
    ).status,
    404
  )
})

test('a reply needs the read grant, so a send-only agent learns nothing about the parent', async () => {
  const agent = await createAgent('send-only')
  await grant(ids.desk, agent, 'send')
  const reply = await send(
    tokens['send-only'],
    ids.desk,
    'send-only-1',
    { text: 'Hi' },
    `/${ids.emailMessage}/replies`
  )
  assert.equal(reply.status, 404)
  assert.doesNotMatch(JSON.stringify(reply.body), /guest|Your stay/)
  assert.equal((await send(tokens['send-only'], ids.desk, 'send-only-2', email())).status, 201)
})

test('a send body over 6,000,000 bytes returns 413 and writes no request row', async () => {
  const before = await rowCount(outboundRequests)
  const oversized = await send(
    tokens.a,
    ids.desk,
    'oversized-1',
    email({ text: 'x'.repeat(6_000_001) })
  )
  assert.equal(oversized.status, 413)
  assert.equal(oversized.body.error, 'request_too_large')
  assert.equal(await rowCount(outboundRequests), before)
})

test('a revoked grant fails on the next request', async () => {
  const agent = await createAgent('c')
  const read = await grant(ids.desk, agent, 'read')
  const path = `/v1/mailboxes/${ids.desk}/messages?direction=outbound`
  assert.equal((await call('GET', path, tokens.c)).status, 200)
  assert.equal(
    (await call('DELETE', `/v1/admin/mailboxes/${ids.desk}/grants/${read}`, owner)).status,
    204
  )
  assert.equal((await call('GET', path, tokens.c)).status, 404)
})

test('pagination skips and repeats no row when new messages arrive between pages', async () => {
  const [thread] = await db
    .insert(threads)
    .values({ mailboxId: ids.emailOnly, channel: 'email' })
    .returning()
  const insert = async (n: number) =>
    (
      await db
        .insert(messages)
        .values(
          Array.from({ length: n }, () => ({
            mailboxId: ids.emailOnly,
            threadId: thread.id,
            direction: 'inbound' as const,
            channel: 'email' as const,
            fromAddress: 'guest@example.com',
            to: ['email-only@agents.example.com'],
            text: 'fixture',
            status: 'delivered' as const,
          }))
        )
        .returning({ id: messages.id })
    ).map((row) => row.id)
  const original = await insert(7)
  const seen: string[] = []
  let cursor: string | null = ''
  while (cursor !== null) {
    const page = await call(
      'GET',
      `/v1/mailboxes/${ids.emailOnly}/messages?direction=inbound&limit=3${cursor ? `&cursor=${cursor}` : ''}`,
      tokens.a
    )
    assert.equal(page.status, 200)
    seen.push(...page.body.messages.map((message: { id: string }) => message.id))
    cursor = page.body.nextCursor
    await insert(2)
  }
  assert.deepEqual(seen, original.toSorted().toReversed())
  const bad = await call(
    'GET',
    `/v1/mailboxes/${ids.emailOnly}/messages?direction=inbound&cursor=bad`,
    tokens.a
  )
  assert.equal(bad.status, 400)
  const badDirection = await call(
    'GET',
    `/v1/mailboxes/${ids.emailOnly}/messages?direction=sideways`,
    tokens.a
  )
  assert.equal(badDirection.status, 400)
  const tooMany = await call(
    'GET',
    `/v1/mailboxes/${ids.emailOnly}/messages?direction=inbound&limit=101`,
    tokens.a
  )
  assert.equal(tooMany.status, 400)
})

test('receivedSince lists only messages received at or after it, in store order, with the cursor', async () => {
  const mailbox = await createMailbox('Receipt window', [
    { channel: 'email', address: 'window@agents.example.com' },
  ])
  await grant(mailbox, ids.a, 'read')
  const [thread] = await db
    .insert(threads)
    .values({ mailboxId: mailbox, channel: 'email' })
    .returning()
  const since = new Date('2026-11-28T12:00:00.000Z')
  const at = (ms: number) => new Date(since.getTime() + ms)
  const message = {
    mailboxId: mailbox,
    threadId: thread.id,
    channel: 'email' as const,
    fromAddress: 'guest@example.com',
    to: ['window@agents.example.com'],
    status: 'delivered' as const,
  }
  const rows = await db
    .insert(messages)
    .values([
      {
        ...message,
        direction: 'inbound',
        text: 'early transaction',
        receivedAt: at(60_000),
        createdAt: at(-3_600_000),
      },
      {
        ...message,
        direction: 'inbound',
        text: 'at the time',
        receivedAt: since,
        createdAt: at(1_000),
      },
      { ...message, direction: 'outbound', text: 'sent', createdAt: at(2_000) },
      {
        ...message,
        direction: 'inbound',
        text: 'just before',
        receivedAt: at(-1),
        createdAt: at(3_000),
      },
      {
        ...message,
        direction: 'inbound',
        text: 'stored late',
        receivedAt: at(1_000),
        createdAt: at(4_000),
      },
    ])
    .returning({ id: messages.id, text: messages.text })
  const id = Object.fromEntries(rows.map((row) => [row.text, row.id]))
  const list = async (query: string) => {
    const page = await call('GET', `/v1/mailboxes/${mailbox}/messages?${query}`, tokens.a)
    assert.equal(page.status, 200)
    return page.body as { messages: { id: string }[]; nextCursor: string | null }
  }
  const filter = `receivedSince=${since.toISOString()}&limit=2`
  const first = await list(filter)
  const second = await list(`${filter}&cursor=${first.nextCursor}`)
  assert.deepEqual(
    [...first.messages, ...second.messages].map((listed) => listed.id),
    [id['stored late'], id['at the time'], id['early transaction']]
  )
  assert.equal(second.nextCursor, null)
  for (const invalid of [
    'yesterday',
    '2026-11-28T12:00:00.000001Z',
    '0000-01-01T00:00:00.000Z',
    '9999-12-31T23:59:59.000-01:00',
  ]) {
    const response = await call(
      'GET',
      `/v1/mailboxes/${mailbox}/messages?receivedSince=${encodeURIComponent(invalid)}`,
      tokens.a
    )
    assert.equal(response.status, 400, invalid)
  }
})

test('fixture: 20 concurrent identical sends make one request row, one message, and one attempt', async () => {
  const before = await Promise.all([
    rowCount(outboundRequests),
    rowCount(messages),
    rowCount(sendAttempts),
  ])
  const results = await Promise.all(
    Array.from({ length: 20 }, () => send(tokens.a, ids.desk, 'concurrent-1', email()))
  )
  assert.deepEqual(results.map((result) => result.status).sort(), [...Array(19).fill(200), 201])
  assert.equal(new Set(results.map((result) => result.body.id)).size, 1)
  const after = await Promise.all([
    rowCount(outboundRequests),
    rowCount(messages),
    rowCount(sendAttempts),
  ])
  assert.deepEqual(
    after.map((n, index) => n - before[index]),
    [1, 1, 1]
  )
})

test('the same key with a changed body returns 409', async () => {
  assert.equal((await send(tokens.a, ids.desk, 'changed-1', email())).status, 201)
  const changed = await send(tokens.a, ids.desk, 'changed-1', email({ text: 'Changed.' }))
  assert.equal(changed.status, 409)
  assert.equal(changed.body.error, 'idempotency_key_reused')
})

test('a committed key replays without its endpoint or attachment storage', async () => {
  const mailbox = await createMailbox('Replay', [
    { channel: 'email', address: 'replay@agents.example.com' },
  ])
  await grant(mailbox, ids.a, 'send')
  const body = email({
    attachments: [{ filename: 'a.txt', contentType: 'text/plain', content: 'YQ==' }],
  })
  const first = await send(tokens.a, mailbox, 'replay-1', body)
  assert.equal(first.status, 201)
  await db.delete(endpoints).where(eq(endpoints.mailboxId, mailbox))
  const storage = mock.method(attachmentStore, 'put', async () => {
    throw new Error('S3 unavailable')
  })
  try {
    const replay = await send(tokens.a, mailbox, 'replay-1', body)
    assert.equal(replay.status, 200)
    assert.equal(replay.body.id, first.body.id)
    const changed = await send(tokens.a, mailbox, 'replay-1', email({ text: 'Changed.' }))
    assert.equal(changed.status, 409)
  } finally {
    storage.mock.restore()
  }
})

test('a failure after the message insert rolls back the request row and the message', async () => {
  const before = await rowCount(messages)
  await db.execute(sql`
    create function fail_outbound_request() returns trigger language plpgsql as $$
    begin raise exception 'injected failure'; end $$;
    create trigger fail_outbound_request before update on agtmx.outbound_requests
      for each row execute function fail_outbound_request();
  `)
  try {
    const failed = await send(tokens.a, ids.desk, 'rollback-1', email())
    assert.equal(failed.status, 500)
  } finally {
    await db.execute(sql`
      drop trigger fail_outbound_request on agtmx.outbound_requests;
      drop function fail_outbound_request();
    `)
  }
  const [request] = await db
    .select()
    .from(outboundRequests)
    .where(eq(outboundRequests.idempotencyKey, 'rollback-1'))
  assert.equal(request, undefined)
  assert.equal(await rowCount(messages), before)
  assert.equal((await send(tokens.a, ids.desk, 'rollback-1', email())).status, 201)
})

test('send input is validated, and no sender field is accepted', async () => {
  const big = Buffer.alloc(4 * 1024 * 1024).toString('base64')
  const invalid: [string, unknown][] = [
    ['from on email', email({ from: 'ceo@agents.example.com' })],
    ['no recipient', email({ to: [] })],
    ['two recipients', email({ to: ['a@example.com', 'b@example.com'] })],
    ['cc recipient', email({ cc: ['c@example.com'] })],
    ['bad address', email({ to: ['not-an-address'] })],
    ['subject line break', email({ subject: 'Hi\r\nBcc: x@example.com' })],
    ['long subject', email({ subject: 'x'.repeat(999) })],
    ['text too long', email({ text: 'x'.repeat(1_000_001) })],
    [
      'attachment too large',
      email({
        attachments: [{ filename: 'a.bin', contentType: 'application/octet-stream', content: big }],
      }),
    ],
    [
      'attachment not base64',
      email({ attachments: [{ filename: 'a.txt', contentType: 'text/plain', content: '***' }] }),
    ],
    ['sms channel', { channel: 'sms', to: '+15035550199', text: 'Your room is ready.' }],
  ]
  for (const [name, body] of invalid) {
    assert.equal((await send(tokens.a, ids.desk, `invalid-${name}`, body)).status, 400, name)
  }
  const noKey = await call('POST', `/v1/mailboxes/${ids.desk}/messages`, tokens.a, email())
  assert.equal(noKey.status, 400)
  const longKey = await send(tokens.a, ids.desk, 'k'.repeat(201), email())
  assert.equal(longKey.status, 400)
  const noEndpoint = await createMailbox('No endpoint', [])
  await grant(noEndpoint, ids.a, 'send')
  assert.equal((await send(tokens.a, noEndpoint, 'no-endpoint-1', email())).status, 422)
})

test('production replies use the stored Reply-To and preserve the original From address', async (t) => {
  const { receive } = await import('./ses-events.ts')
  const { S3Client } = await import('@aws-sdk/client-s3')
  const { SESv2Client } = await import('@aws-sdk/client-sesv2')
  const priorStage = process.env.STAGE
  const priorSet = process.env.SES_CONFIGURATION_SET
  t.after(() => {
    if (priorStage === undefined) delete process.env.STAGE
    else process.env.STAGE = priorStage
    if (priorSet === undefined) delete process.env.SES_CONFIGURATION_SET
    else process.env.SES_CONFIGURATION_SET = priorSet
  })
  process.env.STAGE = 'prod'
  process.env.SES_CONFIGURATION_SET = 'agtmx-test'
  const prodAddress = 'ask@agents.example.com'
  const prodMailboxId = await createMailbox('Ask', [{ channel: 'email', address: prodAddress }])
  await grant(prodMailboxId, ids.a, 'read')
  await grant(prodMailboxId, ids.a, 'send')
  let header = 'Reply-To: Sales <sales/parts@example.com>\r\n'
  t.mock.method(S3Client.prototype, 'send', async () => ({
    Body: {
      transformToByteArray: async () =>
        Buffer.from(`From: notifications@example.com\r\n${header}\r\nHello`),
    },
  }))
  const destinations: string[][] = []
  t.mock.method(
    SESv2Client.prototype,
    'send',
    async (command: import('@aws-sdk/client-sesv2').SendEmailCommand) => {
      destinations.push(command.input.Destination?.ToAddresses ?? [])
      return { MessageId: 'reply-to-fixture' }
    }
  )
  async function inbound(messageId: string) {
    const [result] = await receive({
      mail: { messageId, timestamp: new Date().toISOString() },
      receipt: { recipients: [prodAddress], virusVerdict: { status: 'PASS' } },
    })
    assert.ok(result)
    return result.message
  }
  const first = await inbound('reply-to-single')
  assert.equal(first.fromAddress, 'notifications@example.com')
  assert.deepEqual(first.replyTo, ['sales/parts@example.com'])
  const reply = (id: string) =>
    send(tokens.a, prodMailboxId, id, { text: 'Reply' }, `/${id}/replies`)
  assert.equal((await reply(first.id)).status, 201)
  header = 'Reply-To: guest@example.net, other@example.com\r\n'
  const multiple = await inbound('reply-to-multiple')
  assert.deepEqual(multiple.replyTo, ['guest@example.net', 'other@example.com'])
  assert.equal((await reply(multiple.id)).status, 422)
  for (const [index, value] of [
    '',
    '"sales/parts "@example.com',
    '"Billing=Ops/Parts "@example.xn--p1ai',
    '"guest "@example.com',
    'invalid@bad/domain.com',
    'sales/parts@example-.com',
    'sales/parts@example.com other@example.net',
    'sales/parts@example.com\r\nReply-To :',
  ].entries()) {
    header = `Reply-To: ${value}\r\n`
    const invalid = await inbound(`reply-to-invalid-${index}`)
    assert.deepEqual(invalid.replyTo, [])
    assert.equal((await reply(invalid.id)).status, 422)
  }
  header = 'Reply-To: "sales/parts"@example.com\r\n'
  const quoted = await inbound('reply-to-quoted')
  assert.deepEqual(quoted.replyTo, ['sales/parts@example.com'])
  assert.equal((await reply(quoted.id)).status, 201)
  header = 'Reply-To : Billing=Ops/Parts@example.xn--p1ai\r\n'
  const billing = await inbound('reply-to-billing')
  assert.deepEqual(billing.replyTo, ['Billing=Ops/Parts@example.xn--p1ai'])
  assert.equal((await reply(billing.id)).status, 201)
  const { default: parser } = await import('email-addresses')
  const parse = t.mock.method(parser, 'parseReplyTo', () => {
    throw new RangeError('Parser failed')
  })
  const unreadable = await inbound('reply-to-parser-error')
  assert.deepEqual(unreadable.replyTo, [])
  assert.equal((await reply(unreadable.id)).status, 422)
  parse.mock.restore()
  header = ''
  const absent = await inbound('reply-to-absent')
  assert.equal(absent.replyTo, null)
  assert.equal((await reply(absent.id)).status, 201)
  assert.deepEqual(destinations, [
    ['sales/parts@example.com'],
    ['sales/parts@example.com'],
    ['Billing=Ops/Parts@example.xn--p1ai'],
    ['notifications@example.com'],
  ])
})

test('message detail reports null authentication results for an older SES receipt', async () => {
  const older = await recordInbound({
    channel: 'email',
    recipient: 'desk@agents.example.com',
    providerReceiptId: 'older-receipt-1',
    from: 'guest@example.com',
    text: 'fixture',
    emailReceipt: { spam: 'PASS', dmarc: 'PASS', automationHeaders: {} },
    receivedAt: new Date(),
  })
  assert.ok(older)
  const detail = await call(
    'GET',
    `/v1/mailboxes/${ids.desk}/messages/${older.message.id}`,
    tokens.a
  )
  assert.equal(detail.status, 200)
  assert.deepEqual(detail.body.emailReceipt, {
    fromName: null,
    spam: 'PASS',
    spf: null,
    spfDomain: null,
    dkim: null,
    dkimDomains: null,
    dmarc: 'PASS',
    dmarcDomain: null,
    automationHeaders: {},
  })
})

test('production domain mailboxes receive by envelope address, send as themselves, and bounce unknown recipients', async (t) => {
  const { S3Client } = await import('@aws-sdk/client-s3')
  const { SESv2Client } = await import('@aws-sdk/client-sesv2')
  const { handler } = await import('./ses-lambda.ts')
  const { SESClient } = await import('@aws-sdk/client-ses')
  const prior = {
    STAGE: process.env.STAGE,
    SES_CONFIGURATION_SET: process.env.SES_CONFIGURATION_SET,
  }
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.STAGE = 'prod'
  process.env.SES_CONFIGURATION_SET = 'agtmx-test'
  const qa = await createMailbox('QA', [{ channel: 'email', address: 'ses@agents.example.com' }])
  const agent = await createMailbox('Agent', [
    { channel: 'email', address: 'agent@agents.example.com' },
  ])
  await grant(qa, ids.a, 'read')
  await grant(qa, ids.a, 'send')
  const report = [
    'From: DMARC Reports <noreply-dmarc-support@google.com>',
    'To: ses@agents.example.com',
    'Message-ID: <report-1@google.com>',
    'Subject: Report domain: example.org',
    'Auto-Submitted: auto-generated',
    'Content-Type: multipart/mixed; boundary=part',
    '',
    '--part',
    'Content-Type: text/plain',
    '',
    'Report attached',
    '--part',
    'Content-Type: application/gzip; name=report.xml.gz',
    'Content-Disposition: attachment; filename=report.xml.gz',
    'Content-Transfer-Encoding: base64',
    '',
    gzipSync('<feedback/>').toString('base64'),
    '--part--',
  ].join('\r\n')
  const getMime = t.mock.method(S3Client.prototype, 'send', async () => ({
    Body: { transformToByteArray: async () => Buffer.from(report) },
  }))
  const bounces = t.mock.method(
    SESClient.prototype,
    'send',
    async (_command: import('@aws-sdk/client-ses').SendBounceCommand) => ({})
  )
  const receipt = (messageId: string, recipients: string[]) => ({
    Records: [
      {
        ses: {
          mail: { messageId, timestamp: new Date().toISOString() },
          receipt: {
            recipients,
            virusVerdict: { status: 'PASS' },
            spamVerdict: { status: 'PASS' },
          },
        },
      },
    ],
  })
  const delivery = receipt('domain-report', [
    'SES+DMARC@agents.example.com',
    'ses@agents.example.com',
    'agent@agents.example.com',
    'nobody@agents.example.com',
  ])
  await handler(delivery)
  await handler(delivery)
  const copies = await db
    .select()
    .from(messages)
    .where(eq(messages.providerReceiptId, 'domain-report'))
    .orderBy(messages.receiptAddress)
  assert.deepEqual(
    copies.map((copy) => [copy.mailboxId, copy.receiptAddress, copy.emailReceipt?.recipients]),
    [
      [agent, 'agent@agents.example.com', ['agent@agents.example.com']],
      [
        qa,
        'ses+dmarc@agents.example.com',
        ['ses+dmarc@agents.example.com', 'ses@agents.example.com'],
      ],
    ]
  )
  const files = await db
    .select()
    .from(attachments)
    .where(
      inArray(
        attachments.messageId,
        copies.map((copy) => copy.id)
      )
    )
  assert.deepEqual(
    files.map((file) => [file.mailboxId, file.filename, file.contentType]).sort(),
    [
      [agent, 'report.xml.gz', 'application/gzip'],
      [qa, 'report.xml.gz', 'application/gzip'],
    ].sort()
  )
  const detail = await call('GET', `/v1/mailboxes/${qa}/messages/${copies[1].id}`, tokens.a)
  assert.equal(detail.body.emailReceipt.fromName, 'DMARC Reports')
  assert.equal(detail.body.receiptAddress, 'ses+dmarc@agents.example.com')
  for (const length of [996, 997]) {
    const name = `${'a'.repeat(length)}😀`
    const mime = report.replace(
      'DMARC Reports',
      `=?UTF-8?B?${Buffer.from(name).toString('base64')}?=`
    )
    getMime.mock.mockImplementationOnce(async () => ({
      Body: { transformToByteArray: async () => Buffer.from(mime) },
    }))
    const id = `unicode-sender-${length}`
    await handler(receipt(id, ['ses@agents.example.com']))
    const [stored] = await db.select().from(messages).where(eq(messages.providerReceiptId, id))
    assert.equal(stored.emailReceipt?.fromName, name)
  }
  const reads = getMime.mock.callCount()
  await handler(receipt('domain-unknown', ['nobody@agents.example.com', 'ses@other.example']))
  assert.equal(getMime.mock.callCount(), reads)

  const verified = (
    messageId: string,
    recipients: string[],
    spf = 'PASS',
    timestamp = new Date().toISOString()
  ) => ({
    Records: [
      {
        ses: {
          mail: { messageId, timestamp, source: 'guest@example.com' },
          receipt: {
            recipients,
            virusVerdict: { status: 'PASS' },
            spamVerdict: { status: 'PASS' },
            spfVerdict: { status: spf },
          },
        },
      },
    ],
  })
  const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
  await handler(verified('domain-unknown-spf-fail', ['nobody@agents.example.com'], 'FAIL'))
  await handler(verified('domain-unknown-old', ['nobody@agents.example.com'], 'PASS', dayAgo))
  assert.equal(bounces.mock.callCount(), 0)
  await handler(verified('domain-unknown-only', ['nobody@agents.example.com']))
  assert.equal(getMime.mock.callCount(), reads)
  const bounced = (index: number) => bounces.mock.calls[index].arguments[0].input
  assert.deepEqual(bounced(0), {
    OriginalMessageId: 'domain-unknown-only',
    BounceSender: 'mailer-daemon@agents.example.com',
    Explanation: 'Unknown recipient.',
    BouncedRecipientInfoList: [
      { Recipient: 'nobody@agents.example.com', BounceType: 'DoesNotExist' },
    ],
  })
  await handler(verified('domain-tagged', ['Agent+GitHub@agents.example.com']))
  assert.equal(bounces.mock.callCount(), 1)
  const mixed = verified('domain-mixed', ['Nobody@agents.example.com', 'agent@agents.example.com'])
  const outage = t.mock.method(db, 'select', () => {
    throw new Error('database unavailable')
  })
  await assert.rejects(handler(mixed), /SES notification processing failed/)
  outage.mock.restore()
  bounces.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Maximum SendBounce rate exceeded.'), { name: 'Throttling' })
  })
  await assert.rejects(handler(mixed), /SES notification processing failed/)
  await db.delete(endpoints).where(eq(endpoints.address, 'agent@agents.example.com'))
  await handler(mixed)
  const mixedCopies = await db
    .select()
    .from(messages)
    .where(eq(messages.providerReceiptId, 'domain-mixed'))
  assert.deepEqual(
    mixedCopies.map((copy) => [copy.mailboxId, copy.emailReceipt?.spf]),
    [[agent, 'PASS']]
  )
  assert.equal(bounces.mock.callCount(), 3)
  assert.deepEqual(bounced(2), { ...bounced(0), OriginalMessageId: 'domain-mixed' })

  const receivedAt = new Date().toISOString()
  await new Promise((resolve) => setTimeout(resolve, 5))
  const late = await createMailbox('Late', [
    { channel: 'email', address: 'late@agents.example.com' },
  ])
  const lateReceipt = (extra: Record<string, string> = {}) => ({
    ...extra,
    Records: [
      {
        ses: {
          mail: { messageId: 'domain-late', timestamp: receivedAt },
          receipt: {
            recipients: ['late@agents.example.com', 'ses@agents.example.com'],
            virusVerdict: { status: 'PASS' },
          },
        },
      },
    ],
  })
  await assert.rejects(handler(lateReceipt()), /Verify the original mailbox/)
  await assert.rejects(
    handler(lateReceipt({ recoveryMailboxId: qa })),
    /Verify the original mailbox/
  )
  await handler(lateReceipt({ recoveryMailboxId: late }))
  const recovered = await db
    .select()
    .from(messages)
    .where(eq(messages.providerReceiptId, 'domain-late'))
    .orderBy(messages.receiptAddress)
  assert.deepEqual(
    recovered.map((copy) => copy.mailboxId),
    [late, qa]
  )

  const sent: [string | undefined, string[] | undefined][] = []
  t.mock.method(
    SESv2Client.prototype,
    'send',
    async (command: import('@aws-sdk/client-sesv2').SendEmailCommand) => {
      sent.push([command.input.FromEmailAddress, command.input.Destination?.ToAddresses])
      return { MessageId: `domain-${sent.length}` }
    }
  )
  const reply = await send(
    tokens.a,
    qa,
    'domain-reply',
    { text: 'Thanks' },
    `/${copies[1].id}/replies`
  )
  assert.equal(reply.status, 201)
  assert.equal(reply.body.fromAddress, 'ses@agents.example.com')
  assert.equal(reply.body.inReplyTo, '<report-1@google.com>')
  assert.equal((await send(tokens.a, qa, 'domain-send', email())).status, 201)
  assert.deepEqual(sent, [
    ['ses@agents.example.com', ['noreply-dmarc-support@google.com']],
    ['ses@agents.example.com', ['guest@example.com']],
  ])
  await handler({
    Records: [
      {
        Sns: {
          MessageId: 'domain-delivery',
          Timestamp: new Date().toISOString(),
          Message: JSON.stringify({
            eventType: 'Delivery',
            mail: { messageId: 'domain-1', tags: { messaging_id: [reply.body.id] } },
          }),
        },
      },
    ],
  })
  const [delivered] = await db.select().from(messages).where(eq(messages.id, reply.body.id))
  assert.equal(delivered.status, 'delivered')
})

test('fixture: replies thread email by Message-ID', async () => {
  const inbound = await recordInbound({
    channel: 'email',
    recipient: 'desk@agents.example.com',
    providerReceiptId: 'reply-email-1',
    from: 'guest@example.com',
    subject: 'Late checkout?',
    text: 'fixture',
    wireMessageId: '<guest-1@example.com>',
    references: ['<guest-0@example.com>'],
    receivedAt: new Date(),
  })
  assert.ok(inbound)
  const reply = await send(
    tokens.a,
    ids.desk,
    'reply-1',
    { text: 'Yes.' },
    `/${inbound.message.id}/replies`
  )
  assert.equal(reply.status, 201)
  assert.deepEqual(reply.body.to, ['guest@example.com'])
  assert.equal(reply.body.subject, 'Re: Late checkout?')
  assert.equal(reply.body.inReplyTo, '<guest-1@example.com>')
  assert.deepEqual(reply.body.references, ['<guest-0@example.com>', '<guest-1@example.com>'])
  assert.equal(reply.body.threadId, inbound.message.threadId)
  assert.equal(reply.body.parentId, inbound.message.id)
  const withRecipient = await send(
    tokens.a,
    ids.desk,
    'reply-2',
    { text: 'Yes.', to: ['x@example.com'] },
    `/${inbound.message.id}/replies`
  )
  assert.equal(withRecipient.status, 400)
})

test('fixture: an uncertain attempt blocks a second dispatch for the same key', async () => {
  const failing = mock.method(syntheticTransport, 'send', async () => {
    throw new Error('connection reset')
  })
  try {
    const first = await send(tokens.a, ids.desk, 'uncertain-1', email())
    assert.equal(first.status, 201)
    assert.equal(first.body.status, 'uncertain')
    assert.equal(first.body.sendAttempt.status, 'uncertain')
    assert.equal(first.body.sendAttempt.errorCode, 'transport_error')
    const replay = await send(tokens.a, ids.desk, 'uncertain-1', email())
    assert.equal(replay.status, 200)
    assert.equal(replay.body.status, 'uncertain')
    const attempts = await db
      .select()
      .from(sendAttempts)
      .where(eq(sendAttempts.messageId, first.body.id))
    assert.equal(attempts.length, 1)
    assert.equal(failing.mock.callCount(), 1)
  } finally {
    failing.mock.restore()
  }
})

test('prod has no transport, so a send returns 503 before any reservation', async () => {
  const before = await Promise.all([rowCount(outboundRequests), rowCount(messages)])
  const stage = process.env.STAGE
  process.env.STAGE = 'prod'
  try {
    const sent = await send(tokens.a, ids.desk, 'prod-1', email())
    assert.equal(sent.status, 503)
    assert.equal(sent.body.error, 'transport_unavailable')
  } finally {
    if (stage === undefined) delete process.env.STAGE
    else process.env.STAGE = stage
  }
  assert.deepEqual(await Promise.all([rowCount(outboundRequests), rowCount(messages)]), before)
})

test('a reviewer filters by channel, direction, and thread, and pages through a thread', async () => {
  const inbound = await recordInbound({
    channel: 'email',
    recipient: 'desk@agents.example.com',
    providerReceiptId: 'thread-email-1',
    from: 'guest@example.com',
    subject: 'Pool hours',
    text: 'Is the pool open?',
    receivedAt: new Date(),
  })
  assert.ok(inbound)
  const reply = await send(
    tokens.a,
    ids.desk,
    'thread-1',
    { text: 'Until 10 pm.' },
    `/${inbound.message.id}/replies`
  )
  assert.equal(reply.status, 201)

  const list = async (query: string, auth = owner) => {
    const page = await call('GET', `/v1/mailboxes/${ids.desk}/messages?${query}`, auth)
    assert.equal(page.status, 200, query)
    return page.body as {
      messages: { id: string; channel: string; direction: string; threadId: string }[]
      nextCursor: string | null
    }
  }
  const emails = (await list('channel=email&limit=100')).messages
  assert.ok(emails.every((message) => message.channel === 'email'))
  assert.ok(emails.some((message) => message.id === inbound.message.id))
  assert.ok(emails.some((message) => message.id === reply.body.id))
  const received = (await list('channel=email&direction=inbound&limit=100')).messages
  assert.ok(received.every((m) => m.channel === 'email' && m.direction === 'inbound'))
  assert.ok(!received.some((message) => message.id === reply.body.id))

  const thread = `threadId=${inbound.message.threadId}`
  const first = await list(`${thread}&limit=1`)
  assert.deepEqual(
    first.messages.map((message) => message.id),
    [reply.body.id]
  )
  assert.ok(first.nextCursor)
  const second = await list(`${thread}&limit=1&cursor=${first.nextCursor}`)
  assert.deepEqual(
    second.messages.map((message) => message.id),
    [inbound.message.id]
  )
  assert.equal(second.nextCursor, null)

  for (const [auth, query] of [
    [owner, 'channel=fax'],
    [owner, 'threadId=not-a-uuid'],
  ]) {
    const response = await call('GET', `/v1/mailboxes/${ids.desk}/messages?${query}`, auth)
    assert.equal(response.status, 400, query)
  }
  const otherAgent = await call('GET', `/v1/mailboxes/${ids.desk}/messages?${thread}`, tokens.b)
  assert.equal(otherAgent.status, 404)
  const otherMailbox = await call('GET', `/v1/mailboxes/${ids.other}/messages?${thread}`, tokens.b)
  assert.deepEqual(otherMailbox.body.messages, [])
})

test('message lists read a mailbox index in order, including filtered and paginated lists', async () => {
  const { messageListQuery } = await import('./messages.ts')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const threadId = crypto.randomUUID()
    const otherThread = crypto.randomUUID()
    await client.query(
      "insert into agtmx.threads(id, mailbox_id, channel) values ($1, $2, 'email'), ($3, $2, 'email')",
      [threadId, ids.desk, otherThread]
    )
    await client.query(
      `insert into agtmx.messages(id,mailbox_id,thread_id,direction,channel,from_address,"to",text,status,received_at,created_at)
      select gen_random_uuid(), $1, case when n % 3 = 0 then $3::uuid else $2::uuid end, case when n % 2 = 0 then 'inbound' else 'outbound' end,
      'email', 'sender', '[]', 'message', 'accepted',
      case when n % 2 = 0 then now() - n * interval '1 minute' end, now() - n * interval '1 second'
      from generate_series(1,5000) n`,
      [ids.desk, threadId, otherThread]
    )
    await client.query(
      `with boxes as (
      insert into agtmx.mailboxes(organization_id, name)
      select $1, 'Plan fixture ' || n from generate_series(1,24) n returning id
    ), conversations as (
      insert into agtmx.threads(mailbox_id, channel) select id, 'email' from boxes returning id, mailbox_id
    )
    insert into agtmx.messages(id, mailbox_id, thread_id, direction, channel, from_address, "to", text, status)
    select gen_random_uuid(), mailbox_id, id, 'inbound', 'email', 'sender', '[]', 'message', 'accepted'
    from conversations cross join generate_series(1,1000)`,
      [ids.org]
    )
    const shortThread = crypto.randomUUID()
    await client.query(
      "insert into agtmx.threads(id, mailbox_id, channel) values ($1, $2, 'email')",
      [shortThread, ids.desk]
    )
    await client.query(
      `insert into agtmx.messages(mailbox_id, thread_id, direction, channel, from_address, "to", text, status)
      values ($1, $2, 'inbound', 'email', 'sender', '[]', 'message', 'accepted')`,
      [ids.desk, shortThread]
    )
    await client.query('analyze agtmx.messages')
    const middle = await client.query<{ created_at: Date; id: string }>(
      'select created_at, id from agtmx.messages where mailbox_id = $1 order by created_at desc, id desc offset 2500 limit 1',
      [ids.desk]
    )
    const cursorAt = middle.rows[0]
    const middleCursor = [cursorAt.created_at.toISOString(), cursorAt.id] as [string, string]
    const explain = async (filters: Omit<Parameters<typeof messageListQuery>[1], 'limit'>) => {
      const query = messageListQuery(ids.desk, { limit: 25, ...filters }).toSQL()
      const result = await client.query(`explain (costs off) ${query.sql}`, query.params)
      return result.rows.map((row) => row['QUERY PLAN']).join('\n')
    }
    const orderedScan = (plan: string) => {
      assert.doesNotMatch(plan, /Sort|Seq Scan/)
      assert.match(plan, /Index (Only )?Scan/)
      assert.match(plan, /Index Cond: .*mailbox_id/)
    }
    for (const direction of [undefined, 'inbound', 'outbound'] as const) {
      for (const channel of [undefined, 'email'] as const) {
        for (const thread of [undefined, threadId, otherThread, shortThread]) {
          for (const cursor of [undefined, middleCursor]) {
            const plan = await explain({ channel, direction, threadId: thread, cursor })
            if (thread === undefined || thread === shortThread) orderedScan(plan)
            else assert.doesNotMatch(plan, /Seq Scan/)
            if (cursor) assert.match(plan, /Index Cond: .*created_at, id\) </)
            if (thread === shortThread) assert.match(plan, /Index Cond: .*thread_id/)
          }
        }
      }
    }
    const recent = await explain({ receivedSince: new Date(Date.now() - 5 * 60_000) })
    assert.doesNotMatch(recent, /Seq Scan/)
    assert.match(recent, /Index Cond: .*received_at >=/)
    orderedScan(await explain({ receivedSince: new Date(Date.now() - 10 * 24 * 3_600_000) }))
    await client.query('drop index agtmx.messages_mailbox_id_id_idx')
    await client.query('drop index agtmx.messages_mailbox_id_direction_id_idx')
    await client.query(
      'create index historical_list_idx on agtmx.messages(mailbox_id, direction, id desc nulls last)'
    )
    const historical = await explain({ direction: 'inbound' })
    assert.throws(() => orderedScan(historical), { code: 'ERR_ASSERTION' })
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
})

test('Forward reuses every stored attachment and sends only the original to one new recipient', async () => {
  const files = Array.from({ length: 21 }, (_, i) => {
    const bytes = i === 0 ? Buffer.alloc(5 * 1024 * 1024, 65) : Buffer.from([i])
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const storageKey = `attachments/receipts/forward/${sha256}`
    stored.set(storageKey, bytes)
    return {
      filename: `part-${i}.bin`,
      contentId: i === 0 ? 'image@example.net' : null,
      inline: i === 0,
      contentType: 'application/octet-stream',
      size: bytes.length,
      sha256,
      storageKey,
    }
  })
  const original = await recordInbound({
    channel: 'email',
    recipient: 'email-only@agents.example.com',
    from: 'guest@example.com',
    to: ['email-only@agents.example.com'],
    cc: ['copy@example.com'],
    replyTo: ['reply@example.com'],
    receivedAt: new Date(),
    providerReceiptId: 'forward-original',
    subject: 'Question <1>',
    text: `${'x'.repeat(7 * 1024 * 1024)}Original body`,
    html: '<b>Original body</b>',
    attachments: files,
  })
  assert.ok(original)
  const path = `/${original.message.id}/forwards`
  const forward = (to: string) => send(tokens.a, ids.emailOnly, 'forward-key', { to }, path)
  const writes = stored.size
  const sent = await forward('Team@example.com')
  assert.equal(sent.status, 201)
  assert.ok(JSON.stringify(sent.body).length < 20_000)
  assert.equal(sent.body.text, undefined)
  assert.equal(sent.body.html, undefined)
  assert.equal(sent.body.sendAttempt.status, 'accepted')
  const { body: detail } = await call(
    'GET',
    `/v1/mailboxes/${ids.emailOnly}/messages/${sent.body.id}`,
    tokens.a
  )
  assert.equal(detail.forwardedThread, true)
  const metadata = await call(
    'GET',
    `/v1/mailboxes/${ids.emailOnly}/messages/${sent.body.id}?view=metadata`,
    tokens.a
  )
  assert.equal(metadata.body.text, undefined)
  assert.equal(metadata.body.html, undefined)
  assert.deepEqual(metadata.body.attachments, detail.attachments)
  assert.deepEqual(
    detail.attachments
      .filter((f: { inline: boolean }) => f.inline)
      .map((f: { contentId: string }) => f.contentId),
    ['image@example.net']
  )
  assert.deepEqual(metadata.body.sendAttempt, detail.sendAttempt)
  assert.deepEqual(detail.to, ['team@example.com'])
  assert.deepEqual(detail.cc, [])
  assert.deepEqual(detail.bcc, [])
  assert.equal(sent.body.parentId, null)
  assert.notEqual(sent.body.threadId, original.message.threadId)
  assert.equal(sent.body.subject, 'Fwd: Question <1>')
  assert.match(detail.text, /From: guest@example.com[\s\S]+Original body$/)
  assert.match(detail.html, /Question &lt;1&gt;<\/pre><b>Original body<\/b>$/)
  assert.equal(stored.size, writes)
  assert.deepEqual(
    detail.attachments.map((f: { sha256: string }) => f.sha256).sort(),
    files.map((f) => f.sha256).sort()
  )
  assert.equal((await forward('team@example.com')).body.id, sent.body.id)
  assert.equal((await forward('changed@example.com')).status, 409)
  assert.equal(
    (await send(tokens.b, ids.other, 'wrong-source', { to: 'x@example.com' }, path)).status,
    404
  )
  assert.equal(
    (
      await send(
        tokens.a,
        ids.emailOnly,
        'outbound',
        { to: 'x@example.com' },
        `/${sent.body.id}/forwards`
      )
    ).status,
    422
  )
})
