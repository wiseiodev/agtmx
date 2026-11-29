import { config } from '../../../messaging.config.ts'

export function isMailboxAddress(address: string) {
  const [local, domain, extra] = address.toLowerCase().split('@')
  return (
    extra === undefined &&
    local.length <= 64 &&
    domain === config.mailDomain &&
    /^[a-z0-9!#$%&'*+/=?^`{|}~_-]+(?:\.[a-z0-9!#$%&'*+/=?^`{|}~_-]+)*$/.test(local)
  )
}

export function sesWireId(providerMessageId: string) {
  return `<${providerMessageId}@${config.region}.amazonses.com>`
}

export function attachmentName(input: string, needsExtension = false) {
  const name = input.replace(/[. ]+$/, '') || 'attachment'
  const dot = name.lastIndexOf('.')
  if (name.length <= 255 && (dot >= 0 || !needsExtension)) return name
  const suffix = dot >= 0 ? name.slice(dot) : ''
  // A suffix that fills the entire SES field cannot represent a file extension.
  const keepSuffix = suffix.length > 0 && suffix.length < 255
  const extension = keepSuffix ? suffix : needsExtension || suffix ? '.bin' : ''
  const stem = keepSuffix ? name.slice(0, dot) : name
  return stem.slice(0, 255 - extension.length).replace(/[\uD800-\uDBFF]$/, '') + extension
}
