import { createHash, randomBytes } from 'node:crypto'

export function createAgentToken() {
  const token = `agtmx_${randomBytes(32).toString('base64url')}`
  return { token, tokenHash: hashToken(token), prefix: token.slice(0, 12) }
}

export function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}
