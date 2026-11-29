import { sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

export const agtmx = pgSchema('agtmx')
const pgTable = agtmx.table
const id = () => uuid('id').primaryKey().defaultRandom()
const time = (name: string) => timestamp(name, { withTimezone: true })
const createdAt = () =>
  timestamp('created_at', { withTimezone: true, precision: 3 }).defaultNow().notNull()
const updatedAt = () =>
  time('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull()

export const user = pgTable('user', {
  id: id(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').default(false).notNull(),
  image: text('image'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

export const organization = pgTable('organization', {
  id: id(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  logo: text('logo'),
  metadata: text('metadata'),
  createdAt: createdAt(),
})

export const session = pgTable(
  'session',
  {
    id: id(),
    token: text('token').notNull().unique(),
    expiresAt: time('expires_at').notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    activeOrganizationId: uuid('active_organization_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('session_user_id_idx').on(t.userId)]
)

export const account = pgTable(
  'account',
  {
    id: id(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: time('access_token_expires_at'),
    refreshTokenExpiresAt: time('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('account_user_id_idx').on(t.userId)]
)

export const verification = pgTable(
  'verification',
  {
    id: id(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: time('expires_at').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('verification_identifier_idx').on(t.identifier)]
)

export const member = pgTable(
  'member',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    role: text('role').default('member').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('member_organization_id_user_id_key').on(t.organizationId, t.userId),
    index('member_user_id_idx').on(t.userId),
  ]
)

export const invitation = pgTable(
  'invitation',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role'),
    status: text('status').default('pending').notNull(),
    expiresAt: time('expires_at').notNull(),
    inviterId: uuid('inviter_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('invitation_organization_id_idx').on(t.organizationId),
    index('invitation_email_idx').on(t.email),
  ]
)

export const mailboxes = pgTable(
  'mailboxes',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organization.id),
    name: text('name').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('mailboxes_organization_id_idx').on(t.organizationId)]
)

export const endpoints = pgTable(
  'endpoints',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organization.id),
    mailboxId: uuid('mailbox_id')
      .notNull()
      .references(() => mailboxes.id),
    channel: text('channel', { enum: ['email'] }).notNull(),
    createdAt: createdAt(),
    address: text('address').notNull().unique(),
  },
  (t) => [
    unique('endpoints_mailbox_id_channel_key').on(t.mailboxId, t.channel),
    check('endpoints_channel_check', sql`${t.channel} = 'email'`),
  ]
)

export const agents = pgTable(
  'agents',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organization.id),
    name: text('name').notNull(),
    disabledAt: time('disabled_at'),
  },
  (t) => [index('agents_organization_id_idx').on(t.organizationId)]
)

export const agentTokens = pgTable(
  'agent_tokens',
  {
    id: id(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id),
    tokenHash: text('token_hash').notNull().unique(),
    prefix: text('prefix').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => user.id),
    createdAt: createdAt(),
    revokedAt: time('revoked_at'),
  },
  (t) => [index('agent_tokens_agent_id_idx').on(t.agentId)]
)

export const mailboxGrants = pgTable(
  'mailbox_grants',
  {
    id: id(),
    mailboxId: uuid('mailbox_id')
      .notNull()
      .references(() => mailboxes.id),
    agentId: uuid('agent_id').references(() => agents.id),
    userId: uuid('user_id').references(() => user.id),
    permission: text('permission', { enum: ['read', 'send'] }).notNull(),
    grantedBy: uuid('granted_by')
      .notNull()
      .references(() => user.id),
    grantedAt: time('granted_at').defaultNow().notNull(),
    revokedBy: uuid('revoked_by').references(() => user.id),
    revokedAt: time('revoked_at'),
  },
  (t) => [
    check('mailbox_grants_permission_check', sql`${t.permission} in ('read', 'send')`),
    check(
      'mailbox_grants_one_principal_check',
      sql`(${t.agentId} is null) <> (${t.userId} is null)`
    ),
    uniqueIndex('mailbox_grants_active_agent_key')
      .on(t.mailboxId, t.agentId, t.permission)
      .where(sql`${t.revokedAt} is null`),
    uniqueIndex('mailbox_grants_active_user_key')
      .on(t.mailboxId, t.userId, t.permission)
      .where(sql`${t.revokedAt} is null`),
    index('mailbox_grants_agent_id_idx').on(t.agentId),
    index('mailbox_grants_user_id_idx').on(t.userId),
  ]
)

export const auditEvents = pgTable(
  'audit_events',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organization.id),
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => user.id),
    action: text('action').notNull(),
    mailboxId: uuid('mailbox_id').references(() => mailboxes.id),
    agentId: uuid('agent_id').references(() => agents.id),
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('audit_events_organization_id_idx').on(t.organizationId)]
)

export const channels = ['email'] as const
export const messageStatuses = ['queued', 'accepted', 'delivered', 'rejected', 'uncertain'] as const
export const attemptStatuses = ['pending', 'accepted', 'rejected', 'uncertain'] as const
export const deliveryEventTypes = ['accepted', 'delivered', 'rejected'] as const

export const threads = pgTable(
  'threads',
  {
    id: id(),
    mailboxId: uuid('mailbox_id')
      .notNull()
      .references(() => mailboxes.id),
    channel: text('channel', { enum: channels }).notNull(),
    forwarded: boolean('forwarded').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [check('threads_channel_check', sql`${t.channel} = 'email'`)]
)

export const messages = pgTable(
  'messages',
  {
    id: id(),
    mailboxId: uuid('mailbox_id')
      .notNull()
      .references(() => mailboxes.id),
    threadId: uuid('thread_id')
      .notNull()
      .references(() => threads.id),
    endpointId: uuid('endpoint_id').references(() => endpoints.id, { onDelete: 'set null' }),
    direction: text('direction', { enum: ['inbound', 'outbound'] }).notNull(),
    channel: text('channel', { enum: channels }).notNull(),
    parentId: uuid('parent_id').references((): AnyPgColumn => messages.id),
    fromAddress: text('from_address').notNull(),
    replyTo: text('reply_to').array(),
    to: jsonb('to').$type<string[]>().notNull(),
    cc: jsonb('cc').$type<string[]>().notNull().default([]),
    bcc: jsonb('bcc').$type<string[]>().notNull().default([]),
    subject: text('subject'),
    text: text('text').notNull(),
    html: text('html'),
    wireMessageId: text('wire_message_id'),
    inReplyTo: text('in_reply_to'),
    references: text('references').array().notNull().default([]),
    emailReceipt: jsonb('email_receipt').$type<{
      fromName?: string | null
      recipients?: string[]
      spam: string | null
      spf?: string | null
      spfDomain?: string | null
      dkim?: string | null
      dkimDomains?: string[] | null
      dmarc: string | null
      dmarcDomain?: string | null
      automationHeaders: Partial<
        Record<'auto-submitted' | 'x-auto-response-suppress' | 'precedence', string[]>
      >
    }>(),
    receiptAddress: text('receipt_address'),
    providerReceiptId: text('provider_receipt_id'),
    status: text('status', { enum: messageStatuses }).notNull(),
    receivedAt: time('received_at'),
    createdAt: createdAt(),
  },
  (t) => [
    check('messages_direction_check', sql`${t.direction} in ('inbound', 'outbound')`),
    check('messages_channel_check', sql`${t.channel} = 'email'`),
    check(
      'messages_status_check',
      sql`${t.status} in ('queued', 'accepted', 'delivered', 'rejected', 'uncertain')`
    ),
    uniqueIndex('messages_receipt_address_provider_receipt_id_key')
      .on(t.receiptAddress, t.providerReceiptId)
      .where(sql`${t.providerReceiptId} is not null`),
    index('messages_mailbox_id_direction_id_idx').on(
      t.mailboxId,
      t.direction,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst()
    ),
    index('messages_mailbox_id_id_idx').on(
      t.mailboxId,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst()
    ),
    index('messages_mailbox_id_received_at_idx').on(t.mailboxId, t.receivedAt),
    index('messages_mailbox_id_wire_message_id_idx').on(t.mailboxId, t.wireMessageId),
    index('messages_thread_mailbox_id_idx').on(
      t.threadId,
      t.mailboxId,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst()
    ),
  ]
)

export const attachments = pgTable(
  'attachments',
  {
    id: id(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id),
    mailboxId: uuid('mailbox_id')
      .notNull()
      .references(() => mailboxes.id),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    storageKey: text('storage_key').notNull(),
    contentId: text('content_id'),
    inline: boolean('inline').default(false).notNull(),
  },
  (t) => [index('attachments_message_id_idx').on(t.messageId)]
)

export const outboundRequests = pgTable(
  'outbound_requests',
  {
    mailboxId: uuid('mailbox_id')
      .notNull()
      .references(() => mailboxes.id),
    idempotencyKey: text('idempotency_key').notNull(),
    contentHash: text('content_hash').notNull(),
    messageId: uuid('message_id').references(() => messages.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.mailboxId, t.idempotencyKey] })]
)

export const sendAttempts = pgTable(
  'send_attempts',
  {
    id: id(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id),
    transport: text('transport', { enum: ['synthetic', 'ses'] }).notNull(),
    status: text('status', { enum: attemptStatuses }).notNull().default('pending'),
    providerMessageId: text('provider_message_id'),
    errorCode: text('error_code'),
    attemptedAt: time('attempted_at').defaultNow().notNull(),
    settledAt: time('settled_at'),
  },
  (t) => [
    check(
      'send_attempts_status_check',
      sql`${t.status} in ('pending', 'accepted', 'rejected', 'uncertain')`
    ),
    index('send_attempts_message_id_idx').on(t.messageId),
    index('send_attempts_provider_message_id_idx').on(t.providerMessageId),
  ]
)

export const deliveryEvents = pgTable(
  'delivery_events',
  {
    id: id(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id),
    providerEventId: text('provider_event_id').notNull().unique(),
    type: text('type', { enum: deliveryEventTypes }).notNull(),
    occurredAt: time('occurred_at').notNull(),
    receivedAt: time('received_at').defaultNow().notNull(),
  },
  (t) => [
    check('delivery_events_type_check', sql`${t.type} in ('accepted', 'delivered', 'rejected')`),
    index('delivery_events_message_id_idx').on(t.messageId),
  ]
)
