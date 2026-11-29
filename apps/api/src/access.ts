import { and, eq, exists, isNull } from 'drizzle-orm'
import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import { auth } from './auth.ts'
import { db } from './db/client.ts'
import { agents, agentTokens, mailboxes, mailboxGrants, member } from './db/schema.ts'

export type Principal = { kind: 'agent'; agentId: string } | { kind: 'user'; userId: string }
export type Permission = 'read' | 'send'

import { hashToken } from './tokens.ts'

export const principal = createMiddleware<{ Variables: { principal: Principal } }>(
  async (c, next) => {
    const authorization = c.req.header('authorization')
    if (authorization) {
      const token = authorization.match(/^Bearer (agtmx_\S+)$/)?.[1]
      const [agent] = token
        ? await db
            .select({ id: agents.id })
            .from(agentTokens)
            .innerJoin(agents, eq(agents.id, agentTokens.agentId))
            .where(
              and(
                eq(agentTokens.tokenHash, hashToken(token)),
                isNull(agentTokens.revokedAt),
                isNull(agents.disabledAt)
              )
            )
        : []
      if (!agent) throw new HTTPException(401, { message: 'Invalid token' })
      c.set('principal', { kind: 'agent', agentId: agent.id })
    } else {
      const session = await auth.api.getSession({ headers: c.req.raw.headers })
      if (!session) throw new HTTPException(401, { message: 'Sign in required' })
      c.set('principal', { kind: 'user', userId: session.user.id })
    }
    await next()
  }
)

export function activeGrant(principal: Principal) {
  const grantee =
    principal.kind === 'agent'
      ? eq(mailboxGrants.agentId, principal.agentId)
      : and(
          eq(mailboxGrants.userId, principal.userId),
          exists(
            db
              .select({ id: member.id })
              .from(member)
              .where(
                and(
                  eq(member.organizationId, mailboxes.organizationId),
                  eq(member.userId, principal.userId)
                )
              )
          )
        )
  return and(isNull(mailboxGrants.revokedAt), grantee)
}

export async function requireMailboxAccess(
  principal: Principal,
  mailboxId: string,
  permission: Permission
) {
  if (!isUuid(mailboxId)) throw new HTTPException(404, { message: 'Mailbox not found' })
  const [mailbox] = await db
    .select({
      id: mailboxes.id,
      organizationId: mailboxes.organizationId,
      name: mailboxes.name,
    })
    .from(mailboxes)
    .innerJoin(mailboxGrants, eq(mailboxGrants.mailboxId, mailboxes.id))
    .where(
      and(
        eq(mailboxes.id, mailboxId),
        eq(mailboxGrants.permission, permission),
        activeGrant(principal)
      )
    )
    .limit(1)
  if (!mailbox) {
    if (principal.kind === 'user' && (await administersMailbox(principal.userId, mailboxId))) {
      throw new HTTPException(403, { message: `No ${permission} grant for this mailbox` })
    }
    throw new HTTPException(404, { message: 'Mailbox not found' })
  }
  return mailbox
}

async function administersMailbox(userId: string, mailboxId: string) {
  const [membership] = await db
    .select({ role: member.role })
    .from(mailboxes)
    .innerJoin(member, eq(member.organizationId, mailboxes.organizationId))
    .where(and(eq(mailboxes.id, mailboxId), eq(member.userId, userId)))
  return membership !== undefined && isAdminRole(membership.role)
}

export function isAdminRole(role: string) {
  return role.split(',').some((name) => name === 'owner' || name === 'admin')
}

export function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return ('code' in error && error.code === '23505') || isUniqueViolation(error.cause)
}

export function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}
