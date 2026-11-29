import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react'
import { ApiError } from './api.ts'
import type { Tone } from './status.ts'

export function useLoad<T>(load: () => Promise<T>) {
  const [state, setState] = useState<{
    from?: () => Promise<T>
    data?: T
    error?: unknown
    loading: boolean
  }>({ loading: true })
  const latest = useRef(0)
  const reload = useCallback(() => {
    const id = ++latest.current
    setState((previous) => ({ ...previous, error: undefined, loading: true }))
    load().then(
      (data) => id === latest.current && setState({ from: load, data, loading: false }),
      (error: unknown) => id === latest.current && setState({ from: load, error, loading: false })
    )
  }, [load])
  useEffect(() => {
    reload()
    return () => {
      latest.current++
    }
  }, [reload])
  const current = state.from === load
  return {
    data: current ? state.data : undefined,
    error: current ? state.error : undefined,
    loading: !current || state.loading,
    reload,
  }
}

export type Page<T> = { messages: T[]; nextCursor: string | null }

export function usePages<T>(load: (cursor: string | null) => Promise<Page<T>>) {
  const first = useLoad(useCallback(() => load(null), [load]))
  const active = useRef(load)
  useEffect(() => {
    active.current = load
  }, [load])
  const [older, setOlder] = useState<{ from: typeof load; items: T[]; cursor: string | null }>()
  const [more, setMore] = useState<{ from: typeof load; loading: boolean; error: unknown }>()
  const own = older?.from === load ? older : undefined
  const items = first.data ? [...first.data.messages, ...(own?.items ?? [])] : []
  const cursor = own ? own.cursor : (first.data?.nextCursor ?? null)
  const moreState = more?.from === load ? more : { loading: false, error: null }

  async function loadMore() {
    const from = load
    setMore({ from, loading: true, error: null })
    try {
      const page = await from(cursor)
      if (from !== active.current) return
      setOlder((previous) => ({
        from,
        items: [...(previous?.from === from ? previous.items : []), ...page.messages],
        cursor: page.nextCursor,
      }))
      setMore({ from, loading: false, error: null })
    } catch (error) {
      if (from === active.current) setMore({ from, loading: false, error })
    }
  }

  return { first, items, cursor, loadMore, more: moreState }
}

const buttonStyles = {
  primary: 'bg-navy text-white hover:bg-navy-hover',
  secondary: 'border border-line bg-white text-navy hover:bg-canvas',
  danger: 'bg-danger text-white hover:bg-[#9c1d25]',
}

export function Button({
  variant = 'secondary',
  busy = false,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: keyof typeof buttonStyles
  busy?: boolean
}) {
  return (
    <button
      type="button"
      {...props}
      aria-busy={busy || undefined}
      disabled={props.disabled || busy}
      className={`focus-ring inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-lg px-4 text-sm font-semibold disabled:cursor-not-allowed disabled:bg-canvas disabled:text-muted lg:h-10 ${buttonStyles[variant]} ${props.className ?? ''}`}
    >
      {children}
    </button>
  )
}

const toneStyles: Record<Tone, string> = {
  neutral: 'bg-white text-navy ring-1 ring-line ring-inset',
  good: 'bg-[#e3f2eb] text-green-dark',
  attention: 'bg-[#fdf6ec] text-attention',
  danger: 'bg-[#f9e3e4] text-danger',
}

export function Chip({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex h-6 shrink-0 items-center rounded-full px-2.5 text-xs font-semibold whitespace-nowrap ${toneStyles[tone]}`}
    >
      {children}
    </span>
  )
}

export function outcomeUnknown(error: unknown) {
  return !(error instanceof ApiError) || error.status >= 500
}

export const unknownOutcomeText =
  'Messaging did not confirm the result. The change may have been saved. Close this and check the current state before you try again.'

export function errorText(error: unknown) {
  if (!(error instanceof ApiError)) return 'Messaging could not be reached. Check your connection.'
  if (error.status === 401) return 'Your session ended. Sign in again.'
  return error.message
}

export function Notice({
  tone = 'danger',
  title,
  children,
  onRetry,
}: {
  tone?: Tone
  title: string
  children?: ReactNode
  onRetry?: () => void
}) {
  const border =
    tone === 'danger' ? 'border-danger' : tone === 'attention' ? 'border-attention' : 'border-line'
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      className={`rounded-lg border bg-white p-4 ${border}`}
    >
      <p className="text-sm font-semibold text-navy">{title}</p>
      {children && <div className="mt-1 text-sm text-soft">{children}</div>}
      {onRetry && (
        <Button className="mt-3" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  )
}

export function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (error instanceof ApiError && error.status === 401) {
    return (
      <Notice title="Your session ended">
        <a href="/sign-in" className="focus-ring rounded font-semibold text-navy underline">
          Sign in again
        </a>
      </Notice>
    )
  }
  return (
    <Notice title="This did not load" onRetry={onRetry}>
      {errorText(error)}
    </Notice>
  )
}

const SKELETON_ROWS = ['a', 'b', 'c', 'd', 'e']

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div aria-hidden="true" className="flex flex-col gap-2">
      {SKELETON_ROWS.slice(0, rows).map((row) => (
        <div key={row} className="h-14 animate-pulse rounded-lg bg-white" />
      ))}
    </div>
  )
}

export function Segmented<T extends string>({
  label,
  name,
  value,
  options,
  onChange,
}: {
  label: string
  name: string
  value: T
  options: { value: T; label: string }[]
  onChange: (value: T) => void
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-1">
      <legend className="mb-1 text-xs font-semibold text-soft">{label}</legend>
      <div className="inline-flex rounded-lg border border-line bg-canvas p-0.5">
        {options.map((option) => (
          <label
            key={option.value}
            className="relative flex h-10 cursor-pointer items-center rounded-md px-3 text-sm font-semibold text-soft has-checked:bg-white has-checked:text-navy has-checked:shadow-sm has-focus-visible:outline-2 has-focus-visible:outline-green lg:h-9"
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
              className="sr-only"
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

export function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId()
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-sm font-semibold text-navy">
        {label}
      </label>
      {children(id)}
    </div>
  )
}

export type Confirmation = {
  title: string
  facts: [string, string][]
  consequence: string
  action: string
  danger?: boolean
  staleHint?: boolean
  run: () => Promise<unknown>
}

export function ConfirmDialog({
  confirmation,
  onClose,
}: {
  confirmation: Confirmation | null
  onClose: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (confirmation && !dialog.open) {
      setError(null)
      dialog.showModal()
    }
    if (!confirmation && dialog.open) dialog.close()
  }, [confirmation])

  async function confirm() {
    if (!confirmation) return
    setBusy(true)
    setError(null)
    try {
      await confirmation.run()
      onClose()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      ref={ref}
      aria-labelledby="confirm-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onClose()
      }}
      className="m-auto w-[min(100%-2rem,28rem)] rounded-xl border-2 border-navy p-0 text-navy backdrop:bg-navy/40"
    >
      {confirmation && (
        <div className="flex flex-col">
          <h2 id="confirm-title" className="bg-navy p-4 text-xl font-bold text-white">
            {confirmation.title}
          </h2>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 border-b-2 border-line p-4 text-sm">
            {confirmation.facts.map(([term, value]) => (
              <div key={term} className="contents">
                <dt className="font-semibold text-soft">{term}</dt>
                <dd className="min-w-0 font-semibold break-words">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="p-4 text-base font-semibold">{confirmation.consequence}</p>
          {error != null && (
            <div className="px-4 pb-4">
              <Notice
                title={outcomeUnknown(error) ? 'The result is unknown' : 'The change was not saved'}
              >
                {outcomeUnknown(error)
                  ? unknownOutcomeText
                  : confirmation.staleHint &&
                      error instanceof ApiError &&
                      [404, 409].includes(error.status)
                    ? `${error.message}. Someone may have changed this already. Cancel to see the current state.`
                    : errorText(error)}
              </Notice>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2 border-t-2 border-line p-4">
            <Button onClick={() => onClose()} disabled={busy}>
              {error != null && outcomeUnknown(error) ? 'Close and check' : 'Cancel'}
            </Button>
            {!outcomeUnknown(error) || error == null ? (
              <Button
                variant={confirmation.danger ? 'danger' : 'primary'}
                busy={busy}
                onClick={confirm}
              >
                {busy ? 'Saving…' : confirmation.action}
              </Button>
            ) : null}
          </div>
        </div>
      )}
    </dialog>
  )
}

export function formatTime(value: string | null) {
  if (!value) return ''
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value)
  )
}
