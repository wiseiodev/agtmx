import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import pg from 'pg'
import { createTestDatabase } from '../../test/postgres.ts'
import { migrateDatabase } from './migrate.ts'

test('applies every migration to an empty database, then applies nothing on a rerun', async () => {
  const url = await createTestDatabase({ empty: true })
  const migrations = await readdir(new URL('../../migrations', import.meta.url))

  await migrateDatabase(url)
  await migrateDatabase(url)

  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    const { rows } = await client.query(
      'select count(*)::int as count from agtmx_migrations.__drizzle_migrations'
    )
    assert.equal(rows[0].count, migrations.length)
  } finally {
    await client.end()
  }
})

test('the migration command uses the optional URL and falls back when blank', async () => {
  for (const separate of [true, false]) {
    const url = await createTestDatabase({ empty: true })
    await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL('./migrate.ts', import.meta.url))],
      {
        env: {
          ...process.env,
          DATABASE_URL: separate ? 'postgresql://localhost:1/unavailable' : url,
          DATABASE_MIGRATION_URL: separate ? url : '',
          OWNER_EMAIL: 'owner@example.org',
        },
      }
    )
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
      assert.equal(
        (await client.query("select count(*) from agtmx.member where role='owner'")).rows[0].count,
        '1'
      )
    } finally {
      await client.end()
    }
  }
})
