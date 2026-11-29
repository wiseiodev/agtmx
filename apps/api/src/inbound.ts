import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { db } from './db/client.ts'
import {
  attachments,
  deliveryEvents,
  type deliveryEventTypes,
  endpoints,
  messageStatuses,
  messages,
  sendAttempts,
} from './db/schema.ts'
import { inboundEmailThread, recordSesWireId } from './threads.ts'

export type InboundEvent = {
  channel: 'email'
  recipient: string
  providerReceiptId: string
  from: string
  replyTo?: string[]
  to?: string[]
  cc?: string[]
  subject?: string
  text: string
  html?: string
  wireMessageId?: string
  inReplyTo?: string
  references?: string[]
  attachments?: Pick<
    typeof attachments.$inferInsert,
    'filename' | 'contentType' | 'size' | 'sha256' | 'storageKey' | 'contentId' | 'inline'
  >[]
  emailReceipt?: typeof messages.$inferInsert.emailReceipt
  providerRouting?: {
    recoveryMailboxId?: string
    requiredMailboxId?: string
    receiptAddress?: string
  }
  receivedAt: Date
}

export type DeliveryEvent = {
  transport?: 'ses'
  messagingId?: string
  providerEventId: string
  providerMessageId: string
  type: (typeof deliveryEventTypes)[number]
  occurredAt: Date
}

function emailRoutes(recipient: string) {
  const address = recipient.toLowerCase()
  const [local, domain] = address.split('@')
  return [address, `${local.split('+')[0]}@${domain}`]
}

export async function emailTargets(recipients: string[]) {
  const addresses = [...new Set(recipients.map((value) => value.toLowerCase()))]
  if (!addresses.length) return []
  const found = await db
    .select({ id: endpoints.id, address: endpoints.address, mailboxId: endpoints.mailboxId })
    .from(endpoints)
    .where(
      and(
        eq(endpoints.channel, 'email'),
        inArray(endpoints.address, addresses.flatMap(emailRoutes))
      )
    )
  const targets = new Map<string, { mailboxId: string; recipients: string[] }>()
  for (const address of addresses) {
    const endpoint = emailRoutes(address)
      .map((candidate) => found.find((row) => row.address === candidate))
      .find(Boolean)
    if (!endpoint) continue
    const target = targets.get(endpoint.id) ?? { mailboxId: endpoint.mailboxId, recipients: [] }
    target.recipients.push(address)
    targets.set(endpoint.id, target)
  }
  return [...targets.values()]
}

export async function recordInbound(event: InboundEvent) {
  return db.transaction(async (tx) => {
    const candidates = emailRoutes(event.recipient)
    const receiptAddress = event.providerRouting?.receiptAddress ?? candidates[0]
    const found = await tx
      .select({
        id: endpoints.id,
        address: endpoints.address,
        mailboxId: endpoints.mailboxId,
        existedAtReceipt: sql<boolean>`${endpoints.createdAt} <= ${event.receivedAt.toISOString()}::timestamptz`,
      })
      .from(endpoints)
      .where(and(eq(endpoints.channel, event.channel), inArray(endpoints.address, candidates)))
      .for('no key update')
    const endpoint = candidates
      .map((address) => found.find((row) => row.address === address))
      .find(Boolean)
    const [existing] = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.channel, event.channel),
          or(
            eq(messages.receiptAddress, receiptAddress),
            endpoint ? eq(messages.mailboxId, endpoint.mailboxId) : undefined
          ),
          eq(messages.providerReceiptId, event.providerReceiptId)
        )
      )
    if (existing) return { message: existing, created: false }
    if (
      !endpoint ||
      (event.providerRouting?.requiredMailboxId &&
        endpoint.mailboxId !== event.providerRouting.requiredMailboxId)
    )
      return undefined
    if (
      event.providerRouting &&
      (event.providerRouting.recoveryMailboxId
        ? endpoint.mailboxId !== event.providerRouting.recoveryMailboxId
        : !endpoint.existedAtReceipt)
    )
      throw new Error('Verify the original mailbox before replay')

    const thread = await inboundEmailThread(
      tx,
      endpoint.mailboxId,
      event.inReplyTo,
      event.references
    )
    const [message] = await tx
      .insert(messages)
      .values({
        mailboxId: endpoint.mailboxId,
        ...thread,
        endpointId: endpoint.id,
        direction: 'inbound',
        channel: event.channel,
        fromAddress: event.from,
        replyTo: event.replyTo,
        to: event.to ?? [event.recipient],
        cc: event.cc ?? [],
        subject: event.subject ?? null,
        text: event.text,
        html: event.html ?? null,
        wireMessageId: event.wireMessageId ?? null,
        inReplyTo: event.inReplyTo ?? null,
        references: event.references ?? [],
        emailReceipt: event.emailReceipt,
        receiptAddress,
        providerReceiptId: event.providerReceiptId,
        status: 'delivered',
        receivedAt: event.receivedAt,
      })
      .onConflictDoNothing()
      .returning()
    if (!message) throw new Error('An inbound receipt conflicted while its endpoint was locked')
    if (event.attachments?.length) {
      await tx.insert(attachments).values(
        event.attachments.map((file) => ({
          ...file,
          messageId: message.id,
          mailboxId: endpoint.mailboxId,
        }))
      )
    }
    return { message, created: true }
  })
}

const RANK = {
  queued: 0,
  uncertain: 0,
  accepted: 1,
  delivered: 2,
  rejected: 2,
} satisfies Record<(typeof messageStatuses)[number], number>

export async function applyDeliveryEvent(event: DeliveryEvent) {
  return db.transaction(async (tx) => {
    const [attempt] = await tx
      .select({
        messageId: sendAttempts.messageId,
        providerMessageId: sendAttempts.providerMessageId,
      })
      .from(sendAttempts)
      .where(
        event.messagingId
          ? and(
              eq(sendAttempts.messageId, event.messagingId),
              eq(sendAttempts.transport, event.transport ?? 'ses')
            )
          : and(
              eq(sendAttempts.providerMessageId, event.providerMessageId),
              event.transport ? eq(sendAttempts.transport, event.transport) : undefined
            )
      )
      .limit(1)
      .for('update')
    if (
      !attempt ||
      (attempt.providerMessageId && attempt.providerMessageId !== event.providerMessageId)
    )
      return 'unknown_message' as const
    const [recorded] = await tx
      .insert(deliveryEvents)
      .values({
        messageId: attempt.messageId,
        providerEventId: event.providerEventId,
        type: event.type,
        occurredAt: event.occurredAt,
      })
      .onConflictDoNothing()
      .returning({ id: deliveryEvents.id })
    if (!recorded) return 'duplicate' as const
    if (event.messagingId) {
      await tx
        .update(sendAttempts)
        .set({
          providerMessageId: event.providerMessageId,
          status: 'accepted',
          settledAt: event.occurredAt,
          errorCode: null,
        })
        .where(
          and(
            eq(sendAttempts.messageId, attempt.messageId),
            inArray(sendAttempts.status, ['pending', 'uncertain'])
          )
        )
      await recordSesWireId(tx, attempt.messageId, event.providerMessageId)
    }
    await tx
      .update(messages)
      .set({ status: event.type })
      .where(
        and(
          eq(messages.id, attempt.messageId),
          inArray(
            messages.status,
            messageStatuses.filter((status) => RANK[status] < RANK[event.type])
          )
        )
      )
    return 'recorded' as const
  })
}
