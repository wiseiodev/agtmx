import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { startApp } from '../test/app.ts'

const { app, pool } = await startApp()
after(() => pool.end())

test('GET /health queries the database and returns the stage and commit', async () => {
  const response = await app.request('/health')

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, stage: 'local', commit: 'local' })
})
