import {
  type Attachment,
  SESv2Client,
  SESv2ServiceException,
  SendEmailCommand,
} from '@aws-sdk/client-sesv2'
import { inlineEmail } from './inline-email.ts'
import { attachmentName, isMailboxAddress } from './mail.ts'
import { attachmentStore } from './storage.ts'
import type { Transport } from './transport.ts'

const ses = new SESv2Client({ maxAttempts: 1 })

export const sesTransport: Transport = {
  name: 'ses',
  async send(message, signal) {
    const recipients = message.to
    if (
      recipients.length !== 1 ||
      message.cc.length ||
      message.bcc.length ||
      !isMailboxAddress(message.fromAddress)
    )
      return { status: 'rejected', errorCode: 'invalid_envelope' }
    let references = ''
    for (const id of message.references.toReversed()) {
      const next = references ? `${id} ${references}` : id
      if (next.length > 986) break
      references = next
    }
    const {
      html,
      ids: contentIds,
      displayed,
    } = await inlineEmail(message.html, message.attachments)
    let files: Attachment[]
    try {
      files = await Promise.all(
        message.attachments.map(async (file) => ({
          FileName: attachmentName(file.filename, true),
          ...(file.contentId
            ? { ContentId: contentIds.get(file.contentId) ?? file.contentId }
            : {}),
          ...(file.contentId &&
          displayed.has(file.contentId) &&
          (file.inline || file.contentType.toLowerCase().startsWith('image/'))
            ? { ContentDisposition: 'INLINE' as const }
            : {}),
          ContentType: file.contentType,
          RawContent: await attachmentStore.get(file.storageKey, signal),
          ContentTransferEncoding: 'BASE64' as const,
        }))
      )
      signal?.throwIfAborted()
    } catch {
      return { status: 'rejected', errorCode: 'attachment_unavailable' }
    }
    const command = new SendEmailCommand({
      FromEmailAddress: message.fromAddress,
      Destination: {
        ToAddresses: recipients,
      },
      ConfigurationSetName: process.env.SES_CONFIGURATION_SET,
      EmailTags: [{ Name: 'messaging_id', Value: message.id }],
      Content: {
        Simple: {
          Subject: { Data: message.subject ?? '', Charset: 'UTF-8' },
          Body: {
            Text: { Data: message.text, Charset: 'UTF-8' },
            Html: html ? { Data: html, Charset: 'UTF-8' } : undefined,
          },
          Headers: [
            ...(message.inReplyTo ? [{ Name: 'In-Reply-To', Value: message.inReplyTo }] : []),
            ...(references ? [{ Name: 'References', Value: references }] : []),
          ],
          Attachments: files,
        },
      },
    })
    try {
      const { MessageId } = await ses.send(command, { abortSignal: signal })
      return MessageId
        ? { status: 'accepted', providerMessageId: MessageId }
        : { status: 'uncertain', errorCode: 'missing_provider_id' }
    } catch (error) {
      if (error instanceof SESv2ServiceException && error.$fault === 'client') {
        return { status: 'rejected', errorCode: error.name }
      }
      return {
        status: 'uncertain',
        errorCode: signal?.aborted ? 'transport_timeout' : 'transport_error',
      }
    }
  },
}
