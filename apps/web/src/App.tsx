import { useCallback, useState } from 'react'
import { api, type Health, type Member, type Organization, type Session } from './api.ts'
import { Review } from './Review.tsx'
import { routeHash, useRoute } from './routes.ts'
import { Setup } from './Setup.tsx'
import { Button, Chip, LoadError, Notice, Skeleton, useLoad } from './ui.tsx'

function isAdmin(role: string | undefined) {
  return role?.split(',').some((name) => name === 'owner' || name === 'admin') ?? false
}

export function App() {
  const session = useLoad(useCallback(() => api<Session | null>('/api/auth/get-session'), []))
  const health = useLoad(useCallback(() => api<Health>('/health'), []))
  if (session.loading && !session.data) return <Shell health={health.data} />
  if (session.error) {
    return (
      <Shell health={health.data}>
        <LoadError error={session.error} onRetry={session.reload} />
      </Shell>
    )
  }
  if (!session.data) return <SignIn health={health.data} />
  return <Console session={session.data} health={health.data} />
}

function Shell({
  health,
  children,
  nav,
  account,
}: {
  health?: Health
  children?: React.ReactNode
  nav?: React.ReactNode
  account?: React.ReactNode
}) {
  return (
    <div className="isolate flex min-h-dvh flex-col bg-canvas lg:h-dvh font-sans text-navy antialiased">
      <header className="border-b border-line bg-white">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-2 lg:px-6">
          <div className="flex items-center gap-3">
            {__BRAND__.logo && <img src={__BRAND__.logo} className="h-8 w-auto" alt="" />}
            <p className="text-base font-extrabold tracking-tight">{__BRAND__.name}</p>
            {health && <EnvironmentChip health={health} />}
          </div>
          {nav}
          <div className="ml-auto flex items-center gap-3">{account}</div>
        </div>
      </header>
      <main className="flex min-h-0 flex-1 flex-col">
        {children ?? (
          <div className="p-6">
            <Skeleton />
          </div>
        )}
      </main>
    </div>
  )
}

function EnvironmentChip({ health }: { health: Health }) {
  const prod = health.stage === 'prod'
  return (
    <span title={`Commit ${health.commit}`}>
      <Chip tone={prod ? 'danger' : 'attention'}>
        {prod ? 'Production' : `Environment: ${health.stage}`}
      </Chip>
    </span>
  )
}

function SignIn({ health }: { health?: Health }) {
  return (
    <Shell health={health}>
      <div className="flex flex-1 items-center justify-center p-4">
        <div className="flex w-full max-w-sm flex-col gap-4 rounded-xl border border-line bg-white p-6">
          <h1 className="text-xl font-bold">Sign in to review mailboxes</h1>
          <p className="text-sm text-soft">
            Use your invited Google account. You need an invitation, and you see only the mailboxes
            that you hold a grant for.
          </p>
          <a
            href="/sign-in"
            className="focus-ring inline-flex h-11 items-center justify-center rounded-lg bg-navy px-4 text-sm font-semibold text-white hover:bg-navy-hover"
          >
            Sign in with Google
          </a>
        </div>
      </div>
    </Shell>
  )
}

async function signOut() {
  await api('/api/auth/sign-out', { method: 'POST', body: {} })
  location.assign('/')
}

const MEMBER_PAGE = 200

async function allMembers(organizationId: string) {
  const members: Member[] = []
  for (;;) {
    const page = await api<{ members: Member[]; total: number }>(
      `/api/auth/organization/list-members?organizationId=${organizationId}&sortBy=id&sortDirection=asc&limit=${MEMBER_PAGE}&offset=${members.length}`
    )
    members.push(...page.members)
    if (!page.members.length || members.length >= page.total) return members
  }
}

function Console({ session, health }: { session: Session; health?: Health }) {
  const route = useRoute()
  const organizations = useLoad(
    useCallback(() => api<Organization[]>('/api/auth/organization/list'), [])
  )
  const [organizationId, setOrganizationId] = useState<string>()
  const organization =
    organizations.data?.find((org) => org.id === organizationId) ?? organizations.data?.[0]
  const organizationKey = organization?.id
  const role = useLoad(
    useCallback(
      () =>
        organizationKey
          ? api<{ role: string }>(
              `/api/auth/organization/get-active-member-role?organizationId=${organizationKey}`
            ).then((body) => body.role)
          : Promise.resolve(undefined),
      [organizationKey]
    )
  )
  const admin = isAdmin(role.data)
  const members = useLoad(
    useCallback(
      () => (organizationKey && admin ? allMembers(organizationKey) : Promise.resolve([])),
      [organizationKey, admin]
    )
  )

  const tab = (page: typeof route.page, label: string) => (
    <a
      href={routeHash(page)}
      aria-current={route.page === page ? 'page' : undefined}
      className="focus-ring flex h-11 items-center border-b-2 border-transparent px-1 text-sm font-semibold text-soft hover:text-navy aria-[current=page]:border-navy aria-[current=page]:text-navy lg:h-10"
    >
      {label}
    </a>
  )

  return (
    <Shell
      health={health}
      nav={
        <nav aria-label="Console" className="flex items-center gap-4">
          {tab('review', 'Review')}
          {(admin || role.error != null) && tab('setup', 'Setup')}
        </nav>
      }
      account={
        <>
          {organizations.data && organizations.data.length > 1 && (
            <select
              name="organization"
              aria-label="Organization"
              className="control"
              value={organization?.id}
              onChange={(event) => {
                setOrganizationId(event.target.value)
                location.hash = routeHash(route.page)
              }}
            >
              {organizations.data.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </select>
          )}
          <p className="text-sm text-soft max-sm:hidden">{session.user.email}</p>
          <Button onClick={signOut}>Sign out</Button>
        </>
      }
    >
      {organizations.error ? (
        <div className="p-4">
          <LoadError error={organizations.error} onRetry={organizations.reload} />
        </div>
      ) : route.page === 'setup' && (role.error || members.error) ? (
        <div className="p-4">
          <LoadError
            error={role.error ?? members.error}
            onRetry={role.error ? role.reload : members.reload}
          />
        </div>
      ) : route.page === 'setup' && (organizations.loading || role.loading) ? (
        <div className="p-6">
          <Skeleton />
        </div>
      ) : route.page === 'setup' && !admin ? (
        <div className="p-4 lg:p-6">
          <Notice tone="attention" title="Setup is for owners and admins">
            <a
              href={routeHash('review')}
              className="focus-ring rounded font-semibold text-navy underline"
            >
              Go to Review
            </a>
          </Notice>
        </div>
      ) : route.page === 'setup' ? (
        organization && members.data ? (
          <Setup
            key={organization.id}
            organization={organization}
            members={members.data}
            mailboxId={route.mailboxId}
            onRosterChanged={members.reload}
          />
        ) : (
          <div className="p-6">
            <Skeleton />
          </div>
        )
      ) : (
        <Review mailboxId={route.mailboxId} threadId={route.threadId} messageId={route.messageId} />
      )}
    </Shell>
  )
}
