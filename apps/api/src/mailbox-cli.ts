import { and, eq } from 'drizzle-orm'
import { db, pool } from './db/client.ts'
import {
  agents,
  agentTokens,
  auditEvents,
  endpoints,
  mailboxes,
  mailboxGrants,
  member,
  organization,
} from './db/schema.ts'
import { isMailboxAddress } from './mail.ts'
import { createAgentToken } from './tokens.ts'

export async function createMailbox(input: string) {
  const address = input.trim().toLowerCase()
  if (!isMailboxAddress(address) || address.includes('+') || address.length > 254)
    throw new Error('Use an untagged email address on the configured domain.')
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: member.userId, org: organization.id })
      .from(member)
      .innerJoin(organization, eq(member.organizationId, organization.id))
      .where(and(eq(organization.slug, 'agtmx'), eq(member.role, 'owner')))
      .limit(1)
    if (!owner) throw new Error('Set OWNER_EMAIL in .env and run pnpm db:migrate first.')
    const [mailbox] = await tx
      .insert(mailboxes)
      .values({ organizationId: owner.org, name: address })
      .returning()
    await tx
      .insert(endpoints)
      .values({ organizationId: owner.org, mailboxId: mailbox.id, address, channel: 'email' })
    const [agent] = await tx
      .insert(agents)
      .values({ organizationId: owner.org, name: address })
      .returning()
    for (const permission of ['read', 'send'] as const) {
      await tx.insert(mailboxGrants).values([
        { mailboxId: mailbox.id, agentId: agent.id, permission, grantedBy: owner.id },
        { mailboxId: mailbox.id, userId: owner.id, permission, grantedBy: owner.id },
      ])
    }
    const { token, tokenHash, prefix } = createAgentToken()
    await tx
      .insert(agentTokens)
      .values({ agentId: agent.id, createdBy: owner.id, tokenHash, prefix })
    await tx.insert(auditEvents).values({
      organizationId: owner.org,
      actorUserId: owner.id,
      mailboxId: mailbox.id,
      action: 'mailbox.bootstrap',
      detail: { agentId: agent.id, source: 'cli' },
    })
    return { mailboxId: mailbox.id, agentId: agent.id, token }
  })
}

if (import.meta.main) {
  try {
    const address = process.argv[2]
    if (!address) throw new Error('Usage: pnpm mailbox:new <email-address>')
    console.log(JSON.stringify(await createMailbox(address), null, 2))
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined
    if (cause && typeof cause === 'object' && 'code' in cause && cause.code === '23505')
      console.error('This address is already assigned.')
    else
      console.error(error instanceof Error && !cause ? error.message : 'Mailbox creation failed.')
    process.exitCode = 1
  } finally {
    await pool.end()
  }
}
