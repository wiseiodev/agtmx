import { useEffect, useState } from 'react'

type Route = {
  page: 'review' | 'setup'
  mailboxId?: string
  threadId?: string
  messageId?: string
}

function parseRoute(): Route {
  const [page, mailboxId, threadId, messageId] = location.hash.replace(/^#\/?/, '').split('/')
  return { page: page === 'setup' ? 'setup' : 'review', mailboxId, threadId, messageId }
}

export function routeHash(page: Route['page'], ...ids: string[]) {
  return `#/${[page, ...ids].join('/')}`
}

export function useRoute() {
  const [route, setRoute] = useState(parseRoute)
  useEffect(() => {
    const update = () => setRoute(parseRoute())
    addEventListener('hashchange', update)
    return () => removeEventListener('hashchange', update)
  }, [])
  return route
}
