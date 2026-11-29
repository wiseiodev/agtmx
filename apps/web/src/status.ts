import type { Direction, MessageStatus, SendAttempt } from './api.ts'

export type Tone = 'neutral' | 'good' | 'attention' | 'danger'
export type Delivery = { label: string; tone: Tone; detail: string }

export function delivery(message: {
  direction: Direction
  status: MessageStatus
  sendAttempt?: SendAttempt | null
}): Delivery {
  if (message.direction === 'inbound') {
    return {
      label: 'Received',
      tone: 'neutral',
      detail: 'Messaging recorded this inbound message.',
    }
  }
  const error = message.sendAttempt?.errorCode ? ` Error: ${message.sendAttempt.errorCode}.` : ''
  switch (message.status) {
    case 'queued':
      return {
        label: 'Pending',
        tone: 'attention',
        detail: 'The send attempt has not settled yet.',
      }
    case 'accepted':
      return {
        label: 'Accepted',
        tone: 'neutral',
        detail: 'The transport accepted the message. Delivery is not confirmed.',
      }
    case 'delivered':
      return message.sendAttempt?.transport === 'synthetic'
        ? {
            label: 'Delivered',
            tone: 'neutral',
            detail: 'The synthetic transport reported delivery. No provider verified it.',
          }
        : {
            label: 'Delivered',
            tone: message.sendAttempt ? 'good' : 'neutral',
            detail: 'The provider reported delivery.',
          }
    case 'rejected':
      return { label: 'Failed', tone: 'danger', detail: `The message was rejected.${error}` }
    case 'uncertain':
      return {
        label: 'Uncertain',
        tone: 'attention',
        detail: `The transport did not confirm the send. Messaging never retries it automatically.${error}`,
      }
  }
}

export const attemptName: Record<SendAttempt['status'], string> = {
  pending: 'Pending',
  accepted: 'Accepted',
  rejected: 'Failed',
  uncertain: 'Not confirmed',
}

export function transportNote(transport: string | null | undefined) {
  if (transport === 'synthetic') return 'Synthetic transport. No live message left Messaging.'
  return null
}

export function endpointDelivery(transport: string | null): Delivery {
  if (transport === 'ses')
    return {
      label: 'SES connected',
      tone: 'neutral',
      detail: 'This mailbox sends email through Amazon SES.',
    }
  if (transport === 'synthetic') {
    return {
      label: 'Delivery not verified',
      tone: 'attention',
      detail: 'This endpoint sends through the synthetic transport only.',
    }
  }
  return {
    label: 'No transport connected',
    tone: 'attention',
    detail: 'Sends to this route return an error until a provider is connected.',
  }
}

export type Step = {
  label: string
  state: 'done' | 'open' | 'stopped' | Exclude<Tone, 'neutral' | 'good'>
}

export function ladder(
  status: MessageStatus,
  attempt?: SendAttempt['status'] | null
): [Step, Step, Step] {
  const accepted = attempt === 'accepted' || status === 'accepted' || status === 'delivered'
  const second: Step =
    status === 'uncertain' || attempt === 'uncertain'
      ? { label: 'Not confirmed', state: 'attention' }
      : attempt === 'rejected' || (status === 'rejected' && !accepted)
        ? { label: 'Failed', state: 'danger' }
        : { label: 'Accepted', state: accepted ? 'done' : 'open' }
  const third: Step =
    status === 'delivered'
      ? { label: 'Delivered', state: 'done' }
      : status === 'rejected'
        ? second.state === 'done'
          ? { label: 'Not delivered', state: 'danger' }
          : { label: 'Delivered', state: 'stopped' }
        : { label: 'Delivered', state: 'open' }
  return [{ label: 'Queued', state: 'done' }, second, third]
}
