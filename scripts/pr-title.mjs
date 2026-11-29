import { pathToFileURL } from 'node:url'

export const TITLE_TYPES = [
  'feat',
  'fix',
  'docs',
  'style',
  'refactor',
  'perf',
  'test',
  'build',
  'ci',
  'chore',
  'revert',
]
const TITLE_RULE = `Use type(scope): lowercase description, with an optional scope and ! for breaking changes. Types: ${TITLE_TYPES.join(', ')}. Maximum 100 characters; no surrounding whitespace or terminal period. Examples: feat(api): add message search; fix(db)!: correct migration`

export function parseTitle(title) {
  const match = /^(?<type>[a-z]+)(?:\((?<scope>[^()\r\n]+)\))?!?: (?<description>[^\r\n]+)$/u.exec(
    title
  )
  if (!match) return null
  const { type, scope, description } = match.groups
  const valid =
    TITLE_TYPES.includes(type) &&
    (scope === undefined || scope.trim().length > 0) &&
    title.length <= 100 &&
    title === title.trim() &&
    description === description.trim() &&
    description === description.toLowerCase() &&
    !description.endsWith('.')
  return valid ? { type, scope } : null
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const title = process.env.PR_TITLE ?? ''
  if (!parseTitle(title)) {
    console.error(`Invalid PR title: ${title}\n${TITLE_RULE}`)
    process.exitCode = 1
  }
}
