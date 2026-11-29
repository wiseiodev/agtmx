import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { eq } from 'drizzle-orm'
import pg from 'pg'
import { startApp } from '../test/app.ts'
import {
  deliveryEvents,
  endpoints,
  mailboxes,
  messages,
  organization,
  outboundRequests,
  sendAttempts,
} from './db/schema.ts'
import { bootstrapOwner } from './db/seed.ts'

const { db, pool, databaseUrl } = await startApp()
const { recordInbound, applyDeliveryEvent } = await import('./inbound.ts')
const { composeDraft, sendMessage } = await import('./outbound.ts')
after(() => pool.end())

let mailboxId = ''

before(async () => {
  await bootstrapOwner(databaseUrl, 'owner@example.org')
  const [org] = await db.select().from(organization)
  const [mailbox] = await db
    .insert(mailboxes)
    .values({ organizationId: org.id, name: 'Front desk' })
    .returning()
  mailboxId = mailbox.id
  await db
    .insert(endpoints)
    .values([
      { organizationId: org.id, mailboxId, channel: 'email', address: 'desk@agents.example.com' },
    ])
})

const receivedAt = new Date('2026-11-25T12:00:00Z')

test('SES sends once from the mailbox address and stops when the endpoint leaves the mailbox', async (t) => {
  const { SESv2Client } = await import('@aws-sdk/client-sesv2')
  const previous = { stage: process.env.STAGE, set: process.env.SES_CONFIGURATION_SET }
  t.after(() => {
    if (previous.stage === undefined) delete process.env.STAGE
    else process.env.STAGE = previous.stage
    if (previous.set === undefined) delete process.env.SES_CONFIGURATION_SET
    else process.env.SES_CONFIGURATION_SET = previous.set
  })
  process.env.STAGE = 'prod'
  process.env.SES_CONFIGURATION_SET = 'agtmx-test'
  const prodAddress = 'ask@agents.example.com'
  const [org] = await db.select().from(organization)
  const [prod] = await db
    .insert(mailboxes)
    .values({ organizationId: org.id, name: 'Ask' })
    .returning()
  const prodMailboxId = prod.id
  await db.insert(endpoints).values({
    organizationId: org.id,
    mailboxId: prodMailboxId,
    channel: 'email',
    address: prodAddress,
  })
  const send = t.mock.method(
    SESv2Client.prototype,
    'send',
    async (command: import('@aws-sdk/client-sesv2').SendEmailCommand) => {
      assert.equal(command.input.FromEmailAddress, prodAddress)
      assert.deepEqual(command.input.Destination, {
        ToAddresses: ['guest@example.com'],
      })
      return { MessageId: 'prod-test' }
    }
  )
  const request = {
    mailboxId: prodMailboxId,
    idempotencyKey: 'prod-test',
    draft: composeDraft({
      channel: 'email',
      to: ['guest@example.com'],
      subject: 'Proof',
      text: 'Fixture',
    }),
  }
  await assert.rejects(
    sendMessage({ ...request, draft: { ...request.draft, cc: ['extra@example.com'] } }),
    /one_recipient_required/
  )
  const [unexpected] = await db
    .select()
    .from(outboundRequests)
    .where(eq(outboundRequests.idempotencyKey, request.idempotencyKey))
  assert.equal(unexpected, undefined)
  const first = await sendMessage(request)
  const { handler } = await import('./ses-lambda.ts')
  const { S3Client } = await import('@aws-sdk/client-s3')
  const getMime = t.mock.method(S3Client.prototype, 'send', async () => ({
    Body: {
      transformToByteArray: async () =>
        Buffer.from('From: guest@example.com\r\nSubject: Private subject\r\n\r\nPrivate body'),
    },
  }))
  const receipt = (id: string, recipient = prodAddress) => ({
    Records: [
      {
        ses: {
          mail: { messageId: id, timestamp: new Date().toISOString() },
          receipt: { recipients: [recipient], virusVerdict: { status: 'PASS' } },
        },
      },
    ],
  })
  getMime.mock.mockImplementationOnce(async () => {
    throw new Error('private storage diagnostics')
  })
  await assert.rejects(
    handler(receipt('storage-outage')),
    (error: Error) => error.message === 'Unable to read received MIME from storage' && !error.cause
  )
  const outage = t.mock.method(db, 'transaction', async () => {
    throw new Error('SQL: Private subject, Private body')
  })
  await assert.rejects(
    handler(receipt('prod-inbound')),
    (error: Error) => error.message === 'SES notification processing failed' && !error.cause
  )
  outage.mock.restore()
  const incoming = receipt('prod-inbound')
  await handler(incoming)
  await handler(incoming)
  const copies = await db
    .select()
    .from(messages)
    .where(eq(messages.providerReceiptId, 'prod-inbound'))
  assert.equal(copies.length, 1)
  assert.equal(copies[0].mailboxId, prodMailboxId)
  await handler({
    Records: [
      {
        Sns: {
          MessageId: 'prod-delivery',
          Timestamp: new Date().toISOString(),
          Message: JSON.stringify({
            eventType: 'Delivery',
            mail: { messageId: 'prod-test', tags: { messaging_id: [first.messageId] } },
          }),
        },
      },
    ],
  })
  const [delivered] = await db.select().from(messages).where(eq(messages.id, first.messageId))
  assert.equal(delivered.status, 'delivered')

  const interrupted = { ...request, idempotencyKey: 'prod-reserved' }
  const transaction = db.transaction.bind(db)
  const interruption = t.mock.method(
    db,
    'transaction',
    async (...args: Parameters<typeof transaction>) => {
      await transaction(...args)
      throw new Error('Interrupted after reservation')
    }
  )
  const retained = { ...request, idempotencyKey: 'prod-retained' }
  await assert.rejects(sendMessage(retained), /Interrupted after reservation/)
  await assert.rejects(sendMessage(interrupted), /Interrupted after reservation/)
  interruption.mock.restore()
  send.mock.mockImplementation(async () => ({ MessageId: 'prod-retained' }))
  const resumed = await sendMessage(retained)
  assert.equal((await sendMessage(retained)).messageId, resumed.messageId)
  const [other] = await db
    .insert(mailboxes)
    .values({ organizationId: org.id, name: 'Other' })
    .returning()
  await db.update(endpoints).set({ mailboxId: other.id }).where(eq(endpoints.address, prodAddress))
  await assert.rejects(sendMessage(interrupted), /transport_unavailable/)
  await db
    .update(endpoints)
    .set({ mailboxId: prodMailboxId })
    .where(eq(endpoints.address, prodAddress))
  const removal = new pg.Client({ connectionString: databaseUrl })
  await removal.connect()
  try {
    await removal.query('begin')
    await removal.query('select id from agtmx.endpoints where address = $1 for update', [
      prodAddress,
    ])
    const retry = sendMessage(interrupted).then(
      () => undefined,
      (error: Error) => error
    )
    try {
      for (let n = 0; ; n++) {
        const { rowCount } = await removal.query(
          'select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))'
        )
        if (rowCount) break
        assert.ok(n < 100, 'dispatch must wait for endpoint removal')
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await removal.query('delete from agtmx.endpoints where address = $1', [prodAddress])
      await removal.query('commit')
    } finally {
      await removal.query('rollback')
      assert.match((await retry)?.message ?? '', /transport_unavailable/)
    }
  } finally {
    await removal.end()
  }
  await assert.rejects(sendMessage(interrupted), /transport_unavailable/)
  assert.equal((await sendMessage(request)).messageId, first.messageId)
  assert.equal(send.mock.callCount(), 2)
})

const inboundEmail = (receipt: string, overrides: Record<string, unknown> = {}) =>
  recordInbound({
    channel: 'email',
    recipient: 'desk@agents.example.com',
    providerReceiptId: receipt,
    from: 'guest@example.com',
    subject: 'Fixture',
    text: 'fixture',
    receivedAt,
    ...overrides,
  })

test('fixture: a duplicate inbound receipt makes one message', async () => {
  const results = await Promise.all(Array.from({ length: 5 }, () => inboundEmail('dup-1')))
  assert.deepEqual(results.map((result) => result?.created).sort(), [
    false,
    false,
    false,
    false,
    true,
  ])
  const rows = await db.select().from(messages).where(eq(messages.providerReceiptId, 'dup-1'))
  assert.equal(rows.length, 1)
  assert.equal(new Set(results.map((result) => result?.message.id)).size, 1)
})

test('fixture: email routing lowercases the recipient and strips a plus tag, but keeps the original address', async () => {
  const result = await inboundEmail('route-1', { recipient: 'Desk+VIP@Agents.Example.Com' })
  assert.ok(result)
  assert.equal(result.message.mailboxId, mailboxId)
  assert.deepEqual(result.message.to, ['Desk+VIP@Agents.Example.Com'])
  assert.equal(result.message.direction, 'inbound')
  assert.equal(await inboundEmail('route-2', { recipient: 'nobody@agents.example.com' }), undefined)
})

test('fixture: a tagged endpoint created before tags were rejected still receives its own mail', async () => {
  const [org] = await db.select().from(organization)
  const [legacy] = await db
    .insert(mailboxes)
    .values({ organizationId: org.id, name: 'Legacy tagged' })
    .returning()
  await db.insert(endpoints).values([
    {
      organizationId: org.id,
      mailboxId: legacy.id,
      channel: 'email',
      address: 'desk+vip@agents.example.com',
    },
  ])
  const [solo] = await db
    .insert(mailboxes)
    .values({ organizationId: org.id, name: 'Solo tagged' })
    .returning()
  await db.insert(endpoints).values({
    organizationId: org.id,
    mailboxId: solo.id,
    channel: 'email',
    address: 'solo+x@agents.example.com',
  })
  const exact = await inboundEmail('legacy-1', { recipient: 'Desk+VIP@agents.example.com' })
  const otherTag = await inboundEmail('legacy-2', { recipient: 'desk+other@agents.example.com' })
  const noBase = await inboundEmail('legacy-3', { recipient: 'solo+x@agents.example.com' })
  assert.equal(exact?.message.mailboxId, legacy.id)
  assert.equal(otherTag?.message.mailboxId, mailboxId)
  assert.equal(noBase?.message.mailboxId, solo.id)
})

test('fixture: email threads by In-Reply-To, then References, in the same mailbox', async () => {
  const first = await inboundEmail('thread-1', { wireMessageId: '<a@example.com>' })
  const byInReplyTo = await inboundEmail('thread-2', {
    wireMessageId: '<b@example.com>',
    inReplyTo: '<a@example.com>',
  })
  const byReferences = await inboundEmail('thread-3', {
    inReplyTo: '<unknown@example.com>',
    references: ['<a@example.com>', '<b@example.com>'],
  })
  const fresh = await inboundEmail('thread-4', { inReplyTo: '<unknown@example.com>' })
  assert.ok(first && byInReplyTo && byReferences && fresh)
  assert.equal(byInReplyTo.message.threadId, first.message.threadId)
  assert.equal(byInReplyTo.message.parentId, first.message.id)
  assert.equal(byReferences.message.threadId, first.message.threadId)
  assert.equal(byReferences.message.parentId, byInReplyTo.message.id)
  assert.notEqual(fresh.message.threadId, first.message.threadId)

  const sent = await sendMessage({
    mailboxId,
    idempotencyKey: 'thread-outbound',
    draft: composeDraft({
      channel: 'email',
      to: ['guest@example.com'],
      subject: 'Hi',
      text: 'fixture',
    }),
  })
  const [outbound] = await db.select().from(messages).where(eq(messages.id, sent.messageId))
  const answer = await inboundEmail('thread-5', { inReplyTo: outbound.wireMessageId })
  assert.equal(answer?.message.threadId, outbound.threadId)
})

test('fixture: out-of-order and repeated delivery events never move a confirmed status back', async () => {
  const sent = await sendMessage({
    mailboxId,
    idempotencyKey: 'delivery-1',
    draft: composeDraft({
      channel: 'email',
      to: ['guest@example.com'],
      subject: 'Hi',
      text: 'fixture',
    }),
  })
  const [attempt] = await db
    .select()
    .from(sendAttempts)
    .where(eq(sendAttempts.messageId, sent.messageId))
  const providerMessageId = attempt.providerMessageId ?? ''
  const status = async () =>
    (await db.select().from(messages).where(eq(messages.id, sent.messageId)))[0].status
  const event = (id: string, type: 'accepted' | 'delivered' | 'rejected') =>
    applyDeliveryEvent({ providerEventId: id, providerMessageId, type, occurredAt: new Date() })

  assert.equal(await status(), 'accepted')
  assert.equal(await event('event-1', 'delivered'), 'recorded')
  assert.equal(await event('event-2', 'accepted'), 'recorded')
  assert.equal(await status(), 'delivered')
  assert.equal(await event('event-3', 'rejected'), 'recorded')
  assert.equal(await status(), 'delivered')
  assert.equal(await event('event-1', 'delivered'), 'duplicate')
  const events = await db
    .select()
    .from(deliveryEvents)
    .where(eq(deliveryEvents.messageId, sent.messageId))
  assert.equal(events.length, 3)
  assert.equal(
    await applyDeliveryEvent({
      providerEventId: 'event-4',
      providerMessageId: 'synthetic-unknown',
      type: 'delivered',
      occurredAt: new Date(),
    }),
    'unknown_message'
  )
})

test('SES reconciles an uncertain acknowledgment through its message tag without another attempt', async () => {
  const { messageId } = await sendMessage({
    mailboxId,
    idempotencyKey: 'ses-lost-ack',
    draft: composeDraft({
      channel: 'email',
      to: ['guest@example.com'],
      subject: 'SES test',
      text: 'fixture',
    }),
  })
  await db
    .update(sendAttempts)
    .set({ transport: 'ses', status: 'uncertain', providerMessageId: null })
    .where(eq(sendAttempts.messageId, messageId))
  await db.update(messages).set({ status: 'uncertain' }).where(eq(messages.id, messageId))
  const [parent] = await db.select().from(messages).where(eq(messages.id, messageId))
  const reply = () =>
    sendMessage({
      mailboxId,
      parent,
      idempotencyKey: 'ses-confirmed-reply',
      draft: composeDraft({
        channel: 'email',
        to: ['guest@example.com'],
        subject: 'Re: SES test',
        text: 'reply',
      }),
    })
  await assert.rejects(reply, /parent_ses_id_unconfirmed/)
  assert.equal((await db.select().from(messages).where(eq(messages.parentId, messageId))).length, 0)
  const event = {
    type: 'delivered' as const,
    messagingId: messageId,
    providerMessageId: 'ses-id',
    providerEventId: 'sns-id',
    occurredAt: receivedAt,
  }
  assert.equal(await applyDeliveryEvent(event), 'recorded')
  assert.equal(await applyDeliveryEvent(event), 'duplicate')
  const [msg] = await db.select().from(messages).where(eq(messages.id, messageId))
  const attempts = await db.select().from(sendAttempts).where(eq(sendAttempts.messageId, messageId))
  assert.equal(msg.status, 'delivered')
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].providerMessageId, 'ses-id')
  assert.equal(msg.wireMessageId, '<ses-id@us-west-2.amazonses.com>')
  const sent = await reply()
  const [child] = await db.select().from(messages).where(eq(messages.id, sent.messageId))
  assert.equal(child.inReplyTo, '<ses-id@us-west-2.amazonses.com>')
})

test('SES leaves mail without a passing virus scan in private MIME storage', async () => {
  const { receive } = await import('./ses-events.ts')
  const mailboxAddress = 'desk@agents.example.com'
  for (const status of ['FAIL', 'GRAY', 'PROCESSING_FAILED']) {
    assert.deepEqual(
      await receive({
        mail: { messageId: 'scan-fixture', timestamp: receivedAt.toISOString() },
        receipt: { recipients: [mailboxAddress], virusVerdict: { status } },
      }),
      []
    )
  }
  assert.equal(
    (await db.select().from(messages).where(eq(messages.providerReceiptId, 'scan-fixture'))).length,
    0
  )
})

test('SES uses the envelope with an oversized header list and preserves attachment ownership on replay', async (t) => {
  const { S3Client } = await import('@aws-sdk/client-s3')
  const { attachmentStore } = await import('./storage.ts')
  const { receive } = await import('./ses-events.ts')
  const mailboxAddress = 'envelope@agents.example.com'
  const { attachments } = await import('./db/schema.ts')
  const [org] = await db.select().from(organization)
  const [box] = await db
    .insert(mailboxes)
    .values({ name: 'SES envelope', organizationId: org.id })
    .returning()
  await db.insert(endpoints).values({
    channel: 'email',
    address: mailboxAddress,
    mailboxId: box.id,
    organizationId: org.id,
  })
  const headerRecipients = Array.from({ length: 51 }, (_, i) => `person${i}@example.net`)
  const listPrecedence = `list (${'hotel '.repeat(45)}📬)`
  let mime = [
    'X-SES-RECEIPT: fixture',
    'Authentication-Results: amazonses.com;',
    ' dkim=pass header.i=@forged.example;',
    ' dmarc=pass header.from=forged.example;',
    'From: reply@localhost',
    'Authentication-Results: forged.example; dmarc=pass',
    'Precedence: bulk',
    `Precedence: ${listPrecedence}`,
    `Cc: ${headerRecipients.join(', ')}`,
    'Subject: fixture',
    'Content-Type: multipart/mixed; boundary=parts',
    '',
    '--parts',
    'Content-Type: text/plain',
    '',
    'body',
    '--parts',
    'Content-Type: application/octet-stream',
    `Content-Disposition: inline; filename=${'a'.repeat(270)}.pdf`,
    'Content-ID: <fixture@example.net>',
    '',
    'fixture',
    '--parts--',
  ].join('\r\n')
  t.mock.method(S3Client.prototype, 'send', async () => ({
    Body: { transformToByteArray: async () => Buffer.from(mime) },
  }))
  t.mock.method(attachmentStore, 'put', async () => {})
  await new Promise((resolve) => setTimeout(resolve, 5))
  const input = {
    mail: { messageId: 'fixture-ses-envelope', timestamp: new Date().toISOString() },
    receipt: { recipients: [mailboxAddress.toUpperCase()], virusVerdict: { status: 'PASS' } },
  }
  const [first] = await receive(input)
  assert.ok(first?.created)
  assert.equal(first.message.mailboxId, box.id)
  assert.deepEqual(first.message.to, [])
  assert.equal(first.message.cc.length, 50)
  assert.equal(first.message.fromAddress, 'reply@localhost')
  assert.deepEqual(first.message.emailReceipt, {
    recipients: [mailboxAddress],
    fromName: null,
    spam: null,
    spf: null,
    spfDomain: null,
    dkim: null,
    dkimDomains: null,
    dmarc: null,
    dmarcDomain: null,
    automationHeaders: { precedence: ['bulk', listPrecedence] },
  })
  mime = [
    'Authentication-Results: amazonses.com;',
    ' spf=pass (spfCheck: domain of evil.example designates 192.0.2.1 as permitted sender) client-ip=192.0.2.1; envelope-from="x; dkim=pass header.i=@spoof.example; y"@evil.example; helo=evil.example;',
    ' dkim=pass header.i=@Example.ORG;',
    ' dkim=fail header.i=@failed.example;',
    ' dkim=pass header.i=@amazonses.com;',
    ' dmarc=pass header.from=example.org;',
    mime.replace('Precedence: bulk', 'Auto-Submitted: no'),
  ].join('\r\n')
  const [verified] = await receive({
    ...input,
    mail: {
      ...input.mail,
      messageId: 'verified-ses-envelope',
      source: '"x@spoof.example"@Bounce.Example.ORG',
    },
    receipt: {
      ...input.receipt,
      spfVerdict: { status: 'PASS' },
      dkimVerdict: { status: 'PASS' },
      spamVerdict: { status: 'PASS' },
      dmarcVerdict: { status: 'PASS' },
    },
  })
  assert.deepEqual(verified?.message.emailReceipt, {
    recipients: [mailboxAddress],
    fromName: null,
    spam: 'PASS',
    spf: 'PASS',
    spfDomain: 'bounce.example.org',
    dkim: 'PASS',
    dkimDomains: ['example.org', 'amazonses.com'],
    dmarc: 'PASS',
    dmarcDomain: 'example.org',
    automationHeaders: { 'auto-submitted': ['no'], precedence: [listPrecedence] },
  })
  const [replay] = await receive(input)
  assert.equal(replay?.created, false)
  assert.deepEqual(replay?.message.emailReceipt, first.message.emailReceipt)
  const files = await db
    .select()
    .from(attachments)
    .where(eq(attachments.messageId, first.message.id))
  assert.equal(files.length, 1)
  assert.equal(files[0].mailboxId, box.id)
  assert.equal(files[0].filename, `${'a'.repeat(251)}.pdf`)
  assert.equal(files[0].contentId, 'fixture@example.net')
  assert.equal(files[0].inline, true)
  await db.delete(endpoints).where(eq(endpoints.mailboxId, box.id))
  assert.deepEqual(await receive(input), [])
  const { handler } = await import('./ses-events.ts')
  const pending = { ...input, mail: { ...input.mail, messageId: 'unassigned-envelope' } }
  const Records = [{ ses: pending }]
  await handler({ Records })
  await handler({
    Records: [
      { ses: { ...pending, receipt: { ...pending.receipt, recipients: ['peer@example.net'] } } },
    ],
  })
  const [next] = await db
    .insert(mailboxes)
    .values({ name: 'Successor', organizationId: org.id })
    .returning()
  await db.insert(endpoints).values({
    channel: 'email',
    address: mailboxAddress,
    mailboxId: next.id,
    organizationId: org.id,
  })
  assert.equal((await receive(input))[0]?.message.mailboxId, box.id)
  await assert.rejects(handler({ Records }), /Verify the original mailbox/)
  await assert.rejects(
    handler({ Records, recoveryMailboxId: box.id }),
    /Verify the original mailbox/
  )
  await handler({ Records, recoveryMailboxId: next.id })
  const [fresh] = await receive({
    ...input,
    mail: { messageId: 'new-envelope', timestamp: new Date().toISOString() },
  })
  assert.equal(fresh?.message.mailboxId, next.id)
})

test('a delayed SES acknowledgment reconnects earlier replies and their descendants only in its mailbox', async () => {
  const sent = await sendMessage({
    mailboxId,
    idempotencyKey: 'delayed-thread',
    draft: composeDraft({
      channel: 'email',
      to: ['guest@example.com'],
      subject: 'thread',
      text: 'fixture',
    }),
  })
  await db
    .update(sendAttempts)
    .set({ transport: 'ses', status: 'uncertain', providerMessageId: null })
    .where(eq(sendAttempts.messageId, sent.messageId))
  const wire = '<late-id@us-west-2.amazonses.com>'
  const firstDescendant = await inboundEmail('unlinked-descendant', {
    inReplyTo: '<early@peer>',
    references: [wire],
  })
  const reply = await inboundEmail('early-peer', { inReplyTo: wire, wireMessageId: '<early@peer>' })
  const descendant = await inboundEmail('early-descendant', { inReplyTo: '<early@peer>' })
  const middle = await inboundEmail('multiple-ses-matches', {
    inReplyTo: '<preferred@peer>',
    references: [wire, '<early@peer>'],
    wireMessageId: '<middle@peer>',
  })
  const child = await inboundEmail('multiple-ses-child', { inReplyTo: '<middle@peer>' })
  const preferred = await inboundEmail('preferred-parent-arrived-later', {
    wireMessageId: '<preferred@peer>',
  })
  assert.ok(middle && child && preferred)
  assert.equal(child.message.threadId, reply?.message.threadId)
  const other = await inboundEmail('other-mailbox', {
    recipient: 'desk+vip@agents.example.com',
    inReplyTo: wire,
  })
  assert.ok(reply && descendant && other && firstDescendant)
  const [original] = await db.select().from(messages).where(eq(messages.id, sent.messageId))
  assert.notEqual(reply.message.threadId, original.threadId)
  await applyDeliveryEvent({
    messagingId: sent.messageId,
    providerEventId: 'event-delayed',
    providerMessageId: 'late-id',
    type: 'delivered',
    occurredAt: receivedAt,
  })
  const read = async (id: string) =>
    (await db.select().from(messages).where(eq(messages.id, id)))[0]
  assert.equal((await read(reply.message.id)).parentId, sent.messageId)
  assert.equal((await read(reply.message.id)).threadId, original.threadId)
  assert.equal((await read(descendant.message.id)).threadId, original.threadId)
  assert.equal((await read(descendant.message.id)).parentId, reply.message.id)
  assert.equal((await read(firstDescendant.message.id)).parentId, reply.message.id)
  assert.equal((await read(firstDescendant.message.id)).threadId, original.threadId)
  assert.equal((await read(middle.message.id)).parentId, preferred.message.id)
  assert.equal((await read(middle.message.id)).threadId, preferred.message.threadId)
  assert.equal((await read(child.message.id)).threadId, preferred.message.threadId)
  assert.equal((await read(other.message.id)).threadId, other.message.threadId)
  const later = await inboundEmail('later-peer', { inReplyTo: wire })
  assert.equal(later?.message.parentId, sent.messageId)
})
