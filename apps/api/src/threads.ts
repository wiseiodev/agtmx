import { and, eq, inArray, or, sql } from 'drizzle-orm'
import type { Transaction } from './db/client.ts'
import { mailboxes, messages, threads } from './db/schema.ts'
import { sesWireId } from './mail.ts'

export async function createEmailThread(tx: Transaction, mailboxId: string, forwarded = false) {
  const [thread] = await tx
    .insert(threads)
    .values({ mailboxId, channel: 'email', forwarded })
    .returning({ id: threads.id })
  return thread.id
}

export async function inboundEmailThread(
  tx: Transaction,
  mailboxId: string,
  inReplyTo?: string,
  references?: string[]
) {
  await lockEmailMailbox(tx, mailboxId)
  const { parent } = await emailParent(tx, mailboxId, inReplyTo, references)
  return {
    parentId: parent?.id,
    threadId: parent?.threadId ?? (await createEmailThread(tx, mailboxId)),
  }
}

export async function lockEmailMailbox(tx: Transaction, mailboxId: string) {
  await tx
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(eq(mailboxes.id, mailboxId))
    .for('no key update')
}

async function emailParent(
  tx: Transaction,
  mailboxId: string,
  inReplyTo?: string | null,
  references: string[] = []
) {
  const wanted = [inReplyTo, ...references.toReversed()].filter((id): id is string => Boolean(id))
  const missing: string[] = []
  if (!wanted.length) return { parent: undefined, missing }
  const known = await tx
    .select({ id: messages.id, threadId: messages.threadId, wire: messages.wireMessageId })
    .from(messages)
    .where(and(eq(messages.mailboxId, mailboxId), inArray(messages.wireMessageId, wanted)))
  for (const id of wanted) {
    const matches = known.filter((row) => row.wire === id)
    if (matches.length === 1) return { parent: matches[0], missing }
    if (!matches.length) missing.push(id)
  }
  return { parent: undefined, missing }
}

export async function recordSesWireId(tx: Transaction, messageId: string, providerId: string) {
  const [original] = await tx
    .select({ mailboxId: messages.mailboxId })
    .from(messages)
    .where(eq(messages.id, messageId))
  await lockEmailMailbox(tx, original.mailboxId)
  const wire = sesWireId(providerId)
  const [changed] = await tx
    .update(messages)
    .set({ wireMessageId: wire })
    .where(and(eq(messages.id, messageId), sql`${messages.wireMessageId} is distinct from ${wire}`))
    .returning({ id: messages.id })
  if (!changed) return
  const replies = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.mailboxId, original.mailboxId),
        eq(messages.direction, 'inbound'),
        or(eq(messages.inReplyTo, wire), sql`${wire} = any(${messages.references})`)
      )
    )
    .orderBy(messages.id)
  for (const { id } of replies) {
    // An earlier match in this batch can already have moved this reply.
    const [reply] = await tx
      .select({
        id: messages.id,
        threadId: messages.threadId,
        inReplyTo: messages.inReplyTo,
        references: messages.references,
      })
      .from(messages)
      .where(eq(messages.id, id))
    const { parent } = await emailParent(tx, original.mailboxId, reply.inReplyTo, reply.references)
    if (!parent) continue
    // Reject cycles when a late SES confirmation reconnects a conversation.
    await tx.execute(sql`with recursive descendants(id) as (
      select ${reply.id}::uuid
      union
      select m.id from ${messages} m join descendants d on m.parent_id=d.id
      where m.mailbox_id=${original.mailboxId}
    ), corrected as (
      update ${messages} m
      set thread_id=${parent.threadId}::uuid,
        parent_id=case when m.id=${reply.id} then ${parent.id}::uuid else m.parent_id end
      from descendants d where m.id=d.id and not exists (select 1 from descendants where id=${parent.id})
      returning m.thread_id
    ) update ${threads} set forwarded=true
      where not forwarded and id in (select thread_id from corrected)
        and exists(select 1 from ${threads} parent where parent.id=${parent.threadId} and parent.forwarded)`)
  }
}
