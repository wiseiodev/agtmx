import { drizzleAdapter } from '@better-auth/drizzle-adapter/relations-v2'
import { getCurrentAdapter } from 'better-auth'
import { APIError } from 'better-auth/api'
import { betterAuth } from 'better-auth/minimal'
import { organization } from 'better-auth/plugins'
import { db } from './db/client.ts'
import * as schema from './db/schema.ts'

const withoutProviderTokens = <T>(account: T) => ({
  data: { ...account, accessToken: null, refreshToken: null, idToken: null },
})

if (!process.env.BETTER_AUTH_SECRET || process.env.BETTER_AUTH_SECRET.length < 32)
  throw new Error('Set BETTER_AUTH_SECRET to at least 32 random characters in .env')

const baseURL = process.env.BETTER_AUTH_URL
if (!baseURL) throw new Error('Set BETTER_AUTH_URL')
export const messagingOrigin = new URL(baseURL).origin

export const auth = betterAuth({
  baseURL,
  secret: process.env.BETTER_AUTH_SECRET,
  database: drizzleAdapter(db, { provider: 'pg', schema, transaction: true }),
  logger: {
    log(level, message) {
      if (level === 'error' || level === 'warn') console[level](`Better Auth: ${message}`)
    },
  },
  advanced: { database: { generateId: false } },
  emailAndPassword: { enabled: false },
  socialProviders:
    process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID ?? '',
            clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '',
          },
        }
      : {},
  account: { accountLinking: { enabled: true } },
  disabledPaths: [
    '/organization/invite-member',
    '/organization/update-member-role',
    '/organization/remove-member',
    '/organization/cancel-invitation',
    '/organization/leave',
    '/organization/update',
  ],
  databaseHooks: {
    account: {
      create: { before: async (account) => withoutProviderTokens(account) },
      update: { before: async (account) => withoutProviderTokens(account) },
    },
    user: {
      create: {
        before: async (user) => {
          if (!user.emailVerified) {
            throw new APIError('FORBIDDEN', { message: 'A verified Google email is required' })
          }
          const adapter = await getCurrentAdapter((await auth.$context).adapter)
          const pending = await adapter.findOne({
            model: 'invitation',
            where: [
              { field: 'email', value: user.email.toLowerCase() },
              { field: 'status', value: 'pending' },
              { field: 'expiresAt', operator: 'gt', value: new Date() },
            ],
          })
          if (!pending) throw new APIError('FORBIDDEN', { message: 'An invitation is required' })
        },
      },
    },
  },
  plugins: [
    organization({
      allowUserToCreateOrganization: false,
      disableOrganizationDeletion: true,
      membershipLimit: () => Number.POSITIVE_INFINITY,
    }),
  ],
})
