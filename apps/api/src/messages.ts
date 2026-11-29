import { and, desc, eq, gte, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { activeGrant, isUuid, type Principal, principal, requireMailboxAccess } from './access.ts'
import { db } from './db/client.ts'
import {
  attachments,
  channels,
  deliveryEvents,
  mailboxes,
  mailboxGrants,
  messages,
  sendAttempts,
  threads,
} from './db/schema.ts'
import {
  composeDraft,
  composeRequest,
  forwardDraft,
  forwardRequest,
  replyDraft,
  replyRequest,
  sendMessage,
} from './outbound.ts'
import { attachmentStore } from './storage.ts'

const DOWNLOAD_SECONDS = 5 * 60
const MAX_SEND_REQUEST_BYTES = 6_000_000
const sendBodyLimit = bodyLimit({
  maxSize: MAX_SEND_REQUEST_BYTES,
  onError: () => {
    throw new HTTPException(413, { message: 'request_too_large' })
  },
})

export const mailboxRoutes = new Hono<{ Variables: { principal: Principal } }>()

mailboxRoutes.use(principal)

const notFound = (what: string) => new HTTPException(404, { message: `${what} not found` })

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input)
  if (!result.success) throw new HTTPException(400, { message: z.prettifyError(result.error) })
  return result.data
}

async function jsonBody(request: { json(): Promise<unknown> }) {
  return request.json().catch(() => {
    throw new HTTPException(400, { message: 'Send a JSON object' })
  })
}

function sendRequest(principal: Principal, idempotencyKey: string | undefined) {
  if (principal.kind !== 'agent') {
    throw new HTTPException(403, { message: 'Sending needs an agent token' })
  }
  if (!idempotencyKey || idempotencyKey.length > 200) {
    throw new HTTPException(400, {
      message: 'Send an Idempotency-Key header of 1 to 200 characters',
    })
  }
  return idempotencyKey
}

async function findMessage(mailboxId: string, messageId: string) {
  if (!isUuid(messageId)) throw notFound('Message')
  const [row] = await db
    .select({ message: messages, forwardedThread: threads.forwarded })
    .from(messages)
    .innerJoin(threads, eq(threads.id, messages.threadId))
    .where(and(eq(messages.id, messageId), eq(messages.mailboxId, mailboxId)))
  if (!row) throw notFound('Message')
  return {
    ...row.message,
    forwardedThread: row.forwardedThread,
  }
}

async function messageView(mailboxId: string, messageId: string, includeBody = true) {
  const message = await findMessage(mailboxId, messageId)
  const files = await db
    .select({
      id: attachments.id,
      filename: attachments.filename,
      contentType: attachments.contentType,
      contentId: attachments.contentId,
      inline: attachments.inline,
      size: attachments.size,
      sha256: attachments.sha256,
    })
    .from(attachments)
    .where(eq(attachments.messageId, message.id))
    .orderBy(attachments.id)
  const [sendAttempt] = await db
    .select({
      transport: sendAttempts.transport,
      status: sendAttempts.status,
      providerMessageId: sendAttempts.providerMessageId,
      errorCode: sendAttempts.errorCode,
      attemptedAt: sendAttempts.attemptedAt,
      settledAt: sendAttempts.settledAt,
    })
    .from(sendAttempts)
    .where(eq(sendAttempts.messageId, message.id))
    .orderBy(desc(sendAttempts.attemptedAt))
    .limit(1)
  const [latestDeliveryEvent] = await db
    .select({ type: deliveryEvents.type, occurredAt: deliveryEvents.occurredAt })
    .from(deliveryEvents)
    .where(eq(deliveryEvents.messageId, message.id))
    .orderBy(desc(deliveryEvents.occurredAt))
    .limit(1)
  return {
    ...message,
    emailReceipt: message.emailReceipt && {
      fromName: null,
      spf: null,
      spfDomain: null,
      dkim: null,
      dkimDomains: null,
      dmarcDomain: null,
      ...message.emailReceipt,
    },
    text: includeBody ? message.text : undefined,
    html: includeBody ? message.html : undefined,
    attachments: files,
    sendAttempt: sendAttempt ?? null,
    latestDeliveryEvent: latestDeliveryEvent ?? null,
  }
}

mailboxRoutes.get('/', async (c) => {
  const rows = await db
    .select({
      id: mailboxes.id,
      organizationId: mailboxes.organizationId,
      name: mailboxes.name,
      permission: mailboxGrants.permission,
    })
    .from(mailboxGrants)
    .innerJoin(mailboxes, eq(mailboxes.id, mailboxGrants.mailboxId))
    .where(activeGrant(c.get('principal')))
    .orderBy(mailboxes.id, mailboxGrants.permission)
  const byId = new Map<
    string,
    Omit<(typeof rows)[number], 'permission'> & { permissions: string[] }
  >()
  for (const { permission, ...mailbox } of rows) {
    const entry = byId.get(mailbox.id) ?? { ...mailbox, permissions: [] }
    entry.permissions.push(permission)
    byId.set(mailbox.id, entry)
  }
  return c.json([...byId.values()])
})

mailboxRoutes.get('/:mailboxId', async (c) =>
  c.json(await requireMailboxAccess(c.get('principal'), c.req.param('mailboxId'), 'read'))
)

const messageSummary = {
  id: messages.id,
  mailboxId: messages.mailboxId,
  threadId: messages.threadId,
  parentId: messages.parentId,
  direction: messages.direction,
  channel: messages.channel,
  fromAddress: messages.fromAddress,
  to: messages.to,
  subject: messages.subject,
  status: messages.status,
  receivedAt: messages.receivedAt,
  createdAt: messages.createdAt,
}

const listQuery = z.object({
  direction: z.enum(['inbound', 'outbound']).optional(),
  channel: z.enum(channels).optional(),
  threadId: z.string().refine(isUuid, 'Invalid threadId').optional(),
  receivedSince: z.iso
    .datetime({ offset: true, precision: 3 })
    .transform((value) => new Date(value))
    .pipe(
      z.date().min(new Date('0001-01-01T00:00:00.000Z')).max(new Date('9999-12-31T23:59:59.999Z'))
    )
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z
    .string()
    .transform((value) => Buffer.from(value, 'base64url').toString().split('|'))
    .pipe(z.tuple([z.iso.datetime({ precision: 3 }), z.uuid()]))
    .optional(),
})

export function messageListQuery(mailboxId: string, query: z.output<typeof listQuery>) {
  return db
    .select(messageSummary)
    .from(messages)
    .where(
      and(
        eq(messages.mailboxId, mailboxId),
        query.direction ? eq(messages.direction, query.direction) : undefined,
        query.channel ? eq(messages.channel, query.channel) : undefined,
        query.threadId ? eq(messages.threadId, query.threadId) : undefined,
        query.receivedSince ? gte(messages.receivedAt, query.receivedSince) : undefined,
        query.cursor
          ? sql`(${messages.createdAt}, ${messages.id}) < (${query.cursor[0]}::timestamptz, ${query.cursor[1]}::uuid)`
          : undefined
      )
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(query.limit + 1)
}

mailboxRoutes.get('/:mailboxId/messages', async (c) => {
  const mailbox = await requireMailboxAccess(c.get('principal'), c.req.param('mailboxId'), 'read')
  const query = parse(listQuery, c.req.query())
  const rows = await messageListQuery(mailbox.id, query)
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return c.json({
    messages: page,
    nextCursor:
      rows.length > query.limit && last
        ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url')
        : null,
  })
})

mailboxRoutes.get('/:mailboxId/messages/:messageId', async (c) => {
  const mailbox = await requireMailboxAccess(c.get('principal'), c.req.param('mailboxId'), 'read')
  return c.json(
    await messageView(mailbox.id, c.req.param('messageId'), c.req.query('view') !== 'metadata')
  )
})

mailboxRoutes.post('/:mailboxId/messages', sendBodyLimit, async (c) => {
  const idempotencyKey = sendRequest(c.get('principal'), c.req.header('idempotency-key'))
  const mailbox = await requireMailboxAccess(c.get('principal'), c.req.param('mailboxId'), 'send')
  const draft = composeDraft(parse(composeRequest, await jsonBody(c.req)))
  const { messageId, created } = await sendMessage({
    mailboxId: mailbox.id,
    idempotencyKey,
    draft,
  })
  return c.json(await messageView(mailbox.id, messageId), created ? 201 : 200)
})

mailboxRoutes.post('/:mailboxId/messages/:messageId/forwards', sendBodyLimit, async (c) => {
  const idempotencyKey = sendRequest(c.get('principal'), c.req.header('idempotency-key'))
  const mailbox = await requireMailboxAccess(c.get('principal'), c.req.param('mailboxId'), 'send')
  await requireMailboxAccess(c.get('principal'), mailbox.id, 'read')
  const original = await findMessage(mailbox.id, c.req.param('messageId'))
  const { to } = parse(forwardRequest, await jsonBody(c.req))
  const draft = await forwardDraft(original, to)
  const { messageId, created } = await sendMessage({ mailboxId: mailbox.id, idempotencyKey, draft })
  return c.json(await messageView(mailbox.id, messageId, false), created ? 201 : 200)
})

mailboxRoutes.post('/:mailboxId/messages/:messageId/replies', sendBodyLimit, async (c) => {
  const idempotencyKey = sendRequest(c.get('principal'), c.req.header('idempotency-key'))
  const mailbox = await requireMailboxAccess(c.get('principal'), c.req.param('mailboxId'), 'send')
  await requireMailboxAccess(c.get('principal'), mailbox.id, 'read')
  const parent = await findMessage(mailbox.id, c.req.param('messageId'))
  const draft = replyDraft(parent, parse(replyRequest[parent.channel], await jsonBody(c.req)))
  const { messageId, created } = await sendMessage({
    mailboxId: mailbox.id,
    idempotencyKey,
    draft,
    parent,
  })
  return c.json(await messageView(mailbox.id, messageId), created ? 201 : 200)
})

mailboxRoutes.get('/:mailboxId/messages/:messageId/attachments/:attachmentId', async (c) => {
  const mailbox = await requireMailboxAccess(c.get('principal'), c.req.param('mailboxId'), 'read')
  const messageId = c.req.param('messageId')
  const attachmentId = c.req.param('attachmentId')
  if (!isUuid(messageId) || !isUuid(attachmentId)) throw notFound('Attachment')
  const [file] = await db
    .select()
    .from(attachments)
    .where(
      and(
        eq(attachments.id, attachmentId),
        eq(attachments.messageId, messageId),
        eq(attachments.mailboxId, mailbox.id)
      )
    )
  if (!file) throw notFound('Attachment')
  const expiresAt = new Date(Date.now() + DOWNLOAD_SECONDS * 1000)
  const url = await attachmentStore.url(file.storageKey, file, DOWNLOAD_SECONDS)
  return c.json({ url, expiresAt })
})
