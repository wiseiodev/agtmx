const { spawnSync } = require('node:child_process')

const issueFooterLinePattern =
  /^(?:[Cc]lose|[Cc]loses|[Cc]losed|[Cc]losing|[Ff]ix|[Ff]ixes|[Ff]ixed|[Ff]ixing|[Rr]esolve|[Rr]esolves|[Rr]esolved|[Rr]esolving|[Cc]omplete|[Cc]ompletes|[Cc]ompleted|[Cc]ompleting|[Ii]mplement|[Ii]mplements|[Ii]mplemented|[Ii]mplementing|[Rr]ef|[Rr]efs|[Rr]eferences|[Pp]art of|[Cc]ontributes to|[Tt]owards|[Uu]pdates|[Rr]elated to|[Rr]elates to)\s+(?:[\w.-]+\/[\w.-]+)?#\d+(?:,\s*(?:[\w.-]+\/[\w.-]+)?#\d+)*$/
const conventionalTrailerPattern = /^(?:BREAKING[ -]CHANGE|[A-Za-z][A-Za-z-]*)(?: #\d+)?: .+$/

module.exports = {
  extends: ['@commitlint/config-conventional'],
  defaultIgnores: false,
  plugins: [
    {
      rules: {
        'github-issue-footer': (parsed) => [
          hasIssueFooter(parsed.raw ?? ''),
          'commit footer must include exactly one GitHub issue line like "Closes #12"',
        ],
      },
    },
  ],
  rules: {
    'body-leading-blank': [2, 'always'],
    'footer-leading-blank': [2, 'always'],
    'github-issue-footer': [2, 'always'],
    'header-max-length': [2, 'always', 100],
    'subject-case': [2, 'always', 'lower-case'],
    'subject-empty': [2, 'never'],
    'type-empty': [2, 'never'],
  },
}

function gitCommentPrefix() {
  const settings = spawnSync(
    'git',
    ['config', '--get-regexp', String.raw`^core\.comment(char|string)$`],
    { encoding: 'utf8' }
  ).stdout?.trim()
  const value = settings?.split('\n').at(-1)?.split(' ').slice(1).join(' ')
  return value && value !== 'auto' ? value : '#'
}

function hasIssueFooter(raw) {
  const commentPrefix = gitCommentPrefix()
  const messageLines = raw.replace(/\r\n?/g, '\n').split('\n')
  const end = messageLines.indexOf(
    `${commentPrefix} ------------------------ >8 ------------------------`
  )
  const normalized = (end === -1 ? messageLines : messageLines.slice(0, end))
    .filter((line) => !line.startsWith(commentPrefix))
    .join('\n')
  const lines = trailingFooterBlock(normalized)
    .split('\n')
    .filter((line) => line.trim().length > 0)
  const matchingIssueLines = lines
    .map((line) => line.trim())
    .filter((line) => issueFooterLinePattern.test(line))
  let hasIssueLine = false
  let previousLineAllowsContinuation = false

  const hasOnlyValidFooterLines = lines.every((line) => {
    if (/^[\t ]+/.test(line)) {
      return previousLineAllowsContinuation
    }

    const trimmedLine = line.trim()
    if (issueFooterLinePattern.test(trimmedLine)) {
      hasIssueLine = true
      previousLineAllowsContinuation = false
      return true
    }

    if (conventionalTrailerPattern.test(trimmedLine)) {
      previousLineAllowsContinuation = true
      return true
    }

    previousLineAllowsContinuation = false
    return false
  })

  return hasIssueLine && hasOnlyValidFooterLines && matchingIssueLines.length === 1
}

function trailingFooterBlock(normalized) {
  const paragraphs = normalized.trim().split(/\n{2,}/)
  let footerBlock = paragraphs.pop() ?? ''
  while (paragraphs.length > 0 && isTrailerOnlyParagraph(paragraphs.at(-1))) {
    footerBlock = `${paragraphs.pop()}\n${footerBlock}`
  }
  return footerBlock
}

function isTrailerOnlyParagraph(paragraph) {
  const lines = paragraph.split('\n').filter((line) => line.trim().length > 0)
  return (
    lines.length > 0 &&
    lines.every(
      (line, index) =>
        conventionalTrailerPattern.test(line) ||
        issueFooterLinePattern.test(line) ||
        (index > 0 && /^[\t ]+/.test(line))
    )
  )
}
