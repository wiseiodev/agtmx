import { useState } from 'react'
import { api, type Member } from './api.ts'
import { Button, errorText, Field } from './ui.tsx'

export function ManageMembers({
  organizationId,
  members,
  onRosterChanged,
}: {
  organizationId: string
  members: Member[]
  onRosterChanged: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [inviteUrl, setInviteUrl] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [error, setError] = useState<unknown>(null)

  async function invite(form: HTMLFormElement) {
    const data = new FormData(form)
    const email = String(data.get('email') ?? '').trim()
    const role = String(data.get('role') ?? 'member')
    setBusy(true)
    setError(null)
    setInviteUrl('')
    setCopyStatus('')
    try {
      const result = await api<{ url: string }>('/v1/admin/invitations', {
        method: 'POST',
        body: { organizationId, email, role },
      })
      setInviteUrl(result.url)
      form.reset()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-2 flex flex-col gap-3">
      <form
        className="flex flex-col gap-2 rounded-lg border border-line p-3"
        onSubmit={(event) => {
          event.preventDefault()
          invite(event.currentTarget)
        }}
      >
        <Field label="Invite email">
          {(id) => (
            <input
              id={id}
              name="email"
              type="email"
              required
              className="control"
              placeholder="colleague@example.org"
            />
          )}
        </Field>
        <Field label="Role">
          {(id) => (
            <select id={id} name="role" className="control" defaultValue="member">
              <option value="member">Member (review granted mailboxes)</option>
              <option value="admin">Admin (manage setup and grants)</option>
            </select>
          )}
        </Field>
        {error != null && (
          <p role="alert" className="text-sm text-danger">
            {errorText(error)}
          </p>
        )}
        <Button type="submit" variant="primary" busy={busy}>
          {busy ? 'Creating…' : 'Create invitation link'}
        </Button>
        {inviteUrl && (
          <>
            <Field label="Invitation link">
              {(id) => (
                <input
                  id={id}
                  className="control"
                  readOnly
                  value={inviteUrl}
                  onFocus={(event) => event.currentTarget.select()}
                />
              )}
            </Field>
            <Button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(inviteUrl)
                  setCopyStatus('Invitation link copied.')
                } catch {
                  setCopyStatus('Clipboard unavailable.')
                }
              }}
            >
              Copy invitation link
            </Button>
            {copyStatus && (
              <span role="status" className="text-sm text-soft">
                {copyStatus}
              </span>
            )}
          </>
        )}
      </form>
      <ul className="flex flex-col gap-2 rounded-lg border border-line p-3 text-sm">
        {members.map((entry) => {
          const isOwner = entry.role.split(',').includes('owner')
          return (
            <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate font-semibold">{entry.user.email}</p>
                <p className="text-xs text-soft">{entry.role}</p>
              </div>
              {!isOwner && (
                <Button
                  disabled={busy}
                  onClick={async () => {
                    if (
                      !window.confirm(
                        `Remove ${entry.user.email} from this organization and revoke their mailbox grants?`
                      )
                    )
                      return
                    setBusy(true)
                    setError(null)
                    try {
                      await api(`/v1/admin/members/${entry.id}`, { method: 'DELETE' })
                      onRosterChanged()
                    } catch (caught) {
                      setError(caught)
                    } finally {
                      setBusy(false)
                    }
                  }}
                >
                  Remove
                </Button>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
