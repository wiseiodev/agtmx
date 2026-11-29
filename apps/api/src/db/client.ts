import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env')

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: process.env.AWS_LAMBDA_FUNCTION_NAME ? 1 : undefined,
})

pool.on('error', (error) => console.error('Idle Postgres client error', error))

export const db = drizzle({ client: pool })

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
