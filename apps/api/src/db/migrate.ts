import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { bootstrapOwner } from './seed.ts'

const migrationsFolder = fileURLToPath(new URL('../../migrations', import.meta.url))

export async function migrateDatabase(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 1 })
  try {
    await migrate(drizzle({ client: pool }), {
      migrationsFolder,
      migrationsSchema: 'agtmx_migrations',
    })
  } finally {
    await pool.end()
  }
}

if (import.meta.main) {
  const url = process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL
  if (!url) throw new Error('Set DATABASE_MIGRATION_URL or DATABASE_URL in .env')
  await migrateDatabase(url)
  await bootstrapOwner(url)
}
