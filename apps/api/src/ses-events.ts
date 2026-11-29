import { createHash } from 'node:crypto'
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { SESClient, SendBounceCommand } from '@aws-sdk/client-ses'
import { and, eq, inArray } from 'drizzle-orm'
import emailAddresses from 'email-addresses'
import PostalMime, { type Address } from 'postal-mime'
import { z } from 'zod'
import { config } from '../../../messaging.config.ts'
import { db } from './db/client.ts'
import { messages } from './db/schema.ts'
import { applyDeliveryEvent, emailTargets, recordInbound } from './inbound.ts'
import { attachmentName } from './mail.ts'
import { attachmentStore } from './storage.ts'

const s3 = new S3Client({})
const ses = new SESClient({ maxAttempts: 6 })
const BOUNCE_WINDOW_MS = 24 * 60 * 60 * 1000

const address = z.string().min(1).max(254)
const addresses = z.array(address).max(50)
const replyAddress = z
  .email({ pattern: z.regexes.html5Email })
  .max(254)
  .refine((value) => {
    const local = value.slice(0, value.indexOf('@'))
    return (
      local.length <= 64 && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..')
    )
  })
function localPartText(node: emailAddresses.ASTNode): string {
  if (node.name === 'cfws' || node.name === 'dquote') return ''
  if (node.name === 'quoted-pair') return node.semantic
  if (!node.children.length) return node.tokens
  return node.children.map(localPartText).join('')
}

function parseReplyHeader(value: string) {
  if (value.length > 64 * 1024) return []
  try {
    const list = emailAddresses.parseReplyTo({ input: value, rfc6532: true, rejectTLD: true })
    const mailboxes = list?.flatMap((entry) => (entry.type === 'group' ? entry.addresses : [entry]))
    if (
      !mailboxes ||
      mailboxes.some((mailbox) => localPartText(mailbox.parts.local) !== mailbox.local)
    )
      return []
    return z
      .array(replyAddress)
      .max(50)
      .catch([])
      .parse(mailboxes.map((mailbox) => mailbox.address))
  } catch {
    return []
  }
}

const ids = (value?: string) => value?.match(/<[!-;=?-~]{1,983}>/g) ?? []
const unpack = (values?: Address[]) =>
  (values ?? []).flatMap((value) =>
    value.group ? value.group.map((entry) => entry.address) : [value.address]
  )

// SES prepends Authentication-Results and then X-SES-RECEIPT above the sender's headers, and
// writes each DKIM and DMARC result on its own line. SMTP envelope values cannot hold a line
// break, so a sender cannot add a result line to that header.
function sesAuthentication(headerLines: { key: string; line: string }[]) {
  const end = headerLines.findIndex(({ key }) => key === 'x-ses-receipt')
  const header = headerLines.slice(0, end).find(({ key }) => key === 'authentication-results')
  const [first, ...results] = end > 0 && header ? header.line.split('\n') : []
  if (!first || !/^Authentication-Results: amazonses\.com;\s*$/i.test(first)) {
    return { dkimDomains: null, dmarcDomain: null }
  }
  const domains = (result: RegExp) =>
    results.flatMap((line) => line.match(result)?.[1].toLowerCase() ?? [])
  return {
    dkimDomains: [...new Set(domains(/^\s+dkim=pass header\.i=[^\s;@]*@([a-z0-9.-]+);?\s*$/i))],
    dmarcDomain: domains(/^\s+dmarc=\w+ header\.from=([a-z0-9.-]+);?\s*$/i)[0] ?? null,
  }
}

const verdict = z.object({ status: z.string() }).optional()
const receiptSchema = z.object({
  mail: z.object({
    messageId: z.string().regex(/^[\w-]+$/),
    timestamp: z.iso.datetime(),
    source: z.string().optional(),
  }),
  receipt: z.object({
    recipients: addresses,
    virusVerdict: z.object({ status: z.string() }),
    spfVerdict: verdict,
    dkimVerdict: verdict,
    dmarcVerdict: verdict,
    spamVerdict: verdict,
  }),
})

export async function receive(input: unknown, recoveryMailboxId?: string) {
  const { mail, receipt } = receiptSchema.parse(input)
  if (receipt.virusVerdict.status !== 'PASS' || receipt.spamVerdict?.status === 'FAIL') return []
  const served = receipt.recipients.filter((address) =>
    address.toLowerCase().endsWith(`@${config.mailDomain}`)
  )
  const routed = await emailTargets(served)
  const unassigned = [...new Set(served.map((value) => value.toLowerCase()))].filter(
    (address) => !routed.some((target) => target.recipients.includes(address))
  )
  const bounceUnknown = async () => {
    if (
      !unassigned.length ||
      !mail.source ||
      mail.source === '<>' ||
      receipt.spamVerdict?.status !== 'PASS' ||
      receipt.spfVerdict?.status !== 'PASS' ||
      Date.now() - Date.parse(mail.timestamp) >= BOUNCE_WINDOW_MS
    )
      return
    const stored = await db
      .select({ address: messages.receiptAddress, receipt: messages.emailReceipt })
      .from(messages)
      .where(
        and(
          inArray(messages.receiptAddress, unassigned),
          eq(messages.providerReceiptId, mail.messageId)
        )
      )
    const delivered = new Set(
      stored.flatMap((row) => [row.address, ...(row.receipt?.recipients ?? [])])
    )
    const unknown = unassigned.filter((address) => !delivered.has(address))
    if (!unknown.length) return
    await ses.send(
      new SendBounceCommand({
        OriginalMessageId: mail.messageId,
        BounceSender: `mailer-daemon@${config.mailDomain}`,
        Explanation: 'Unknown recipient.',
        BouncedRecipientInfoList: unknown.map((Recipient) => ({
          Recipient,
          BounceType: 'DoesNotExist',
        })),
      })
    )
  }
  if (!routed.length) {
    await bounceUnknown()
    return []
  }
  let raw: Uint8Array | undefined
  try {
    const object = await s3.send(
      new GetObjectCommand({ Bucket: process.env.MIME_BUCKET, Key: `mime/${mail.messageId}` })
    )
    raw = await object.Body?.transformToByteArray()
  } catch {
    throw new Error('Unable to read received MIME from storage')
  }
  if (!raw) throw new Error('Missing received MIME')
  const parsed = await PostalMime.parse(raw)
  const bounded = (value: string | undefined) =>
    value && value.length <= 254 && !value.includes('\0') ? value : undefined
  const from = bounded(parsed.from?.address) ?? bounded(mail.source) ?? ''
  const replyHeaders = parsed.headers.filter((header) => header.key.trimEnd() === 'reply-to')
  let replyTo: string[] | undefined
  if (replyHeaders.length === 1) replyTo = parseReplyHeader(replyHeaders[0].value)
  else if (replyHeaders.length > 1) replyTo = []
  const to = unpack(parsed.to)
    .filter((value) => bounded(value))
    .slice(0, 50)
  const cc = unpack(parsed.cc)
    .filter((value) => bounded(value))
    .slice(0, 50 - to.length)
  const wireId = ids(parsed.messageId)[0]
  const inReplyTo = ids(parsed.inReplyTo)[0]
  const references = ids(parsed.references)
  const files = []
  for (const part of parsed.attachments) {
    if (typeof part.content === 'string') throw new Error('Expected binary MIME attachment')
    const bytes = new Uint8Array(part.content)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const storageKey = `attachments/receipts/${mail.messageId}/${sha256}`
    await attachmentStore.put(storageKey, bytes)
    files.push({
      filename: attachmentName((part.filename ?? '').replace(/[\0\r\n]/g, '')),
      contentType: /^[\w.+-]+\/[\w.+-]+$/.test(part.mimeType)
        ? part.mimeType
        : 'application/octet-stream',
      contentId: part.contentId?.trim().match(/^<?([!-;=?-~]+)>?$/)?.[1],
      inline: part.disposition === 'inline' || part.related === true,
      size: bytes.length,
      sha256,
      storageKey,
    })
  }
  const automationHeaders: Record<string, string[]> = {}
  for (const { key, value } of parsed.headers) {
    if (key === 'auto-submitted' || key === 'x-auto-response-suppress' || key === 'precedence') {
      automationHeaders[key] ??= []
      automationHeaders[key].push(value.replaceAll('\0', ''))
    }
  }
  const content = {
    channel: 'email' as const,
    providerReceiptId: mail.messageId,
    from,
    replyTo,
    to,
    cc,
    subject: parsed.subject?.replaceAll('\0', '').slice(0, 998),
    text: parsed.text?.replaceAll('\0', '') ?? '',
    html: parsed.html?.replaceAll('\0', ''),
    receivedAt: new Date(mail.timestamp),
    wireMessageId: wireId,
    inReplyTo,
    references,
    attachments: files,
  }
  const verdicts = {
    fromName: bounded(parsed.from?.address)
      ? parsed.from?.name?.replaceAll('\0', '�') || null
      : null,
    spam: receipt.spamVerdict?.status ?? null,
    spf: receipt.spfVerdict?.status ?? null,
    spfDomain: mail.source?.match(/@([a-z0-9.-]+)$/i)?.[1].toLowerCase() ?? null,
    dkim: receipt.dkimVerdict?.status ?? null,
    dmarc: receipt.dmarcVerdict?.status ?? null,
    ...sesAuthentication(parsed.headerLines),
    automationHeaders,
  }
  const record = async (event: Parameters<typeof recordInbound>[0]) => {
    const result = await recordInbound(event)
    if (!result) throw new Error('No mailbox assigned to SES recipient')
    return result
  }
  const results = []
  for (const target of routed) {
    const [address] = target.recipients
    results.push(
      await record({
        ...content,
        providerRouting: {
          requiredMailboxId: target.mailboxId,
          recoveryMailboxId: target.mailboxId === recoveryMailboxId ? recoveryMailboxId : undefined,
          receiptAddress: address,
        },
        recipient: address,
        emailReceipt: { recipients: target.recipients, ...verdicts },
      })
    )
  }
  await bounceUnknown()
  return results
}

const notification = z.object({
  eventType: z.enum(['Send', 'Delivery', 'Bounce', 'Reject']),
  mail: z.object({
    messageId: z.string().min(1),
    tags: z.object({ messaging_id: z.tuple([z.uuid()]) }),
  }),
})

export async function handler(event: unknown) {
  const { Records, recoveryMailboxId } = z
    .object({
      recoveryMailboxId: z.uuid().optional(),
      Records: z.array(
        z.object({
          ses: z.unknown().optional(),
          Sns: z
            .object({ MessageId: z.string(), Timestamp: z.iso.datetime(), Message: z.string() })
            .optional(),
        })
      ),
    })
    .parse(event)
  for (const record of Records) {
    if (record.ses) await receive(record.ses, recoveryMailboxId)
    if (record.Sns) {
      const { eventType, mail } = notification.parse(JSON.parse(record.Sns.Message))
      const result = await applyDeliveryEvent({
        providerMessageId: mail.messageId,
        providerEventId: record.Sns.MessageId,
        messagingId: mail.tags.messaging_id[0],
        occurredAt: new Date(record.Sns.Timestamp),
        type:
          eventType === 'Send' ? 'accepted' : eventType === 'Delivery' ? 'delivered' : 'rejected',
      })
      if (result === 'unknown_message') throw new Error('Missing SES send attempt')
    }
  }
}
