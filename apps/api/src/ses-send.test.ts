import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MessageRejected, SESv2Client, type SendEmailCommand } from '@aws-sdk/client-sesv2'
import { config } from '../../../messaging.config.ts'

const mailboxAddress = `test@${config.mailDomain}`
const peerAddress = 'peer@example.org'
const bounceAddress = 'bounce@simulator.amazonses.com'

import { sesTransport } from './ses-send.ts'

const message: Parameters<typeof sesTransport.send>[0] = {
  id: 'fixture',
  mailboxId: 'mailbox',
  threadId: 'thread',
  endpointId: 'endpoint',
  direction: 'outbound',
  channel: 'email',
  parentId: null,
  fromAddress: mailboxAddress,
  replyTo: null,
  to: [peerAddress],
  cc: [],
  bcc: [],
  subject: 'Réponse',
  text: '☕',
  html: '<p>☕</p>',
  wireMessageId: null,
  inReplyTo: '<parent@example.net>',
  references: Array.from({ length: 100 }, (_, i) => `<message-${i}@example.net>`),
  receiptAddress: null,
  emailReceipt: null,
  providerReceiptId: null,
  status: 'queued',
  receivedAt: null,
  createdAt: new Date(),
  attachments: [],
}

test('SES sends one UTF-8 reply with complete recent references to the controlled peer', async (t) => {
  const send = t.mock.method(SESv2Client.prototype, 'send', async (command: SendEmailCommand) => {
    const simple = command.input.Content?.Simple
    assert.equal(simple?.Subject?.Charset, 'UTF-8')
    assert.equal(simple?.Body?.Text?.Charset, 'UTF-8')
    assert.equal(simple?.Body?.Html?.Charset, 'UTF-8')
    assert.deepEqual(command.input.Destination?.ToAddresses, [peerAddress])
    const refs = simple?.Headers?.find((h) => h.Name === 'References')?.Value ?? ''
    assert.ok(refs.length <= 986)
    assert.ok(refs.startsWith('<') && refs.endsWith(message.references.at(-1) ?? 'missing'))
    return { MessageId: 'accepted' }
  })
  assert.equal((await sesTransport.send(message)).status, 'accepted')
  for (const other of [bounceAddress, 'outside@example.net']) {
    assert.equal((await sesTransport.send({ ...message, cc: [other] })).status, 'rejected')
  }
  assert.equal(send.mock.callCount(), 1)
})

test('SES separates a provider rejection from a missing acknowledgment', async (t) => {
  const send = t.mock.method(SESv2Client.prototype, 'send', async () => ({}))
  assert.equal((await sesTransport.send(message)).status, 'uncertain')
  send.mock.mockImplementation(async () => {
    throw new MessageRejected({ message: 'rejected', $metadata: { httpStatusCode: 400 } })
  })
  assert.deepEqual(await sesTransport.send(message), {
    status: 'rejected',
    errorCode: 'MessageRejected',
  })
})

test('SES preserves the file extension and marks only referenced images inline', async (t) => {
  const { attachmentStore } = await import('./storage.ts')
  const bytes = new Uint8Array([1, 2])
  const longId = `${'original'.repeat(12)}@example.net`
  t.mock.method(attachmentStore, 'get', async () => bytes)
  t.mock.method(SESv2Client.prototype, 'send', async (command: SendEmailCommand) => {
    const files = command.input.Content?.Simple?.Attachments
    assert.deepEqual(
      files?.map((file) => file.FileName),
      [
        'attachment.bin',
        `${'r'.repeat(250)}.pdf`,
        `${'a'.repeat(251)}.bin`,
        `Dr. ${'a'.repeat(247)}.bin`,
      ]
    )
    assert.equal(files?.[0].ContentId, 'image@example.net')
    assert.equal(files?.[0].ContentDisposition, undefined)
    assert.equal(files?.[2].ContentDisposition, 'INLINE')
    assert.equal(files?.[1].ContentDisposition, undefined)
    assert.deepEqual(files?.[0].RawContent, bytes)
    assert.ok(files?.[2].ContentId && files[2].ContentId.length <= 78)
    assert.equal(
      command.input.Content?.Simple?.Body?.Html?.Data,
      `<p>cid:image@example.net</p><img src="cid:${files[2].ContentId}">`
    )
    return { MessageId: 'accepted' }
  })
  const image = {
    id: 'one',
    messageId: message.id,
    mailboxId: message.mailboxId,
    filename: 'attachment',
    contentType: 'image/png',
    contentId: 'image@example.net',
    inline: true,
    size: 2,
    sha256: 'hash',
    storageKey: 'attachments/test',
  }
  const pdf = {
    ...image,
    id: 'two',
    filename: `${'r'.repeat(250)}📁report.pdf`,
    contentType: 'application/pdf',
    contentId: null,
    inline: false,
  }
  assert.equal(
    (
      await sesTransport.send({
        ...message,
        html: `<p>cid:image@example.net</p><img src="cid&#58;${longId.replace('@', '&#64;')}">`,
        attachments: [
          image,
          pdf,
          { ...image, id: 'three', filename: 'a'.repeat(255), contentId: longId },
          { ...pdf, id: 'four', filename: `Dr. ${'a'.repeat(300)}` },
        ],
      })
    ).status,
    'accepted'
  )
})

test('a displayed image labeled attachment stays inline and a download link stays an attachment', async (t) => {
  const { attachmentStore } = await import('./storage.ts')
  t.mock.method(attachmentStore, 'get', async () => new Uint8Array([1, 2]))
  t.mock.method(SESv2Client.prototype, 'send', async (command: SendEmailCommand) => {
    const files = command.input.Content?.Simple?.Attachments
    assert.deepEqual(
      files?.map((file) => [file.ContentId, file.ContentDisposition]),
      [
        ['photo@example.net', 'INLINE'],
        ['download@example.net', undefined],
      ]
    )
    return { MessageId: 'accepted' }
  })
  const photo = {
    id: 'one',
    messageId: message.id,
    mailboxId: message.mailboxId,
    filename: 'photo.png',
    contentType: 'image/png',
    contentId: 'photo@example.net',
    inline: false,
    size: 2,
    sha256: 'fixture',
    storageKey: 'attachments/test',
  }
  const result = await sesTransport.send({
    ...message,
    html: '<img src="cid:photo@example.net"><a href="cid:download@example.net">Download</a>',
    attachments: [photo, { ...photo, id: 'two', contentId: 'download@example.net', inline: true }],
  })
  assert.equal(result.status, 'accepted')
})

test('a full HTML document keeps its body background after the forwarding header', async () => {
  const { inlineEmail } = await import('./inline-email.ts')
  const id = 'background'.repeat(9)
  const message = `<pre>From: customer</pre><html><body background="cid:${id}">Mail</body></html>`
  const result = await inlineEmail(message, [{ contentId: id }])
  assert.equal(result.html, message.replace(id, result.ids.get(id) ?? ''))
  assert.ok(result.displayed.has(id))
})

test('an unavailable attachment rejects the attempt before SES dispatch', async (t) => {
  const { attachmentStore } = await import('./storage.ts')
  t.mock.method(attachmentStore, 'get', async () => {
    throw new Error('private object unavailable')
  })
  const send = t.mock.method(SESv2Client.prototype, 'send', async () => ({
    MessageId: 'unexpected',
  }))
  const file = {
    id: 'file',
    mailboxId: 'mailbox',
    messageId: message.id,
    filename: 'test.txt',
    contentType: 'text/plain',
    sha256: 'hash',
    size: 2,
    storageKey: 'attachments/test',
    inline: false,
    contentId: null,
  }
  assert.deepEqual(await sesTransport.send({ ...message, attachments: [file] }), {
    status: 'rejected',
    errorCode: 'attachment_unavailable',
  })
  assert.equal(send.mock.callCount(), 0)
})

test('an expired preparation deadline prevents SES dispatch even if attachment storage completes', async (t) => {
  const { attachmentStore } = await import('./storage.ts')
  const controller = new AbortController()
  t.mock.method(attachmentStore, 'get', async () => {
    controller.abort()
    return new Uint8Array([1])
  })
  const send = t.mock.method(SESv2Client.prototype, 'send', async () => ({
    MessageId: 'unexpected',
  }))
  const file = {
    id: 'file',
    mailboxId: 'mailbox',
    messageId: message.id,
    filename: 'test.txt',
    contentType: 'text/plain',
    sha256: 'hash',
    size: 1,
    storageKey: 'attachments/test',
    inline: false,
    contentId: null,
  }
  assert.deepEqual(
    await sesTransport.send({ ...message, attachments: [file] }, controller.signal),
    { status: 'rejected', errorCode: 'attachment_unavailable' }
  )
  assert.equal(send.mock.callCount(), 0)
})
