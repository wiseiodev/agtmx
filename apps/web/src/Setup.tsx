import { useCallback, useEffect, useRef, useState } from 'react'
import {
  type AdminMailbox,
  type Agent,
  api,
  type Grant,
  type Member,
  type Organization,
  type Permission,
} from './api.ts'
import { ManageMembers } from './Members.tsx'
import { routeHash } from './routes.ts'
import { endpointDelivery } from './status.ts'
import {
  Button,
  Chip,
  type Confirmation,
  ConfirmDialog,
  errorText,
  Field,
  LoadError,
  Notice,
  outcomeUnknown,
  Skeleton,
  useLoad,
} from './ui.tsx'

type Principal = {
  key: string
  kind: 'agent' | 'member'
  id: string
  name: string
  detail: string
  email?: string
}

const channelName = { email: 'Email' } as const
const permissionName = { read: 'Read', send: 'Send' } as const

export function Setup({
  organization,
  members,
  mailboxId,
  onRosterChanged,
}: {
  organization: Organization
  members: Member[]
  mailboxId?: string
  onRosterChanged: () => void
}) {
  const mailboxes = useLoad(
    useCallback(
      () => api<AdminMailbox[]>(`/v1/admin/mailboxes?organizationId=${organization.id}`),
      [organization.id]
    )
  )
  const agents = useLoad(
    useCallback(
      () => api<Agent[]>(`/v1/admin/agents?organizationId=${organization.id}`),
      [organization.id]
    )
  )
  const mailbox = mailboxes.data?.find((entry) => entry.id === mailboxId)
  const principals: Principal[] = [
    ...(agents.data ?? []).map((agent) => ({
      key: `agent:${agent.id}`,
      kind: 'agent' as const,
      id: agent.id,
      name: `${agent.name} (${agent.id})`,
      detail: agent.disabledAt ? 'Agent, disabled' : 'Agent',
    })),
    ...members.map((member) => ({
      key: `member:${member.userId}`,
      kind: 'member' as const,
      id: member.userId,
      name: member.user.name || member.user.email,
      detail: `Member, ${member.user.email}`,
      email: member.user.email,
    })),
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
      <section
        aria-labelledby="setup-title"
        className={`flex flex-col gap-4 border-line bg-white p-4 lg:w-80 lg:shrink-0 lg:overflow-y-auto lg:border-r ${mailboxId ? 'max-lg:hidden' : ''}`}
      >
        <h1 id="setup-title" className="text-xl font-bold">
          Mailbox setup
        </h1>
        <p className="text-sm text-soft">
          {organization.name}. Each change applies on the next API request and is recorded with your
          name.
        </p>
        <CreatePrincipal
          kind="mailbox"
          organizationId={organization.id}
          onCreated={mailboxes.reload}
        />
        <details>
          <summary className="cursor-pointer text-sm font-semibold">Manage agents</summary>
          <div className="mt-2 flex flex-col gap-3">
            <CreatePrincipal
              kind="agent"
              organizationId={organization.id}
              onCreated={agents.reload}
            />
            {agents.error != null && <LoadError error={agents.error} onRetry={agents.reload} />}
            <AgentToken
              agents={agents.data ?? []}
              refresh={agents.reload}
              loading={agents.loading}
            />
          </div>
        </details>
        <details>
          <summary className="cursor-pointer text-sm font-semibold">Manage members</summary>
          <ManageMembers
            organizationId={organization.id}
            members={members}
            onRosterChanged={onRosterChanged}
          />
        </details>
        {mailboxes.error ? (
          <LoadError error={mailboxes.error} onRetry={mailboxes.reload} />
        ) : !mailboxes.data ? (
          <Skeleton />
        ) : mailboxes.data.length === 0 ? (
          <Notice tone="neutral" title="No mailboxes yet">
            Create the first mailbox above.
          </Notice>
        ) : (
          <ul className="flex flex-col gap-1">
            {mailboxes.data.map((entry) => (
              <li key={entry.id}>
                <a
                  href={routeHash('setup', entry.id)}
                  aria-current={entry.id === mailboxId ? 'page' : undefined}
                  className="focus-ring flex min-h-11 flex-col justify-center rounded-lg px-3 py-2 hover:bg-canvas aria-[current=page]:bg-canvas aria-[current=page]:ring-1 aria-[current=page]:ring-navy"
                >
                  <p className="truncate text-sm font-semibold">{entry.name}</p>
                  <p className="truncate font-mono text-xs text-muted">
                    {entry.endpoints.map((endpoint) => endpoint.address).join(' · ') ||
                      'No endpoint'}
                  </p>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
      <div className="flex min-w-0 flex-1 flex-col gap-4 p-4 lg:overflow-y-auto lg:p-6">
        {mailboxId && (
          <a
            href={routeHash('setup')}
            className="focus-ring inline-flex min-h-11 items-center self-start rounded text-sm font-semibold text-soft underline lg:hidden"
          >
            All mailboxes
          </a>
        )}
        {!mailboxId ? (
          <p className="text-sm text-soft max-lg:hidden">
            Choose a mailbox to manage its endpoints and access.
          </p>
        ) : mailboxes.error ? (
          <LoadError error={mailboxes.error} onRetry={mailboxes.reload} />
        ) : mailboxes.data && !mailboxes.loading && !mailbox ? (
          <Notice tone="attention" title="This mailbox is not in this organization" />
        ) : mailbox ? (
          <MailboxDetail
            key={mailbox.id}
            mailbox={mailbox}
            principals={principals}
            principalsError={agents.error}
            onRetryPrincipals={agents.reload}
            onChanged={() => {
              mailboxes.reload()
              agents.reload()
              onRosterChanged()
            }}
          />
        ) : (
          <Skeleton />
        )}
      </div>
    </div>
  )
}

function CreatePrincipal({
  kind,
  organizationId,
  onCreated,
}: {
  kind: 'mailbox' | 'agent'
  organizationId: string
  onCreated: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  async function create(form: HTMLFormElement) {
    const name = String(new FormData(form).get('name') ?? '').trim()
    const key = `messaging:create:${kind}\n${organizationId}\n${name}`
    const id = sessionStorage.getItem(key) ?? crypto.randomUUID()
    sessionStorage.setItem(key, id)
    setBusy(true)
    setError(null)
    try {
      await api(kind === 'mailbox' ? '/v1/admin/mailboxes' : '/v1/admin/agents', {
        method: 'POST',
        body: { id, organizationId, name },
      })
      sessionStorage.removeItem(key)
      if (!mounted.current) return
      form.reset()
      onCreated()
      if (kind === 'mailbox') location.hash = routeHash('setup', id)
    } catch (caught) {
      if (!outcomeUnknown(caught)) sessionStorage.removeItem(key)
      if (!mounted.current) return
      setError(caught)
      if (outcomeUnknown(caught)) onCreated()
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  return (
    <form
      className="flex flex-col gap-2 rounded-lg border border-line p-3"
      onSubmit={(event) => {
        event.preventDefault()
        create(event.currentTarget)
      }}
    >
      <Field label={`New ${kind} name`}>
        {(id) => (
          <input
            id={id}
            name="name"
            required
            className="control"
            placeholder={kind === 'mailbox' ? 'Example: Support' : 'Example: Triage agent'}
          />
        )}
      </Field>
      <p className="text-sm text-soft">
        {kind === 'mailbox'
          ? 'You get read and send access to the new mailbox.'
          : 'Grant mailbox access after creating the agent.'}
      </p>
      {error != null && (
        <p role="alert" className="text-sm text-danger">
          {outcomeUnknown(error)
            ? `Messaging did not confirm the result. Retry with the same name to avoid creating a second ${kind}.`
            : errorText(error)}
        </p>
      )}
      <Button type="submit" variant="primary" busy={busy}>
        {busy ? 'Creating…' : `Create ${kind}`}
      </Button>
    </form>
  )
}

function AgentToken({
  agents,
  refresh,
  loading,
}: {
  agents: Agent[]
  refresh: () => void
  loading: boolean
}) {
  const [agentId, setAgentId] = useState('')
  const [busy, setBusy] = useState(false)
  const [token, setToken] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [error, setError] = useState<unknown>(null)
  const uncertain = error != null && outcomeUnknown(error)
  const active = agents.filter((agent) => !agent.disabledAt)
  const agent = active.find((entry) => entry.id === agentId)
  async function issue() {
    if (!agent || busy || token) return
    setBusy(true)
    setError(null)
    try {
      const result = await api<{ token: string }>(`/v1/admin/agents/${agent.id}/tokens`, {
        method: 'POST',
      })
      setToken(result.token)
      setCopyStatus('')
      refresh()
    } catch (caught) {
      setError(caught)
      if (outcomeUnknown(caught)) refresh()
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-line p-3">
      <Field label="Agent for token">
        {(id) => (
          <select
            id={id}
            className="control"
            value={agentId}
            disabled={busy || !!token || uncertain}
            onChange={(event) => {
              setAgentId(event.target.value)
              setError(null)
            }}
          >
            <option value="">Choose an agent</option>
            {active.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name} ({entry.id})
              </option>
            ))}
          </select>
        )}
      </Field>
      {token ? (
        <>
          <Field label="New token">
            {(id) => (
              <input
                id={id}
                className="control"
                type="password"
                readOnly
                value={token}
                autoComplete="off"
                onFocus={(event) => event.currentTarget.select()}
              />
            )}
          </Field>
          <p className="text-sm text-soft">
            Copy the token to your secret store before dismissing it.
          </p>
          <Button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(token)
                setCopyStatus('Token copied.')
              } catch {
                setCopyStatus('Clipboard unavailable.')
              }
            }}
          >
            Copy token
          </Button>
          <span role="status" className="text-sm text-soft">
            {copyStatus}
          </span>
          <Button onClick={() => setToken('')}>Dismiss token</Button>
        </>
      ) : (
        <Button busy={busy} disabled={!agent || uncertain || loading} onClick={issue}>
          Issue token
        </Button>
      )}
      {error != null && (
        <p className="text-sm text-danger" role="alert">
          {outcomeUnknown(error)
            ? 'Messaging could have issued the token. Check the agent’s active tokens before issuing another.'
            : errorText(error)}
        </p>
      )}
      {uncertain && (
        <Button disabled={loading} onClick={refresh}>
          Refresh active tokens
        </Button>
      )}
      {agent && !loading && (
        <>
          <p className="text-sm">
            Active tokens for {agent.name} ({agent.id}). Compare the IDs and creation times before
            revoking a token.
          </p>
          {agent.tokens.length === 0 && <p className="text-sm text-soft">No active tokens.</p>}
          {agent.tokens.map((entry) => (
            <div
              key={entry.id}
              className="flex flex-wrap items-center justify-between gap-2 text-sm break-all"
            >
              <span>
                {entry.prefix} · {entry.id} · {entry.createdAt}
              </span>
              <Button
                disabled={busy}
                onClick={async () => {
                  if (
                    !window.confirm(
                      `Revoke token ${entry.id} for ${agent.name} (${agent.id})? Services using this token will lose access.`
                    )
                  )
                    return
                  setBusy(true)
                  try {
                    await api(`/v1/admin/agents/${agent.id}/tokens/${entry.id}`, {
                      method: 'DELETE',
                    })
                  } catch {
                    setCopyStatus(
                      'Check the refreshed list to confirm whether the token was revoked.'
                    )
                  } finally {
                    refresh()
                    setBusy(false)
                  }
                }}
              >
                Revoke {entry.prefix}
              </Button>
            </div>
          ))}
          {!token && <p role="status">{copyStatus}</p>}
          {uncertain && (
            <Button disabled={busy} onClick={() => setError(null)}>
              I checked the active tokens
            </Button>
          )}
        </>
      )}
    </div>
  )
}

function MailboxDetail({
  mailbox,
  principals,
  principalsError,
  onRetryPrincipals,
  onChanged,
}: {
  mailbox: AdminMailbox
  principals: Principal[]
  principalsError?: unknown
  onRetryPrincipals: () => void
  onChanged: () => void
}) {
  const grants = useLoad(
    useCallback(() => api<Grant[]>(`/v1/admin/mailboxes/${mailbox.id}/grants`), [mailbox.id])
  )
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const close = () => {
    setConfirmation(null)
    onChanged()
    grants.reload()
  }

  return (
    <>
      <h2 className="text-xl font-bold break-words">{mailbox.name}</h2>
      <Endpoints mailbox={mailbox} ask={setConfirmation} />
      <section
        aria-labelledby="access-title"
        className="flex flex-col gap-3 rounded-xl border border-line bg-white p-4"
      >
        <h3 id="access-title" className="text-base font-bold">
          Access
        </h3>
        <p className="text-sm text-soft">
          Read and send are separate grants. Read shows every message and attachment. Send lets an
          agent send from this mailbox's addresses.
        </p>
        {grants.error ? (
          <LoadError error={grants.error} onRetry={grants.reload} />
        ) : principalsError ? (
          <LoadError error={principalsError} onRetry={onRetryPrincipals} />
        ) : !grants.data ? (
          <Skeleton rows={2} />
        ) : (
          <Access
            mailbox={mailbox}
            grants={grants.data}
            principals={principals}
            ask={setConfirmation}
          />
        )}
      </section>
      <ConfirmDialog confirmation={confirmation} onClose={close} />
    </>
  )
}

function Endpoints({ mailbox, ask }: { mailbox: AdminMailbox; ask: (c: Confirmation) => void }) {
  const [address, setAddress] = useState('')

  return (
    <section
      aria-labelledby="endpoints-title"
      className="flex flex-col gap-3 rounded-xl border border-line bg-white p-4"
    >
      <h3 id="endpoints-title" className="text-base font-bold">
        Endpoints
      </h3>
      {mailbox.endpoints.length === 0 ? (
        <p className="text-sm text-soft">This mailbox has no email address yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {mailbox.endpoints.map((endpoint) => {
            const status = endpointDelivery(endpoint.transport)
            return (
              <li
                key={endpoint.id}
                className="flex flex-wrap items-center gap-3 py-3 max-sm:flex-col max-sm:items-start"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <p className="text-sm font-semibold">{channelName[endpoint.channel]}</p>
                  <p className="font-mono text-sm break-all">{endpoint.address}</p>
                  <div className="flex flex-wrap gap-2">
                    <Chip>Route configured</Chip>
                    <Chip tone={status.tone}>{status.label}</Chip>
                  </div>
                  <p className="text-sm text-soft">{status.detail}</p>
                </div>
                <Button
                  onClick={() =>
                    ask({
                      title: 'Remove endpoint',
                      facts: [
                        ['Mailbox', mailbox.name],
                        ['Channel', channelName[endpoint.channel]],
                        ['Address', endpoint.address],
                      ],
                      consequence: `${mailbox.name} no longer owns ${endpoint.address}. Messaging stops routing ${channelName[endpoint.channel]} for this address to the mailbox. Stored messages stay.`,
                      action: 'Remove endpoint',
                      danger: true,
                      staleHint: true,
                      run: () =>
                        api(`/v1/admin/mailboxes/${mailbox.id}/endpoints/${endpoint.id}`, {
                          method: 'DELETE',
                        }),
                    })
                  }
                >
                  Remove
                </Button>
              </li>
            )
          })}
        </ul>
      )}
      {mailbox.endpoints.length === 0 && (
        <form
          className="flex flex-wrap items-end gap-3 border-t-2 border-line pt-3"
          onSubmit={(event) => {
            event.preventDefault()
            const value = address.trim()
            if (!value) return
            ask({
              title: 'Add endpoint',
              facts: [
                ['Mailbox', mailbox.name],
                ['Channel', 'Email'],
                ['Address', value],
              ],
              consequence: `${mailbox.name} owns ${value} for email. This configures the route only. Delivery stays unverified until a live transport handles this address.`,
              action: 'Add endpoint',
              run: async () => {
                await api(`/v1/admin/mailboxes/${mailbox.id}/endpoints`, {
                  method: 'POST',
                  body: { channel: 'email', address: value },
                })
                setAddress('')
              },
            })
          }}
        >
          <div className="min-w-[14rem] flex-1">
            <Field label="Email address">
              {(id) => (
                <input
                  id={id}
                  name="address"
                  required
                  className="control w-full"
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                  placeholder={`desk@${__MAIL_DOMAIN__}`}
                />
              )}
            </Field>
          </div>
          <Button type="submit">Review endpoint</Button>
        </form>
      )}
    </section>
  )
}

function Access({
  mailbox,
  grants,
  principals,
  ask,
}: {
  mailbox: AdminMailbox
  grants: Grant[]
  principals: Principal[]
  ask: (c: Confirmation) => void
}) {
  const keyOf = (grant: Grant) =>
    grant.agentId ? `agent:${grant.agentId}` : `member:${grant.userId}`
  const holders = principals.filter((principal) =>
    grants.some((grant) => keyOf(grant) === principal.key)
  )
  const others = principals.filter((principal) => !holders.includes(principal))
  const [adding, setAdding] = useState('')

  function change(principal: Principal, permission: Permission, grant?: Grant) {
    const who = principal.kind === 'agent' ? 'Agent' : 'Member'
    const effect = grant
      ? `${principal.name} loses ${permission} access to ${mailbox.name} on its next request.`
      : permission === 'read'
        ? `${principal.name} can read every message and attachment in ${mailbox.name}.`
        : principal.kind === 'agent'
          ? `${principal.name} can send from ${mailbox.name}'s addresses.`
          : `Staff sessions cannot send, so this grant has no effect for ${principal.name} today.`
    ask({
      title: `${grant ? 'Revoke' : 'Grant'} ${permission} access`,
      facts: [
        ['Mailbox', mailbox.name],
        [who, principal.name],
        ...(principal.email ? [['Email', principal.email] satisfies [string, string]] : []),
        ['Access', permissionName[permission]],
      ],
      consequence: effect,
      staleHint: true,
      action: grant ? `Revoke ${permission}` : `Grant ${permission}`,
      danger: Boolean(grant),
      run: () =>
        grant
          ? api(`/v1/admin/mailboxes/${mailbox.id}/grants/${grant.id}`, { method: 'DELETE' })
          : api(`/v1/admin/mailboxes/${mailbox.id}/grants`, {
              method: 'POST',
              body: {
                permission,
                ...(principal.kind === 'agent'
                  ? { agentId: principal.id }
                  : { userId: principal.id }),
              },
            }),
    })
  }

  const rows = [...holders, ...others.filter((principal) => principal.key === adding)]
  return (
    <div className="flex flex-col gap-3">
      {rows.length === 0 ? (
        <p className="text-sm text-soft">Nobody can read or send from this mailbox.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-line text-soft">
                <th scope="col" className="py-2 pr-3 font-semibold">
                  Agent or member
                </th>
                <th scope="col" className="px-3 py-2 font-semibold">
                  Read
                </th>
                <th scope="col" className="px-3 py-2 font-semibold">
                  Send
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((principal) => (
                <tr key={principal.key} className="border-b border-line">
                  <th scope="row" className="py-3 pr-3 font-normal">
                    <p className="font-semibold">{principal.name}</p>
                    <p className="text-soft">{principal.detail}</p>
                  </th>
                  {(['read', 'send'] as const).map((permission) => {
                    const grant = grants.find(
                      (entry) => keyOf(entry) === principal.key && entry.permission === permission
                    )
                    return (
                      <td key={permission} className="px-3 py-3">
                        <div className="flex flex-wrap items-center gap-2">
                          {grant ? (
                            <span className="flex flex-col items-start gap-1">
                              <Chip>Granted</Chip>
                              {principal.kind === 'member' && permission === 'send' && (
                                <span className="text-xs text-muted">Staff cannot send</span>
                              )}
                            </span>
                          ) : (
                            <span className="text-sm text-muted">Not granted</span>
                          )}
                          <Button
                            aria-label={`${grant ? 'Revoke' : 'Grant'} ${permission} for ${principal.name}`}
                            onClick={() => change(principal, permission, grant)}
                          >
                            {grant ? 'Revoke' : 'Grant'}
                          </Button>
                        </div>
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {others.length > 0 && (
        <Field label="Give access to another agent or member">
          {(id) => (
            <select
              id={id}
              name="principal"
              className="control max-w-md"
              value={adding}
              onChange={(event) => setAdding(event.target.value)}
            >
              <option value="">Choose an agent or member</option>
              {others.map((principal) => (
                <option key={principal.key} value={principal.key}>
                  {principal.name} ({principal.detail})
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
    </div>
  )
}
