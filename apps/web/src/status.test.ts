import assert from 'node:assert/strict'
import { test } from 'node:test'
import { delivery, endpointDelivery, ladder } from './status.ts'

const attempt = (
  status: 'pending' | 'uncertain' | 'rejected',
  errorCode: string | null = null
) => ({
  transport: 'synthetic',
  status,
  providerMessageId: null,
  errorCode,
  attemptedAt: '2026-11-26T00:00:00Z',
  settledAt: null,
})

test('outbound pending, failed, and uncertain sends each get their own label', () => {
  assert.equal(
    delivery({ direction: 'outbound', status: 'queued', sendAttempt: attempt('pending') }).label,
    'Pending'
  )
  const failed = delivery({
    direction: 'outbound',
    status: 'rejected',
    sendAttempt: attempt('rejected', 'MessageRejected'),
  })
  assert.deepEqual([failed.label, failed.tone], ['Failed', 'danger'])
  assert.match(failed.detail, /MessageRejected/)
  const uncertain = delivery({
    direction: 'outbound',
    status: 'uncertain',
    sendAttempt: attempt('uncertain', 'transport_error'),
  })
  assert.deepEqual([uncertain.label, uncertain.tone], ['Uncertain', 'attention'])
  assert.match(uncertain.detail, /never retries/)
})

test('accepted is not shown as delivered', () => {
  assert.equal(delivery({ direction: 'outbound', status: 'accepted' }).label, 'Accepted')
  assert.match(delivery({ direction: 'outbound', status: 'accepted' }).detail, /not confirmed/)
  assert.equal(delivery({ direction: 'outbound', status: 'delivered' }).label, 'Delivered')
})

test('inbound messages read as received whatever their stored status', () => {
  assert.equal(delivery({ direction: 'inbound', status: 'delivered' }).label, 'Received')
})

test('a configured route never claims verified delivery', () => {
  assert.equal(endpointDelivery('ses').label, 'SES connected')
  assert.equal(endpointDelivery('synthetic').label, 'Delivery not verified')
  assert.equal(endpointDelivery(null).label, 'No transport connected')
})

test('the delivery ladder names the stage where a send stopped', () => {
  const steps = (...args: Parameters<typeof ladder>) =>
    ladder(...args).map((step) => `${step.label}:${step.state}`)
  assert.deepEqual(steps('queued', 'pending'), ['Queued:done', 'Accepted:open', 'Delivered:open'])
  assert.deepEqual(steps('accepted', 'accepted'), [
    'Queued:done',
    'Accepted:done',
    'Delivered:open',
  ])
  assert.deepEqual(steps('delivered', 'accepted'), [
    'Queued:done',
    'Accepted:done',
    'Delivered:done',
  ])
  assert.deepEqual(steps('rejected', 'rejected'), [
    'Queued:done',
    'Failed:danger',
    'Delivered:stopped',
  ])
  assert.deepEqual(steps('rejected', 'accepted'), [
    'Queued:done',
    'Accepted:done',
    'Not delivered:danger',
  ])
  assert.deepEqual(steps('uncertain', 'uncertain'), [
    'Queued:done',
    'Not confirmed:attention',
    'Delivered:open',
  ])
})
