import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { z } from 'zod'
import { config } from '../../../../messaging.config.ts'
import { member, organization, user } from './schema.ts'

export async function bootstrapOwner(url: string, ownerEmail: string = config.ownerEmail) {
  if (!ownerEmail) return
  const email = z.email().parse(ownerEmail.trim().toLowerCase())
  const pool = new pg.Pool({ connectionString: url, max: 1 })
  try {
    await drizzle({ client: pool }).transaction(async (tx) => {
      const [created] = await tx
        .insert(organization)
        .values({ slug: 'agtmx', name: config.brand.name })
        .onConflictDoNothing({ target: organization.slug })
        .returning()
      if (!created) return
      const [owner] = await tx
        .insert(user)
        .values({ name: email, email, emailVerified: true })
        .returning()
      await tx
        .insert(member)
        .values({ organizationId: created.id, userId: owner.id, role: 'owner' })
    })
  } finally {
    await pool.end()
  }
}
