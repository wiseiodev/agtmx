import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ApiError,
  api,
  type Direction,
  type MailboxAccess,
  type Message,
  type MessageSummary,
} from './api.ts'
import { routeHash } from './routes.ts'
import { attemptName, delivery, ladder, type Step, transportNote } from './status.ts'
import {
  Button,
  Chip,
  errorText,
  formatTime,
  LoadError,
  Notice,
  type Page,
  Segmented,
  Skeleton,
  useLoad,
  usePages,
} from './ui.tsx'

type Filter<T> = T | 'all'

export function Review({
  mailboxId,
  threadId,
  messageId,
}: {
  mailboxId?: string
  threadId?: string
  messageId?: string
}) {
  const mailboxes = useLoad(useCallback(() => api<MailboxAccess[]>('/v1/mailboxes'), []))
  const mailbox = mailboxes.data?.find((entry) => entry.id === mailboxId)
  const readable = mailbox?.permissions.includes('read') ?? false
  const lost = mailboxes.error
    ? mailboxes.error
    : mailboxes.data && !readable
      ? new ApiError(mailbox ? 403 : 404, RAIL_DENIAL)
      : undefined
  const open = readable && threadId && messageId ? { threadId, messageId } : undefined
  const pane = open ? 'thread' : mailboxId ? 'list' : 'mailboxes'
  const [checking, setChecking] = useState<string>()
  const selected = useRef(mailboxId)
  useEffect(() => {
    selected.current = mailboxId
  }, [mailboxId])
  const recheck = mailboxes.reload
  const accessChanged = useCallback(() => {
    if (mailboxId !== selected.current) return
    setChecking(mailboxId)
    recheck()
  }, [mailboxId, recheck])
  useEffect(() => {
    if (checking && !mailboxes.loading) setChecking(undefined)
  }, [checking, mailboxes.loading])

  return (
    <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
      <section
        aria-labelledby="mailboxes-title"
        className={`flex flex-col gap-3 border-line bg-white p-4 lg:w-72 lg:shrink-0 lg:overflow-y-auto lg:border-r ${pane === 'mailboxes' ? '' : 'max-lg:hidden'}`}
      >
        <h1 id="mailboxes-title" className="text-xl font-bold">
          Mailboxes
        </h1>
        <p className="text-sm text-soft">
          Review only. This console cannot send, reply to, or replay a message.
        </p>
        {mailboxes.error ? (
          <LoadError error={mailboxes.error} onRetry={mailboxes.reload} />
        ) : !mailboxes.data ? (
          <Skeleton />
        ) : mailboxes.data.length === 0 ? (
          <Notice tone="neutral" title="No mailboxes to review">
            You hold no grant for any mailbox. Ask an owner or admin of your organization for read
            access.
          </Notice>
        ) : (
          <ul className="flex flex-col gap-1">
            {mailboxes.data.map((entry) => (
              <li key={entry.id}>
                <a
                  href={routeHash('review', entry.id)}
                  aria-current={entry.id === mailboxId ? 'page' : undefined}
                  className="focus-ring flex min-h-11 items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm font-semibold hover:bg-canvas aria-[current=page]:bg-canvas aria-[current=page]:ring-1 aria-[current=page]:ring-navy"
                >
                  <span className="min-w-0 truncate">{entry.name}</span>
                  <AccessChip permissions={entry.permissions} />
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
      {mailboxId && (
        <MessageList
          key={mailboxId}
          mailboxId={mailboxId}
          mailbox={mailbox}
          selectedMessage={messageId}
          hidden={pane !== 'list'}
          lost={lost}
          checking={checking === mailboxId}
          onAccessChanged={accessChanged}
        />
      )}
      {mailboxId && open && (
        <Thread
          key={open.messageId}
          mailboxId={mailboxId}
          messageId={open.messageId}
          mailboxName={mailbox?.name}
          checking={checking === mailboxId}
          onAccessChanged={accessChanged}
        />
      )}
      {!open && (!mailboxId || readable) && (
        <div className="flex flex-1 items-center justify-center p-6 text-sm text-soft max-lg:hidden">
          {mailboxId
            ? 'Choose a message to open it with its thread.'
            : 'Choose a mailbox to review its messages.'}
        </div>
      )}
    </div>
  )
}

function AccessChip({ permissions }: { permissions: string[] }) {
  return permissions.includes('read') ? (
    <Chip>Read access</Chip>
  ) : (
    <Chip tone="attention">No read access</Chip>
  )
}

function MessageList({
  mailboxId,
  mailbox,
  selectedMessage,
  hidden,
  lost,
  checking,
  onAccessChanged,
}: {
  mailboxId: string
  mailbox?: MailboxAccess
  selectedMessage?: string
  hidden: boolean
  lost?: unknown
  checking: boolean
  onAccessChanged: () => void
}) {
  const [direction, setDirection] = useState<Filter<Direction>>('all')
  const list = usePages(
    useCallback(
      (cursor: string | null) => {
        const params = new URLSearchParams({ limit: '25' })
        if (direction !== 'all') params.set('direction', direction)
        if (cursor) params.set('cursor', cursor)
        return api<Page<MessageSummary>>(`/v1/mailboxes/${mailboxId}/messages?${params}`)
      },
      [mailboxId, direction]
    )
  )
  const { first } = list
  useEffect(() => {
    if (denied(first.error) || denied(list.more.error)) onAccessChanged()
  }, [first.error, list.more.error, onAccessChanged])
  const error = lost ?? first.error
  const railDenies = lost instanceof ApiError && lost.message === RAIL_DENIAL
  useEffect(() => {
    if (railDenies && first.data) onAccessChanged()
  }, [railDenies, first.data, onAccessChanged])

  return (
    <section
      aria-labelledby="messages-title"
      className={`flex min-w-0 flex-col gap-3 border-line p-4 lg:w-[26rem] lg:shrink-0 lg:overflow-y-auto lg:border-r ${hidden ? 'max-lg:hidden' : ''}`}
    >
      <a
        href={routeHash('review')}
        className="focus-ring inline-flex min-h-11 items-center self-start rounded text-sm font-semibold text-soft underline lg:hidden"
      >
        Mailboxes
      </a>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="messages-title" className="min-w-0 truncate text-xl font-bold">
          {mailbox?.name ?? 'Messages'}
        </h2>
        {mailbox && <AccessChip permissions={mailbox.permissions} />}
      </div>
      {!error && (
        <div className="flex flex-wrap gap-3">
          <Segmented
            label="Direction"
            name="direction"
            value={direction}
            onChange={setDirection}
            options={[
              { value: 'all', label: 'All' },
              { value: 'inbound', label: 'Inbox' },
              { value: 'outbound', label: 'Outbox' },
            ]}
          />
        </div>
      )}
      {error ? (
        <AccessError
          error={error}
          onRetry={() => {
            onAccessChanged()
            first.reload()
          }}
        />
      ) : !first.data || checking ? (
        <Skeleton rows={5} />
      ) : list.items.length === 0 ? (
        <Notice tone="neutral" title="No messages match these filters">
          Change the direction to see other messages.
        </Notice>
      ) : (
        <>
          <ul aria-busy={first.loading} className="flex flex-col gap-1">
            {list.items.map((message) => (
              <li key={message.id}>
                <MessageRow
                  message={message}
                  selected={message.id === selectedMessage}
                  href={routeHash('review', mailboxId, message.threadId, message.id)}
                />
              </li>
            ))}
          </ul>
          <MoreButton list={list} label="Load older messages" done="No older messages." />
        </>
      )}
    </section>
  )
}

function MoreButton({
  list,
  label,
  done,
}: {
  list: ReturnType<typeof usePages>
  label: string
  done: string
}) {
  return (
    <>
      {list.more.error != null && <LoadError error={list.more.error} onRetry={list.loadMore} />}
      {list.cursor ? (
        <Button busy={list.more.loading} onClick={list.loadMore}>
          {list.more.loading ? 'Loading…' : label}
        </Button>
      ) : (
        <p className="text-center text-sm text-muted">{done}</p>
      )}
    </>
  )
}

const RAIL_DENIAL = 'The mailbox list shows no read access'

function denied(error: unknown) {
  return (
    error instanceof ApiError &&
    (error.status === 403 || (error.status === 404 && error.message === 'Mailbox not found'))
  )
}

function isRailDenial(error: ApiError) {
  return error.message === RAIL_DENIAL
}

function AccessError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (error instanceof ApiError && error.status === 403) {
    return (
      <Notice tone="attention" title="You hold no read grant for this mailbox" onRetry={onRetry}>
        An owner or admin can grant read access in Setup. Until then, this console cannot show its
        messages.
      </Notice>
    )
  }
  if (error instanceof ApiError && error.status === 404 && !denied(error) && !isRailDenial(error)) {
    return (
      <Notice tone="attention" title={error.message}>
        The link may be wrong, or the item no longer exists. The rest of this mailbox is unchanged.
      </Notice>
    )
  }
  if (error instanceof ApiError && error.status === 404) {
    return (
      <Notice tone="attention" title="This mailbox is not available to you" onRetry={onRetry}>
        Your access may have been revoked. Mailboxes you can still read are listed under Mailboxes.
      </Notice>
    )
  }
  return <LoadError error={error} onRetry={onRetry} />
}

function counterpart(message: MessageSummary) {
  if (message.direction === 'inbound') return message.fromAddress
  const [first, ...rest] = message.to
  return rest.length ? `${first} +${rest.length}` : first
}

function MessageRow({
  message,
  selected,
  href,
}: {
  message: MessageSummary
  selected: boolean
  href: string
}) {
  const status = delivery(message)
  return (
    <a
      href={href}
      aria-current={selected ? 'true' : undefined}
      className="focus-ring flex flex-col gap-1 rounded-lg border border-line bg-white p-3 hover:border-control aria-[current=true]:ring-2 aria-[current=true]:ring-navy"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 truncate text-sm font-semibold">
          {message.direction === 'inbound' ? 'From ' : 'To '}
          {counterpart(message)}
        </p>
        <Chip tone={status.tone}>{status.label}</Chip>
      </div>
      <p className="truncate text-sm text-soft">{message.subject || '(No subject)'}</p>
      <p className="font-mono text-xs text-muted">
        Email · {message.direction === 'inbound' ? 'Inbox' : 'Outbox'} ·{' '}
        {formatTime(message.receivedAt ?? message.createdAt)}
      </p>
    </a>
  )
}

function Thread({
  mailboxId,
  messageId,
  mailboxName,
  checking,
  onAccessChanged,
}: {
  mailboxId: string
  messageId: string
  mailboxName?: string
  checking: boolean
  onAccessChanged: () => void
}) {
  const opened = useLoad(
    useCallback(
      () => api<Message>(`/v1/mailboxes/${mailboxId}/messages/${messageId}`),
      [mailboxId, messageId]
    )
  )
  useEffect(() => {
    if (denied(opened.error)) onAccessChanged()
  }, [opened.error, onAccessChanged])
  const titleRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (matchMedia('(max-width: 63.999rem)').matches) titleRef.current?.focus()
  }, [])
  const message = opened.data
  const title = message?.subject || 'Email thread'

  return (
    <section
      aria-labelledby="thread-title"
      hidden={checking}
      className="flex min-w-0 flex-1 flex-col gap-4 p-4 lg:overflow-y-auto lg:p-6"
    >
      <button
        type="button"
        onClick={() => {
          location.hash = routeHash('review', mailboxId)
        }}
        className="focus-ring inline-flex min-h-11 items-center self-start rounded text-sm font-semibold text-soft underline lg:hidden"
      >
        Back to {mailboxName ?? 'messages'}
      </button>
      <h2
        id="thread-title"
        ref={titleRef}
        tabIndex={-1}
        className="text-xl font-bold break-words outline-none"
      >
        {message ? title : 'Message'}
      </h2>
      {opened.error ? (
        <AccessError error={opened.error} onRetry={opened.reload} />
      ) : !message ? (
        <Skeleton rows={2} />
      ) : (
        <>
          <article className="flex flex-col gap-3 rounded-xl border border-control bg-white p-4">
            <MessageHeader message={message} />
            <MessageBody
              mailboxId={mailboxId}
              message={message}
              onAccessChanged={onAccessChanged}
            />
          </article>
          <ThreadRest mailboxId={mailboxId} message={message} onAccessChanged={onAccessChanged} />
        </>
      )}
    </section>
  )
}

function ThreadRest({
  mailboxId,
  message,
  onAccessChanged,
}: {
  mailboxId: string
  message: Message
  onAccessChanged: () => void
}) {
  const rest = usePages(
    useCallback(
      (cursor: string | null) => {
        const params = new URLSearchParams({ threadId: message.threadId, limit: '20' })
        if (cursor) params.set('cursor', cursor)
        return api<Page<MessageSummary>>(`/v1/mailboxes/${mailboxId}/messages?${params}`)
      },
      [mailboxId, message.threadId]
    )
  )
  useEffect(() => {
    if (denied(rest.first.error) || denied(rest.more.error)) onAccessChanged()
  }, [rest.first.error, rest.more.error, onAccessChanged])
  const others = rest.items.filter((summary) => summary.id !== message.id)
  return (
    <section aria-labelledby="rest-title" className="flex flex-col gap-2">
      <h3 id="rest-title" className="text-base font-bold">
        Rest of this thread
      </h3>
      {rest.first.error ? (
        <AccessError error={rest.first.error} onRetry={rest.first.reload} />
      ) : !rest.first.data ? (
        <Skeleton rows={2} />
      ) : others.length === 0 ? (
        <p className="text-sm text-soft">This message is the only one in its thread.</p>
      ) : (
        <>
          <ol className="flex flex-col gap-2">
            {others.map((summary) => (
              <li key={summary.id}>
                <ThreadItem
                  mailboxId={mailboxId}
                  summary={summary}
                  onAccessChanged={onAccessChanged}
                />
              </li>
            ))}
          </ol>
          <MoreButton list={rest} label="Load earlier messages" done="Start of the thread." />
        </>
      )}
    </section>
  )
}

function ThreadItem({
  mailboxId,
  summary,
  onAccessChanged,
}: {
  mailboxId: string
  summary: MessageSummary
  onAccessChanged: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const status = delivery(summary)
  const panel = `thread-item-${summary.id}`
  return (
    <div className="rounded-xl border border-line bg-white">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panel}
        onClick={() => setExpanded((open) => !open)}
        className="focus-ring flex w-full flex-wrap items-center justify-between gap-2 rounded-xl p-3 text-left hover:bg-canvas"
      >
        <span className="min-w-0 text-sm">
          <span className="block truncate font-semibold">
            {summary.direction === 'inbound' ? 'From ' : 'To '}
            {counterpart(summary)}
          </span>
          <span className="block truncate text-soft">{summary.subject || '(No subject)'}</span>
          <span className="block font-mono text-xs text-muted">
            {formatTime(summary.receivedAt ?? summary.createdAt)}
          </span>
        </span>
        <Chip tone={status.tone}>{status.label}</Chip>
      </button>
      {expanded && (
        <div id={panel} className="flex flex-col gap-3 border-t border-line p-3">
          <ThreadItemDetail
            mailboxId={mailboxId}
            messageId={summary.id}
            onAccessChanged={onAccessChanged}
          />
        </div>
      )}
    </div>
  )
}

function ThreadItemDetail({
  mailboxId,
  messageId,
  onAccessChanged,
}: {
  mailboxId: string
  messageId: string
  onAccessChanged: () => void
}) {
  const detail = useLoad(
    useCallback(
      () => api<Message>(`/v1/mailboxes/${mailboxId}/messages/${messageId}`),
      [mailboxId, messageId]
    )
  )
  useEffect(() => {
    if (denied(detail.error)) onAccessChanged()
  }, [detail.error, onAccessChanged])
  if (detail.error) return <AccessError error={detail.error} onRetry={detail.reload} />
  if (!detail.data) return <Skeleton rows={1} />
  return (
    <>
      <MessageHeader message={detail.data} chip={false} />
      <MessageBody mailboxId={mailboxId} message={detail.data} onAccessChanged={onAccessChanged} />
    </>
  )
}

function MessageHeader({ message, chip = true }: { message: Message; chip?: boolean }) {
  const status = delivery(message)
  const inbound = message.direction === 'inbound'
  return (
    <header className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 text-sm">
        <p className="font-semibold break-words">
          {inbound ? `From ${message.fromAddress}` : `To ${message.to.join(', ')}`}
        </p>
        {(!inbound || message.to.length > 0) && (
          <p className="text-soft break-words">
            {inbound ? `To ${message.to.join(', ')}` : `From ${message.fromAddress}`}
          </p>
        )}
        {message.cc.length > 0 && (
          <p className="text-soft break-words">Cc {message.cc.join(', ')}</p>
        )}
        {message.bcc.length > 0 && (
          <p className="text-soft break-words">Bcc {message.bcc.join(', ')}</p>
        )}
        <p className="font-mono text-xs text-muted">
          {formatTime(message.receivedAt ?? message.createdAt)}
        </p>
      </div>
      {chip && <Chip tone={status.tone}>{status.label}</Chip>}
    </header>
  )
}

function MessageBody({
  mailboxId,
  message,
  onAccessChanged,
}: {
  mailboxId: string
  message: Message
  onAccessChanged: () => void
}) {
  const status = delivery(message)
  const note = transportNote(message.sendAttempt?.transport)
  return (
    <div className="flex flex-col gap-3">
      {message.text ? (
        <p className="text-sm whitespace-pre-wrap break-words">{message.text}</p>
      ) : message.html ? (
        <p className="text-sm text-soft">
          This message has an HTML body only. Fetch it through the API to read the HTML content.
        </p>
      ) : null}
      {message.attachments.length > 0 && (
        <Attachments mailboxId={mailboxId} message={message} onAccessChanged={onAccessChanged} />
      )}
      {message.direction === 'outbound' && (
        <div className="flex flex-col gap-2 rounded-lg bg-canvas p-3 text-sm">
          <DeliveryLadder steps={ladder(message.status, message.sendAttempt?.status)} />
          <p className="font-semibold">{status.detail}</p>
          {note && <p className="text-soft">{note}</p>}
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            <dt className="text-soft">Send attempt</dt>
            <dd>
              {message.sendAttempt ? attemptName[message.sendAttempt.status] : 'None recorded'}
            </dd>
            {message.sendAttempt?.providerMessageId && (
              <>
                <dt className="text-soft">Provider id</dt>
                <dd className="font-mono text-xs break-all">
                  {message.sendAttempt.providerMessageId}
                </dd>
              </>
            )}
            <dt className="text-soft">Latest event</dt>
            <dd>
              {message.latestDeliveryEvent
                ? `${message.latestDeliveryEvent.type.replaceAll('_', ' ')}, ${formatTime(message.latestDeliveryEvent.occurredAt)}`
                : 'None yet'}
            </dd>
          </dl>
        </div>
      )}
    </div>
  )
}

const stepStyles: Record<Step['state'], string> = {
  done: 'border-navy bg-navy text-white',
  open: 'border-control bg-white text-muted',
  stopped: 'border-line bg-canvas text-muted line-through',
  attention: 'border-attention bg-[#fdf6ec] text-attention',
  danger: 'border-danger bg-[#f9e3e4] text-danger',
}

const stepNames: Record<Step['state'], string | null> = {
  done: 'done',
  open: 'not yet',
  stopped: 'did not happen',
  attention: null,
  danger: null,
}

function DeliveryLadder({ steps }: { steps: Step[] }) {
  return (
    <ol aria-label="Delivery" className="flex flex-wrap items-center gap-1">
      {steps.map((step, index) => (
        <li key={step.label} className="flex items-center gap-1">
          {index > 0 && <span aria-hidden="true" className="h-px w-3 bg-muted max-sm:hidden" />}
          <span
            className={`inline-flex h-7 items-center rounded-full border px-3 text-xs font-semibold ${stepStyles[step.state]}`}
          >
            {step.label}
            {stepNames[step.state] && <span className="sr-only">, {stepNames[step.state]}</span>}
          </span>
        </li>
      ))}
    </ol>
  )
}

function Attachments({
  mailboxId,
  message,
  onAccessChanged,
}: {
  mailboxId: string
  message: Message
  onAccessChanged: () => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  async function download(attachmentId: string) {
    setBusy(attachmentId)
    setError(null)
    try {
      const { url } = await api<{ url: string }>(
        `/v1/mailboxes/${mailboxId}/messages/${message.id}/attachments/${attachmentId}`
      )
      location.assign(url)
    } catch (caught) {
      setError(caught)
      if (denied(caught)) onAccessChanged()
    } finally {
      setBusy(null)
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-wrap gap-2">
        {message.attachments.map((file) => (
          <li key={file.id}>
            <Button busy={busy === file.id} onClick={() => download(file.id)}>
              {file.filename}
              <span className="font-mono text-xs text-muted">{Math.ceil(file.size / 1024)} KB</span>
            </Button>
          </li>
        ))}
      </ul>
      {error != null && <Notice title="The download did not start">{errorText(error)}</Notice>}
    </div>
  )
}
