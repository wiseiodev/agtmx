import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import pg from 'pg'
import { migrateDatabase } from '../src/db/migrate.ts'

const run = promisify(execFile)
const TEMPLATE = 'messaging_template'

let directory: string | undefined

export async function globalSetup() {
  directory = await mkdtemp(join(tmpdir(), 'messaging-postgres-'))
  try {
    await startPostgres(directory)
  } catch (error) {
    await globalTeardown().catch((cleanupError) => console.error(cleanupError))
    throw error
  }
}

async function startPostgres(directory: string) {
  const data = join(directory, 'data')
  const port = await freePort()
  await run('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-sync'])
  await run('pg_ctl', [
    '-D',
    data,
    '-l',
    join(directory, 'postgres.log'),
    '-o',
    `-p ${port} -k ${directory} -c listen_addresses=127.0.0.1 -c fsync=off`,
    '-w',
    'start',
  ])
  const server = `postgresql://postgres@127.0.0.1:${port}`
  process.env.TEST_POSTGRES_URL = server
  await adminQuery(`create database ${TEMPLATE}`)
  await migrateDatabase(`${server}/${TEMPLATE}`)
}

export async function globalTeardown() {
  if (!directory) return
  const data = join(directory, 'data')
  if (existsSync(join(data, 'postmaster.pid'))) {
    await run('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop'])
  }
  await rm(directory, { recursive: true, force: true })
}

export async function createTestDatabase({ empty = false } = {}) {
  const name = `test_${randomUUID().replaceAll('-', '')}`
  await adminQuery(`create database ${name} template ${empty ? 'template0' : TEMPLATE}`)
  return `${serverUrl()}/${name}`
}

async function adminQuery(text: string) {
  const client = new pg.Client({ connectionString: `${serverUrl()}/postgres` })
  await client.connect()
  try {
    await client.query(text)
  } finally {
    await client.end()
  }
}

function serverUrl() {
  const url = process.env.TEST_POSTGRES_URL
  if (!url) throw new Error('Run database tests through `pnpm test`, which starts Postgres')
  return url
}

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() =>
        typeof address === 'object' && address ? resolve(address.port) : reject(address)
      )
    })
  })
}
