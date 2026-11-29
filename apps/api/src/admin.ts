import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { isAdminRole, isUniqueViolation, isUuid, type Permission } from './access.ts'
import { auth, messagingOrigin } from './auth.ts'
import { db, type Transaction } from './db/client.ts'
import {
  agents,
  agentTokens,
  auditEvents,
  endpoints,
  invitation,
  mailboxes,
  mailboxGrants,
  member,
  organization,
  user,
} from './db/schema.ts'
import { isMailboxAddress } from './mail.ts'
import { createAgentToken } from './tokens.ts'
import { transportFor } from './transport.ts'

type Body = Record<string, unknown>

export const admin = new Hono<{ Variables: { userId: string } }>()

admin.use(async (c, next) => {
  if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('origin') !== messagingOrigin) {
    throw new HTTPException(403, { message: 'Admin writes must come from the Messaging origin' })
  }
  if (c.req.header('authorization')) {
    throw new HTTPException(401, { message: 'Admin routes need a staff session' })
  }
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) throw new HTTPException(401, { message: 'Sign in required' })
  c.set('userId', session.user.id)
  await next()
})

const notFound = () => new HTTPException(404, { message: 'Not found' })

async function requireAdmin(userId: string, organizationId: unknown, tx?: Transaction) {
  if (typeof organizationId !== 'string' || !isUuid(organizationId)) throw notFound()
  const query = (tx ?? db)
    .select({ role: member.role, organizationId: member.organizationId })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, userId)))
  const [membership] = tx ? await query.for('update') : await query
  if (!membership) throw notFound()
  if (!isAdminRole(membership.role)) {
    throw new HTTPException(403, { message: 'Owner or admin role required' })
  }
  return membership.organizationId
}

async function adminMailbox(userId: string, mailboxId: string, tx?: Transaction) {
  if (!isUuid(mailboxId)) throw notFound()
  const [mailbox] = await (tx ?? db).select().from(mailboxes).where(eq(mailboxes.id, mailboxId))
  if (!mailbox) throw notFound()
  await requireAdmin(userId, mailbox.organizationId, tx)
  return mailbox
}

async function adminAgent(userId: string, agentId: string, tx?: Transaction) {
  if (!isUuid(agentId)) throw notFound()
  const [agent] = await (tx ?? db).select().from(agents).where(eq(agents.id, agentId))
  if (!agent) throw notFound()
  await requireAdmin(userId, agent.organizationId, tx)
  return agent
}

async function readBody(request: { json(): Promise<unknown> }): Promise<Body> {
  const body = await request.json().catch(() => null)
  if (typeof body !== 'object' || body === null) {
    throw new HTTPException(400, { message: 'Send a JSON object' })
  }
  return body as Body
}

function requiredText(body: Body, key: string) {
  const value = body[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new HTTPException(400, { message: `${key} is required` })
  }
  return value.trim()
}

function oneOf<const T extends string>(body: Body, key: string, values: readonly T[]): T {
  const match = values.find((value) => value === body[key])
  if (!match) {
    throw new HTTPException(400, { message: `${key} must be one of: ${values.join(', ')}` })
  }
  return match
}

function audit(tx: Pick<typeof db, 'insert'>, event: typeof auditEvents.$inferInsert) {
  return tx.insert(auditEvents).values(event)
}

async function conflictOnDuplicate<T>(message: string, write: () => Promise<T>) {
  try {
    return await write()
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPException(409, { message })
    throw error
  }
}

function normalizeAddress(address: string, field = 'address') {
  const email = address.toLowerCase()
  if (email.length <= 254 && /^[^\s@,]+@[^\s@,.]+(\.[^\s@,.]+)+$/.test(email)) return email
  throw new HTTPException(400, { message: `${field} must be an email address` })
}

const INVITATION_LIFETIME_MS = 48 * 60 * 60 * 1000
const INVITATION_LIMIT = 100

admin.post('/invitations', async (c) => {
  const userId = c.get('userId')
  const body = await readBody(c.req)
  const expiresAt = new Date(Date.now() + INVITATION_LIFETIME_MS)
  const { invitation: sent, created } = await db.transaction(async (tx) => {
    const organizationId = await requireAdmin(userId, body.organizationId, tx)
    const email = normalizeAddress(requiredText(body, 'email'), 'email')
    const role = oneOf(body, 'role', ['admin', 'member'])
    await tx
      .select({ id: organization.id })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .for('no key update')
    const [existingMember] = await tx
      .select({ id: member.id })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.organizationId, organizationId), eq(user.email, email)))
    if (existingMember) throw new HTTPException(409, { message: 'This person is already a member' })
    const pending = await tx
      .select()
      .from(invitation)
      .where(
        and(
          eq(invitation.organizationId, organizationId),
          eq(invitation.status, 'pending'),
          gt(invitation.expiresAt, sql`now()`)
        )
      )
    const previous = pending.find((row) => row.email === email)
    if (previous && previous.role !== role) {
      throw new HTTPException(409, {
        message: `A pending invitation has role ${previous.role}. Cancel it first.`,
      })
    }
    if (!previous && pending.length >= INVITATION_LIMIT) {
      throw new HTTPException(409, { message: 'Too many pending invitations' })
    }
    const [sent] = previous
      ? await tx
          .update(invitation)
          .set({ expiresAt })
          .where(and(eq(invitation.id, previous.id), eq(invitation.status, 'pending')))
          .returning()
      : await tx
          .insert(invitation)
          .values({ organizationId, email, role, inviterId: userId, expiresAt })
          .returning()
    if (!sent) throw new HTTPException(409, { message: 'The invitation is no longer pending' })
    await audit(tx, {
      organizationId,
      actorUserId: userId,
      action: previous ? 'invitation.resend' : 'invitation.create',
      detail: { invitationId: sent.id, email, role, expiresAt: expiresAt.toISOString() },
    })
    return { invitation: sent, created: !previous }
  })
  const url = new URL(`/v1/invitations/${sent.id}/accept`, messagingOrigin)
  return c.json({ invitation: sent, url: url.toString() }, created ? 201 : 200)
})

admin.delete('/invitations/:id', async (c) => {
  const userId = c.get('userId')
  const invitationId = c.req.param('id')
  if (!isUuid(invitationId)) throw notFound()
  await db.transaction(async (tx) => {
    const [found] = await tx.select().from(invitation).where(eq(invitation.id, invitationId))
    if (!found) throw notFound()
    await requireAdmin(userId, found.organizationId, tx)
    const [canceled] = await tx
      .update(invitation)
      .set({ status: 'canceled' })
      .where(and(eq(invitation.id, invitationId), eq(invitation.status, 'pending')))
      .returning()
    if (!canceled) throw notFound()
    await audit(tx, {
      organizationId: found.organizationId,
      actorUserId: userId,
      action: 'invitation.cancel',
      detail: { invitationId, email: found.email, role: found.role },
    })
  })
  return c.body(null, 204)
})

admin.delete('/members/:id', async (c) => {
  const userId = c.get('userId')
  const memberId = c.req.param('id')
  if (!isUuid(memberId)) throw notFound()
  await db.transaction(async (tx) => {
    const [found] = await tx.select().from(member).where(eq(member.id, memberId))
    if (!found) throw notFound()
    await requireAdmin(userId, found.organizationId, tx)
    if (found.role.split(',').includes('owner')) {
      throw new HTTPException(403, { message: 'An owner cannot be removed' })
    }
    const [removed] = await tx.delete(member).where(eq(member.id, memberId)).returning()
    if (!removed) throw notFound()
    const revoked = await tx
      .update(mailboxGrants)
      .set({ revokedAt: sql`now()`, revokedBy: userId })
      .where(
        and(
          eq(mailboxGrants.userId, removed.userId),
          isNull(mailboxGrants.revokedAt),
          inArray(
            mailboxGrants.mailboxId,
            tx
              .select({ id: mailboxes.id })
              .from(mailboxes)
              .where(eq(mailboxes.organizationId, removed.organizationId))
          )
        )
      )
      .returning({ id: mailboxGrants.id })
    await audit(tx, {
      organizationId: removed.organizationId,
      actorUserId: userId,
      action: 'member.remove',
      detail: {
        memberId,
        userId: removed.userId,
        role: removed.role,
        revokedGrantIds: revoked.map((grant) => grant.id),
      },
    })
  })
  return c.body(null, 204)
})

function requestedCreateId(body: Body) {
  if (body.id !== undefined && (typeof body.id !== 'string' || !isUuid(body.id))) {
    throw new HTTPException(400, { message: 'id must be a UUID' })
  }
  return typeof body.id === 'string' ? body.id : undefined
}

admin.post('/mailboxes', async (c) => {
  const userId = c.get('userId')
  const body = await readBody(c.req)
  const requestedId = requestedCreateId(body)
  const result = await db.transaction(async (tx) => {
    const organizationId = await requireAdmin(userId, body.organizationId, tx)
    const name = requiredText(body, 'name')
    const [mailbox] = await tx
      .insert(mailboxes)
      .values({ id: requestedId, organizationId, name })
      .onConflictDoNothing({ target: mailboxes.id })
      .returning()
    if (!mailbox && requestedId) {
      const [existing] = await tx.select().from(mailboxes).where(eq(mailboxes.id, requestedId))
      if (existing?.organizationId !== organizationId || existing.name !== name) {
        throw new HTTPException(409, { message: 'This mailbox id is already in use' })
      }
      const grants = await tx
        .select()
        .from(mailboxGrants)
        .where(eq(mailboxGrants.mailboxId, existing.id))
        .orderBy(mailboxGrants.grantedAt, mailboxGrants.permission)
      return { created: false, mailbox: { ...existing, grants } }
    }
    await audit(tx, {
      organizationId,
      actorUserId: userId,
      action: 'mailbox.create',
      mailboxId: mailbox.id,
      detail: { name },
    })
    const creator = { userId }
    const grants = [
      await createGrant(tx, mailbox, creator, 'read', userId),
      await createGrant(tx, mailbox, creator, 'send', userId),
    ]
    return { created: true, mailbox: { ...mailbox, grants } }
  })
  return c.json(result.mailbox, result.created ? 201 : 200)
})

admin.get('/mailboxes', async (c) => {
  const stage = process.env.STAGE ?? 'local'
  const organizationId = await requireAdmin(c.get('userId'), c.req.query('organizationId'))
  const rows = await db
    .select()
    .from(mailboxes)
    .where(eq(mailboxes.organizationId, organizationId))
    .orderBy(mailboxes.id)
  if (!rows.length) return c.json([])
  const endpointRows = await db
    .select()
    .from(endpoints)
    .where(
      inArray(
        endpoints.mailboxId,
        rows.map((mailbox) => mailbox.id)
      )
    )
  const endpointsByMailbox = Map.groupBy(endpointRows, (endpoint) => endpoint.mailboxId)
  return c.json(
    rows.map((mailbox) => ({
      ...mailbox,
      endpoints: (endpointsByMailbox.get(mailbox.id) ?? []).map((endpoint) => ({
        ...endpoint,
        transport: transportFor(stage, endpoint.address)?.name ?? null,
      })),
    }))
  )
})

admin.post('/mailboxes/:id/endpoints', async (c) => {
  const userId = c.get('userId')
  const body = await readBody(c.req)
  const endpoint = await conflictOnDuplicate(
    'The address or the mailbox channel is already in use',
    () =>
      db.transaction(async (tx) => {
        const mailbox = await adminMailbox(userId, c.req.param('id'), tx)
        const channel = oneOf(body, 'channel', ['email'])
        const address = normalizeAddress(requiredText(body, 'address'))
        if (!isMailboxAddress(address))
          throw new HTTPException(400, { message: 'Use an address on the configured mail domain' })
        if (address.split('@')[0].includes('+')) {
          throw new HTTPException(400, { message: 'An email endpoint address cannot have a +tag' })
        }
        const [endpoint] = await tx
          .insert(endpoints)
          .values({
            organizationId: mailbox.organizationId,
            mailboxId: mailbox.id,
            channel,
            address,
          })
          .returning()
        await audit(tx, {
          organizationId: mailbox.organizationId,
          actorUserId: userId,
          action: 'endpoint.create',
          mailboxId: mailbox.id,
          detail: { endpointId: endpoint.id, channel, address },
        })
        return endpoint
      })
  )
  return c.json(endpoint, 201)
})

admin.delete('/mailboxes/:id/endpoints/:endpointId', async (c) => {
  const userId = c.get('userId')
  const endpointId = c.req.param('endpointId')
  if (!isUuid(endpointId)) throw notFound()
  await db.transaction(async (tx) => {
    const mailbox = await adminMailbox(userId, c.req.param('id'), tx)
    const [endpoint] = await tx
      .delete(endpoints)
      .where(and(eq(endpoints.id, endpointId), eq(endpoints.mailboxId, mailbox.id)))
      .returning()
    if (!endpoint) throw notFound()
    await audit(tx, {
      organizationId: mailbox.organizationId,
      actorUserId: userId,
      action: 'endpoint.delete',
      mailboxId: mailbox.id,
      detail: { endpointId, channel: endpoint.channel, address: endpoint.address },
    })
  })
  return c.body(null, 204)
})

admin.post('/agents', async (c) => {
  const userId = c.get('userId')
  const body = await readBody(c.req)
  const id = requestedCreateId(body)
  const result = await db.transaction(async (tx) => {
    const organizationId = await requireAdmin(userId, body.organizationId, tx)
    const name = requiredText(body, 'name')
    const [agent] = await tx
      .insert(agents)
      .values({ id, organizationId, name })
      .onConflictDoNothing({ target: agents.id })
      .returning()
    if (!agent && id) {
      const [existing] = await tx.select().from(agents).where(eq(agents.id, id))
      if (existing?.organizationId !== organizationId || existing.name !== name) {
        throw new HTTPException(409, { message: 'This agent id is already in use' })
      }
      return { agent: existing, created: false }
    }
    await audit(tx, {
      organizationId,
      actorUserId: userId,
      action: 'agent.create',
      agentId: agent.id,
      detail: { name },
    })
    return { agent, created: true }
  })
  return c.json(result.agent, result.created ? 201 : 200)
})

admin.get('/agents', async (c) => {
  const organizationId = await requireAdmin(c.get('userId'), c.req.query('organizationId'))
  const rows = await db
    .select()
    .from(agents)
    .where(eq(agents.organizationId, organizationId))
    .orderBy(agents.id)
  if (!rows.length) return c.json([])
  const tokens = await db
    .select({
      id: agentTokens.id,
      agentId: agentTokens.agentId,
      prefix: agentTokens.prefix,
      createdAt: agentTokens.createdAt,
    })
    .from(agentTokens)
    .where(
      and(
        inArray(
          agentTokens.agentId,
          rows.map((agent) => agent.id)
        ),
        isNull(agentTokens.revokedAt)
      )
    )
  const tokensByAgent = Map.groupBy(tokens, (token) => token.agentId)
  return c.json(
    rows.map((agent) => ({
      ...agent,
      tokens: tokensByAgent.get(agent.id) ?? [],
    }))
  )
})

admin.post('/agents/:id/tokens', async (c) => {
  const userId = c.get('userId')
  const { token, tokenHash, prefix } = createAgentToken()
  const created = await db.transaction(async (tx) => {
    const agent = await adminAgent(userId, c.req.param('id'), tx)
    const [created] = await tx
      .insert(agentTokens)
      .values({ agentId: agent.id, tokenHash, prefix, createdBy: userId })
      .returning({
        id: agentTokens.id,
        prefix: agentTokens.prefix,
        createdAt: agentTokens.createdAt,
      })
    await audit(tx, {
      organizationId: agent.organizationId,
      actorUserId: userId,
      action: 'agent_token.create',
      agentId: agent.id,
      detail: { tokenId: created.id, prefix },
    })
    return created
  })
  return c.json({ ...created, token }, 201)
})

admin.delete('/agents/:id/tokens/:tokenId', async (c) => {
  const userId = c.get('userId')
  const tokenId = c.req.param('tokenId')
  if (!isUuid(tokenId)) throw notFound()
  await db.transaction(async (tx) => {
    const agent = await adminAgent(userId, c.req.param('id'), tx)
    const [revoked] = await tx
      .update(agentTokens)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(agentTokens.id, tokenId),
          eq(agentTokens.agentId, agent.id),
          isNull(agentTokens.revokedAt)
        )
      )
      .returning({ prefix: agentTokens.prefix })
    if (!revoked) throw notFound()
    await audit(tx, {
      organizationId: agent.organizationId,
      actorUserId: userId,
      action: 'agent_token.revoke',
      agentId: agent.id,
      detail: { tokenId, prefix: revoked.prefix },
    })
  })
  return c.body(null, 204)
})

admin.post('/mailboxes/:id/grants', async (c) => {
  const userId = c.get('userId')
  const body = await readBody(c.req)
  const permission = oneOf(body, 'permission', ['read', 'send'])
  const grant = await conflictOnDuplicate('This grant is already active', () =>
    db.transaction(async (tx) => {
      const mailbox = await adminMailbox(userId, c.req.param('id'), tx)
      const grantee = await grantPrincipal(tx, mailbox.organizationId, body)
      return createGrant(tx, mailbox, grantee, permission, userId)
    })
  )
  return c.json(grant, 201)
})

async function createGrant(
  tx: Transaction,
  mailbox: { id: string; organizationId: string },
  grantee: Awaited<ReturnType<typeof grantPrincipal>>,
  permission: Permission,
  actorUserId: string
) {
  const [grant] = await tx
    .insert(mailboxGrants)
    .values({ mailboxId: mailbox.id, ...grantee, permission, grantedBy: actorUserId })
    .returning()
  await audit(tx, {
    organizationId: mailbox.organizationId,
    actorUserId,
    action: 'grant.create',
    mailboxId: mailbox.id,
    agentId: grant.agentId,
    detail: { grantId: grant.id, permission, ...grantee },
  })
  return grant
}

async function grantPrincipal(tx: Transaction, organizationId: string, body: Body) {
  const { agentId, userId } = body
  if ((agentId === undefined) === (userId === undefined)) {
    throw new HTTPException(400, { message: 'Send exactly one of agentId and userId' })
  }
  const id = agentId ?? userId
  if (typeof id !== 'string' || !isUuid(id)) throw notFound()
  const [found] =
    agentId !== undefined
      ? await tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.id, id), eq(agents.organizationId, organizationId)))
      : await tx
          .select({ id: member.userId })
          .from(member)
          .where(and(eq(member.userId, id), eq(member.organizationId, organizationId)))
          .for('update')
  if (!found) throw notFound()
  return agentId !== undefined ? { agentId: id } : { userId: id }
}

admin.delete('/mailboxes/:id/grants/:grantId', async (c) => {
  const userId = c.get('userId')
  const grantId = c.req.param('grantId')
  if (!isUuid(grantId)) throw notFound()
  await db.transaction(async (tx) => {
    const mailbox = await adminMailbox(userId, c.req.param('id'), tx)
    const [grant] = await tx
      .update(mailboxGrants)
      .set({ revokedAt: sql`now()`, revokedBy: userId })
      .where(
        and(
          eq(mailboxGrants.id, grantId),
          eq(mailboxGrants.mailboxId, mailbox.id),
          isNull(mailboxGrants.revokedAt)
        )
      )
      .returning()
    if (!grant) throw notFound()
    await audit(tx, {
      organizationId: mailbox.organizationId,
      actorUserId: userId,
      action: 'grant.revoke',
      mailboxId: mailbox.id,
      agentId: grant.agentId,
      detail: {
        grantId,
        permission: grant.permission,
        ...(grant.agentId ? { agentId: grant.agentId } : { userId: grant.userId }),
      },
    })
  })
  return c.body(null, 204)
})

admin.get('/mailboxes/:id/grants', async (c) => {
  const mailbox = await adminMailbox(c.get('userId'), c.req.param('id'))
  return c.json(
    await db
      .select()
      .from(mailboxGrants)
      .where(and(eq(mailboxGrants.mailboxId, mailbox.id), isNull(mailboxGrants.revokedAt)))
      .orderBy(mailboxGrants.grantedAt, mailboxGrants.permission)
  )
})
