# agtmx · Agent Messaging

Give an agent its own email address and a token scoped to its mailbox. The HTTP API supports incoming mail, replies, forwards, attachments, and delivery status. AWS deployments use Amazon SES. Local development records sends in PostgreSQL using a synthetic transport.

## Run locally

Use Node from `.nvmrc`, pnpm from `package.json`, and an existing PostgreSQL database.

```sh
pnpm install
cp .env.example .env
```

Set `DATABASE_URL` and `OWNER_EMAIL` in `.env`. By default, migrations use the same URL. To separate privileges, set `DATABASE_MIGRATION_URL` to a schema-owner connection to the same database. Only `pnpm db:migrate` uses that credential, including for owner bootstrap. agtmx uses the `agtmx` and `agtmx_migrations` schemas. The owner email identifies the first administrator. Later migrations preserve existing ownership.

```sh
pnpm db:migrate
pnpm mailbox:new demo@agents.example.com
pnpm dev
```

Use the mailbox ID and one-time token printed by `mailbox:new`. The command creates a mailbox and an agent with read and send access. The default mail domain is `agents.example.com`. If you change it in `messaging.config.ts`, use your domain in the command.

Open the console at `http://localhost:8787`. The API runs at `http://localhost:8788`. The following request works without Google or AWS credentials. Set the two shell variables from the command output first.

```sh
curl "http://localhost:8788/v1/mailboxes/$MAILBOX_ID/messages" \
  -H "Authorization: Bearer $AGENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: first-message' \
  -d '{"channel":"email","to":["recipient@example.org"],"subject":"Hello","text":"First message"}'
```

A successful local response shows `sendAttempt.transport` as `synthetic`. Repeat the request with the same key to retrieve the same message. The email API supports one recipient per send. Attachment bytes use S3. Local sends with attachments require `ATTACHMENTS_BUCKET` and AWS credentials for that bucket.

For a split-role installation, run migrations first. As the migration role, grant the runtime role access to application tables. Replace `agtmx_runtime` with your role name.

```sql
GRANT USAGE ON SCHEMA agtmx TO agtmx_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA agtmx TO agtmx_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA agtmx
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO agtmx_runtime;
```

Use a runtime role without schema ownership or database creation privileges. Both Lambdas use only `DATABASE_URL`.

## Console and branding

Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` to enable staff sign-in. Register `http://localhost:8787/api/auth/callback/google` as the local OAuth redirect. Sign in with the verified Google account matching `OWNER_EMAIL`. Owners and admins can manage mailboxes, agent tokens, and grants in Setup. To add staff, open Setup → Manage members, create an invitation link, and send the copied link to the invitee. The invitee signs in with the Google account for the invited email. Staff can review messages for mailboxes they can access.

Edit `brand` in `messaging.config.ts` to set the display name, accent color, and optional logo path. For example, a file at `apps/web/public/logo.svg` uses the path `/logo.svg`. Restart the local app after changing config.

## Deploy with SST

1. Use an SES region that supports receiving. Verify the configured mail domain as an SES identity in that region. Use a dedicated subdomain if your company already receives mail elsewhere.
2. Set `region`, `mailDomain`, and the name of your active SES receipt rule set in `messaging.config.ts`. Setup adds one domain-specific rule to that set. Check existing rules for overlapping recipient conditions. SES allows one active rule set per region. If the region has none, create and activate one:

   ```sh
   aws ses create-receipt-rule-set --rule-set-name agtmx
   aws ses set-active-receipt-rule-set --rule-set-name agtmx
   ```

3. Set the root `.env` values for the deployment, including a stable `BETTER_AUTH_SECRET` and Google OAuth credentials. Use a database URL reachable from both your machine and Lambda. A private VPC-only database needs Lambda networking in your VPC. For Amazon RDS, add `sslmode=verify-full` to the URL. The Lambdas trust the RDS certificate authorities through the runtime CA bundle. For local commands such as `pnpm db:migrate`, set `NODE_EXTRA_CA_CERTS` to a downloaded copy of the [RDS global bundle](https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem).
4. Select your AWS credentials. Run `pnpm db:migrate`, then `pnpm exec sst deploy --stage prod`. The deploy creates the console, API, S3 buckets, SES rule, delivery notifications, and failure queue.
5. Register `<console-url>/api/auth/callback/google` with Google. Assign the first mailbox before publishing the mail subdomain's MX record. Use the SES receiving endpoint for the selected region.
6. Send a message from a controlled inbox, then reply through the API. Check the mailbox for the incoming message and the delivery event.

The AWS account owner manages SES production access. Sandbox accounts can send to verified recipients and the SES simulator. An ambiguous provider acknowledgment leaves a send uncertain. Review its delivery events before attempting a new send. Failed incoming events remain in the failure queue for up to 14 days. [SES receiving endpoints](https://docs.aws.amazon.com/general/latest/gr/ses.html) · [SES sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)

## Checks

`pnpm checks` runs Biome, TypeScript, the API and console tests, the console build, and the SST typecheck. The tests start a temporary PostgreSQL instance and require `initdb` and `pg_ctl` on your PATH.

## Contributing

Commits use [Conventional Commits](https://www.conventionalcommits.org/) and need one GitHub issue footer, such as `Closes #12` or `Refs #12`. Pull request titles use the same lowercase `type(scope): description` form. `pnpm install` installs Lefthook hooks that lint staged files, check commit messages, and run `pnpm checks` before a push.

## License

[MIT](LICENSE)
