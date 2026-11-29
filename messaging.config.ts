// Public installation settings. Keep credentials in .env.
export const config = {
  brand: {
    name: 'Agent Messaging',
    accent: '#24564d',
    logo: '', // Path to an asset in apps/web/public, e.g. /logo.svg.
  },
  ownerEmail: process.env.OWNER_EMAIL ?? '', // First owner's Google email. Bootstrap runs with db:migrate.
  mailDomain: 'agents.example.com',
  region: 'us-west-2',
  receiptRuleSet: '', // Name of your active SES receipt rule set.
} as const
