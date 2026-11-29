import { createHash } from 'node:crypto'
import { finished } from 'node:stream/promises'
import { escapeAttribute } from 'entities'
import type { Token } from 'parse5'
import { SAXParser } from 'parse5-sax-parser'

export async function inlineEmail(html: string | null, files: { contentId: string | null }[]) {
  const ids = new Map<string, string>()
  const displayed = new Set<string>()
  for (const { contentId } of files) {
    if (contentId)
      ids.set(
        contentId,
        contentId.length > 78 ? createHash('sha256').update(contentId).digest('hex') : contentId
      )
  }
  if (!html || !ids.size) return { html, ids, displayed }

  function cid(url: string, display: boolean) {
    const value = url.trim()
    if (!/^cid:/i.test(value)) return url
    let target: string
    try {
      target = decodeURIComponent(value.slice(4))
    } catch {
      return url
    }
    const replacement = ids.get(target)
    if (!replacement) return url
    if (display) displayed.add(target)
    return target === replacement ? url : `cid:${replacement}`
  }

  function css(value: string) {
    return value.replace(/\burl\(\s*(["']?)([^"'()]*?)\1\s*\)/gi, (whole, _quote, url: string) => {
      const target = cid(url, true)
      return target === url ? whole : `url("${target}")`
    })
  }

  const edits: { start: number; end: number; value: string }[] = []
  const parser = new SAXParser({ sourceCodeLocationInfo: true })
  let inStyle = false
  parser.on('startTag', (tag) => {
    inStyle = tag.tagName === 'style'
    const location: Token.LocationWithAttributes | null | undefined = tag.sourceCodeLocation
    for (const attr of tag.attrs) {
      const name = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name
      const loc = location?.attrs?.[name]
      if (!loc) continue
      let value = attr.value
      if (name === 'style') value = css(value)
      else if (name === 'srcset' || name === 'imagesrcset')
        value = value.replace(
          /(^|,)(\s*)([^\s,]+)/g,
          (_all, comma, space, url: string) => comma + space + cid(url, true)
        )
      else if (['src', 'href', 'xlink:href', 'background', 'poster', 'data'].includes(name))
        value = cid(
          value,
          !['href', 'xlink:href'].includes(name) || ['image', 'use'].includes(tag.tagName)
        )
      if (value !== attr.value)
        edits.push({
          start: loc.startOffset,
          end: loc.endOffset,
          value: `${name}="${escapeAttribute(value)}"`,
        })
    }
  })
  parser.on('endTag', () => {
    inStyle = false
  })
  parser.on('text', (token) => {
    if (!inStyle || !token.sourceCodeLocation) return
    const value = css(token.text)
    if (value !== token.text)
      edits.push({
        start: token.sourceCodeLocation.startOffset,
        end: token.sourceCodeLocation.endOffset,
        value,
      })
  })
  parser.end(html)
  await finished(parser)
  let end = 0
  const pieces: string[] = []
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (edit.start < end) continue
    pieces.push(html.slice(end, edit.start), edit.value)
    end = edit.end
  }
  pieces.push(html.slice(end))
  return { html: pieces.join(''), ids, displayed }
}
