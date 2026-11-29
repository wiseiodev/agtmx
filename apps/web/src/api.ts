export type Channel = 'email'
export type Direction = 'inbound' | 'outbound'
export type Permission = 'read' | 'send'
export type MessageStatus = 'queued' | 'accepted' | 'delivered' | 'rejected' | 'uncertain'

export type Session = { user: { id: string; name: string; email: string } }
export type Organization = { id: string; name: string }
export type Member = {
  id: string
  userId: string
  role: string
  user: { name: string; email: string }
}
export type Health = { stage: string; commit: string }

export type MailboxAccess = {
  id: string
  organizationId: string
  name: string
  permissions: Permission[]
}

export type MessageSummary = {
  id: string
  threadId: string
  direction: Direction
  channel: Channel
  fromAddress: string
  to: string[]
  subject: string | null
  status: MessageStatus
  receivedAt: string | null
  createdAt: string
}

export type SendAttempt = {
  transport: string
  status: 'pending' | 'accepted' | 'rejected' | 'uncertain'
  providerMessageId: string | null
  errorCode: string | null
  attemptedAt: string
  settledAt: string | null
}

export type Message = MessageSummary & {
  cc: string[]
  bcc: string[]
  text: string
  html?: string | null
  attachments: { id: string; filename: string; contentType: string; size: number }[]
  sendAttempt: SendAttempt | null
  latestDeliveryEvent: { type: string; occurredAt: string } | null
}

export type Endpoint = { id: string; channel: Channel; address: string; transport: string | null }
export type AdminMailbox = { id: string; name: string; endpoints: Endpoint[] }
export type Agent = {
  id: string
  name: string
  disabledAt: string | null
  tokens: { id: string; prefix: string; createdAt: string }[]
}
export type Grant = {
  id: string
  agentId: string | null
  userId: string | null
  permission: Permission
  grantedAt: string
}

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}) {
  const response = await fetch(path, {
    method: init.method ?? 'GET',
    credentials: 'same-origin',
    headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const text = await response.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    if (response.ok) throw new Error('The response was not readable')
  }
  if (!response.ok)
    throw new ApiError(
      response.status,
      body?.error ??
        body?.message ??
        (response.statusText || `Messaging returned HTTP ${response.status}`)
    )
  return body as T
}
