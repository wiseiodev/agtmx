import { randomUUID } from 'node:crypto'
import type { attachments, messages } from './db/schema.ts'
import { isMailboxAddress } from './mail.ts'
import { sesTransport } from './ses-send.ts'

export type TransportResult = {
  status: 'accepted' | 'rejected' | 'uncertain'
  providerMessageId?: string
  errorCode?: string
}

export type Transport = {
  name: 'synthetic' | 'ses'
  send(
    message: typeof messages.$inferSelect & { attachments: (typeof attachments.$inferSelect)[] },
    signal?: AbortSignal
  ): Promise<TransportResult>
}

export const syntheticTransport: Transport = {
  name: 'synthetic',
  async send() {
    return { status: 'accepted', providerMessageId: `synthetic-${randomUUID()}` }
  },
}

export function transportFor(stage: string, sender?: string): Transport | undefined {
  if (sender && !isMailboxAddress(sender)) return undefined
  if (stage === 'local') return syntheticTransport
  if (process.env.SES_CONFIGURATION_SET) return sesTransport
  return undefined
}
