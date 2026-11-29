import { createHash, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { db } from './db/client.ts'
import { attachments, endpoints, messages, outboundRequests, sendAttempts } from './db/schema.ts'
import { sesWireId } from './mail.ts'
import { attachmentStore } from './storage.ts'
import { createEmailThread, lockEmailMailbox, recordSesWireId } from './threads.ts'
import { type Transport, type TransportResult, transportFor } from './transport.ts'

type Message = typeof messages.$inferSelect

const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
const TRANSPORT_TIMEOUT_MS = 10_000
const oneLine = /^[^\r\n]*$/

const emailAddress = z
  .email()
  .max(320)
  .transform((address) => address.toLowerCase())
const MAX_BODY_CHARACTERS = 1_000_000
const text = z.string().min(1).max(MAX_BODY_CHARACTERS)

const attachment = z
  .strictObject({
    filename: z.string().min(1).max(255).regex(oneLine),
    contentType: z
      .string()
      .max(255)
      .regex(/^[\w.+-]+\/[\w.+-]+$/),
    content: z.base64(),
  })
  .transform(({ filename, contentType, content }) => ({
    filename,
    contentType,
    bytes: Buffer.from(content, 'base64'),
  }))

const attachmentList = z
  .array(attachment)
  .max(20)
  .refine(
    (files) => files.reduce((total, file) => total + file.bytes.length, 0) < MAX_ATTACHMENT_BYTES,
    {
      message: 'Attachments must total less than 4 MB',
      when: (payload) => payload.issues.length === 0,
    }
  )
  .optional()

const emailCompose = z.strictObject({
  channel: z.literal('email'),
  to: z.array(emailAddress).length(1),
  cc: z.array(emailAddress).max(0).optional(),
  bcc: z.array(emailAddress).max(0).optional(),
  subject: z.string().min(1).max(998).regex(oneLine),
  text,
  html: text.optional(),
  attachments: attachmentList,
})

export const composeRequest = emailCompose
export const forwardRequest = z.strictObject({ to: emailAddress })
export const replyRequest = {
  email: z.strictObject({ text, html: text.optional(), attachments: attachmentList }),
}

export type Draft = {
  channel: 'email'
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string | null
  text: string
  html: string | null
  forwardedFrom?: string
  attachments: (
    | { filename: string; contentType: string; bytes: Buffer }
    | Pick<
        typeof attachments.$inferSelect,
        'filename' | 'contentType' | 'storageKey' | 'size' | 'sha256' | 'contentId' | 'inline'
      >
  )[]
}

export function composeDraft(input: z.output<typeof composeRequest>): Draft {
  return {
    ...input,
    cc: input.cc ?? [],
    bcc: input.bcc ?? [],
    html: input.html ?? null,
    attachments: input.attachments ?? [],
  }
}

export function replyDraft(
  parent: Message,
  input: { text: string; html?: string; attachments?: Draft['attachments'] }
): Draft {
  const subject = parent.subject ?? ''
  const inboundReplyTo = parent.channel === 'email' ? parent.replyTo : null
  if (parent.direction === 'inbound' && inboundReplyTo?.length === 0)
    throw new HTTPException(422, { message: 'invalid_reply_to' })
  return {
    channel: parent.channel,
    to: parent.direction === 'inbound' ? (inboundReplyTo ?? [parent.fromAddress]) : parent.to,
    cc: [],
    bcc: [],
    subject:
      parent.channel === 'email'
        ? /^re:/i.test(subject)
          ? subject
          : `Re: ${subject}`.trim()
        : null,
    text: input.text,
    html: input.html ?? null,
    attachments: input.attachments ?? [],
  }
}

export async function forwardDraft(original: Message, recipient: string): Promise<Draft> {
  if (original.direction !== 'inbound' || original.channel !== 'email')
    throw new HTTPException(422, { message: 'only_inbound_email_can_be_forwarded' })
  const files = await db
    .select()
    .from(attachments)
    .where(
      and(eq(attachments.mailboxId, original.mailboxId), eq(attachments.messageId, original.id))
    )
    .orderBy(attachments.id)
  const subject = original.subject || '(no subject)'
  const headers = [
    `From: ${original.fromAddress}`,
    `To: ${original.to.join(', ')}`,
    ...(original.cc.length ? [`Cc: ${original.cc.join(', ')}`] : []),
    ...(original.replyTo?.length ? [`Reply-To: ${original.replyTo.join(', ')}`] : []),
    `Date: ${(original.receivedAt ?? original.createdAt).toISOString()}`,
    `Subject: ${subject}`,
  ].join('\n')
  const escaped = headers.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return {
    forwardedFrom: original.id,
    channel: 'email',
    to: [recipient],
    cc: [],
    bcc: [],
    subject: `Fwd: ${subject}`.replace(/[\r\n]+/g, ' ').slice(0, 998),
    text: `${headers}\n\n${original.text}`,
    html: original.html ? `<pre>${escaped}</pre>${original.html}` : null,
    attachments: files,
  }
}

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

export async function sendMessage({
  mailboxId,
  idempotencyKey,
  draft,
  parent,
  stage = process.env.STAGE ?? 'local',
}: {
  mailboxId: string
  idempotencyKey: string
  draft: Draft
  parent?: Message
  stage?: string
}) {
  if (!transportFor(stage)) throw new HTTPException(503, { message: 'transport_unavailable' })
  if (draft.to.length + draft.cc.length + draft.bcc.length !== 1)
    throw new HTTPException(422, { message: 'one_recipient_required' })
  const files = draft.attachments.map((file) => {
    if (!('bytes' in file)) return { ...file, bytes: undefined }
    const hash = sha256(file.bytes)
    return {
      ...file,
      size: file.bytes.length,
      contentId: null,
      inline: false,
      sha256: hash,
      storageKey: `attachments/${mailboxId}/${hash}`,
    }
  })
  const contentHash = sha256(
    JSON.stringify({
      channel: draft.channel,
      to: draft.to,
      cc: draft.cc,
      bcc: draft.bcc,
      subject: draft.subject,
      text: draft.text,
      html: draft.html,
      parentId: parent?.id ?? null,
      forwardedFrom: draft.forwardedFrom,
      attachments: files.map(({ filename, contentType, sha256 }) => ({
        filename,
        contentType,
        sha256,
      })),
    })
  )
  const request = and(
    eq(outboundRequests.mailboxId, mailboxId),
    eq(outboundRequests.idempotencyKey, idempotencyKey)
  )
  const replay = (existing: typeof outboundRequests.$inferSelect) => {
    if (existing.contentHash !== contentHash) {
      throw new HTTPException(409, { message: 'idempotency_key_reused' })
    }
    if (!existing.messageId) throw new Error('A committed outbound request has no message')
    return { messageId: existing.messageId, created: false }
  }

  const [committed] = await db.select().from(outboundRequests).where(request)
  if (committed) {
    const result = replay(committed)
    await dispatch(result.messageId, stage)
    return result
  }

  const [endpoint] = await db
    .select()
    .from(endpoints)
    .where(and(eq(endpoints.mailboxId, mailboxId), eq(endpoints.channel, draft.channel)))
  if (!endpoint) {
    throw new HTTPException(422, { message: `The mailbox has no ${draft.channel} endpoint` })
  }
  if (!transportFor(stage, endpoint.address))
    throw new HTTPException(503, { message: 'transport_unavailable' })
  for (const file of files) {
    if (file.bytes) await attachmentStore.put(file.storageKey, file.bytes)
  }

  const { messageId, created } = await db.transaction(async (tx) => {
    const [reserved] = await tx
      .insert(outboundRequests)
      .values({ mailboxId, idempotencyKey, contentHash })
      .onConflictDoNothing()
      .returning()
    if (!reserved) {
      const [existing] = await tx.select().from(outboundRequests).where(request).for('update')
      return replay(existing)
    }

    if (parent && draft.channel === 'email') {
      await lockEmailMailbox(tx, mailboxId)
      ;[parent] = await tx.select().from(messages).where(eq(messages.id, parent.id))
      if (parent.direction === 'outbound') {
        const [attempt] = await tx
          .select()
          .from(sendAttempts)
          .where(eq(sendAttempts.messageId, parent.id))
        if (
          attempt?.transport === 'ses' ||
          (!attempt && transportFor(stage, parent.fromAddress)?.name === 'ses')
        ) {
          if (!attempt?.providerMessageId)
            throw new HTTPException(409, { message: 'parent_ses_id_unconfirmed' })
          parent.wireMessageId = sesWireId(attempt.providerMessageId)
        }
      }
    }
    const threadId = parent
      ? parent.threadId
      : await createEmailThread(tx, mailboxId, Boolean(draft.forwardedFrom))
    const email = draft.channel === 'email'
    const [message] = await tx
      .insert(messages)
      .values({
        mailboxId,
        threadId,
        endpointId: endpoint.id,
        direction: 'outbound',
        channel: draft.channel,
        parentId: parent?.id,
        fromAddress: endpoint.address,
        to: draft.to,
        cc: draft.cc,
        bcc: draft.bcc,
        subject: draft.subject,
        text: draft.text,
        html: draft.html,
        wireMessageId:
          email && transportFor(stage, endpoint.address)?.name !== 'ses'
            ? `<${randomUUID()}@${endpoint.address.split('@')[1]}>`
            : null,
        inReplyTo: email ? parent?.wireMessageId : null,
        references:
          email && parent?.wireMessageId ? [...parent.references, parent.wireMessageId] : [],
        status: 'queued',
      })
      .returning({ id: messages.id })
    if (files.length) {
      await tx.insert(attachments).values(
        files.map((file) => ({
          messageId: message.id,
          mailboxId,
          filename: file.filename,
          contentType: file.contentType,
          size: file.size,
          contentId: file.contentId,
          inline: file.inline,
          sha256: file.sha256,
          storageKey: file.storageKey,
        }))
      )
    }
    await tx.update(outboundRequests).set({ messageId: message.id }).where(request)
    return { messageId: message.id, created: true }
  })

  await dispatch(messageId, stage)
  return { messageId, created }
}

async function dispatch(messageId: string, stage: string) {
  const claim = await db.transaction(async (tx) => {
    const [queued] = await tx
      .select({ endpointId: messages.endpointId })
      .from(messages)
      .where(eq(messages.id, messageId))
    const [assigned] = queued?.endpointId
      ? await tx
          .select({ id: endpoints.id, mailboxId: endpoints.mailboxId, address: endpoints.address })
          .from(endpoints)
          .where(and(eq(endpoints.id, queued.endpointId), eq(endpoints.channel, 'email')))
          .for('share')
      : []
    const [message] = await tx
      .select()
      .from(messages)
      .where(eq(messages.id, messageId))
      .for('update')
    const [earlier] = await tx
      .select({ id: sendAttempts.id })
      .from(sendAttempts)
      .where(eq(sendAttempts.messageId, messageId))
      .limit(1)
    if (earlier) return undefined
    const transport = transportFor(stage, message.fromAddress)
    if (!transport) throw new HTTPException(503, { message: 'transport_unavailable' })
    if (
      !assigned ||
      assigned.id !== message.endpointId ||
      assigned.mailboxId !== message.mailboxId ||
      assigned.address !== message.fromAddress
    )
      throw new HTTPException(503, { message: 'transport_unavailable' })
    const files = await tx.select().from(attachments).where(eq(attachments.messageId, messageId))
    const [attempt] = await tx
      .insert(sendAttempts)
      .values({ messageId, transport: transport.name })
      .returning({ id: sendAttempts.id })
    return { attempt, transport, message: { ...message, attachments: files } }
  })
  if (!claim) return

  const result = await sendWithTimeout(claim.transport, claim.message)
  await db.transaction(async (tx) => {
    const [settled] = await tx
      .update(sendAttempts)
      .set({
        status: result.status,
        providerMessageId: result.providerMessageId ?? null,
        errorCode: result.errorCode ?? null,
        settledAt: new Date(),
      })
      .where(and(eq(sendAttempts.id, claim.attempt.id), eq(sendAttempts.status, 'pending')))
      .returning({ id: sendAttempts.id })
    if (settled) {
      if (claim.transport.name === 'ses' && result.providerMessageId)
        await recordSesWireId(tx, messageId, result.providerMessageId)
      await tx
        .update(messages)
        .set({ status: result.status })
        .where(and(eq(messages.id, messageId), eq(messages.status, 'queued')))
    }
  })
}

async function sendWithTimeout(
  transport: Transport,
  message: Parameters<Transport['send']>[0]
): Promise<TransportResult> {
  if (transport.name === 'ses')
    return transport.send(message, AbortSignal.timeout(TRANSPORT_TIMEOUT_MS))
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<TransportResult>((resolve) => {
    timer = setTimeout(
      () => resolve({ status: 'uncertain', errorCode: 'transport_timeout' }),
      TRANSPORT_TIMEOUT_MS
    )
  })
  try {
    return await Promise.race([transport.send(message), timeout])
  } catch (error) {
    console.error('Transport send failed', {
      transport: transport.name,
      messageId: message.id,
      name: error instanceof Error ? error.name : typeof error,
    })
    return { status: 'uncertain', errorCode: 'transport_error' }
  } finally {
    clearTimeout(timer)
  }
}
