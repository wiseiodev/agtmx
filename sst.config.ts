/// <reference path="./.sst/platform/config.d.ts" />

export default $config({
  async app(input) {
    const { config } = await import('./messaging.config')
    return {
      name: 'agtmx',
      home: 'aws',
      providers: { aws: { region: config.region } },
      protect: input.stage === 'prod',
      removal: input.stage === 'prod' ? 'retain' : 'remove',
    }
  },
  async run() {
    const { config } = await import('./messaging.config')
    if ($app.stage === 'local')
      throw new Error('The local stage is reserved for offline development.')
    if (!config.receiptRuleSet || !config.ownerEmail || config.mailDomain === 'agents.example.com')
      throw new Error(
        'Set OWNER_EMAIL in .env and configure mailDomain and receiptRuleSet in messaging.config.ts'
      )
    const active = await aws.ses.getActiveReceiptRuleSet({})
    if (active.ruleSetName !== config.receiptRuleSet)
      throw new Error('receiptRuleSet must name the active SES rule set in the configured region')
    const credentials = (name: string) => {
      const value = process.env[name]
      if (!value) throw new Error(`Set ${name} in .env before deployment`)
      return $util.secret(value)
    }
    const databaseUrl = credentials('DATABASE_URL')
    const auth = {
      BETTER_AUTH_SECRET: credentials('BETTER_AUTH_SECRET'),
      GOOGLE_CLIENT_ID: credentials('GOOGLE_CLIENT_ID'),
      GOOGLE_CLIENT_SECRET: credentials('GOOGLE_CLIENT_SECRET'),
    }
    const account = (await aws.getCallerIdentity({})).accountId
    const attachments = new sst.aws.Bucket('Attachments', { versioning: $app.stage === 'prod' })
    const { mailStack } = await import('./stacks/mail')
    const { configurationSet, identityArn } = mailStack(account, attachments, databaseUrl)
    const router = new sst.aws.Router('ConsoleRouter', {
      transform: {
        cachePolicy: {
          minTtl: 0,
          defaultTtl: 0,
          maxTtl: 0,
          parametersInCacheKeyAndForwardedToOrigin: {
            cookiesConfig: { cookieBehavior: 'none' },
            headersConfig: { headerBehavior: 'none' },
            queryStringsConfig: { queryStringBehavior: 'none' },
            enableAcceptEncodingBrotli: false,
            enableAcceptEncodingGzip: false,
          },
        },
      },
    })
    const api = new sst.aws.ApiGatewayV2('Api')
    api.route('$default', {
      handler: 'apps/api/src/lambda.handler',
      runtime: 'nodejs24.x',
      nodejs: { install: ['pg'], esbuild: { external: ['pg-native'] } },
      environment: {
        ...auth,
        DATABASE_URL: databaseUrl,
        NODE_EXTRA_CA_CERTS: '/var/runtime/ca-cert.pem',
        BETTER_AUTH_URL: router.url,
        ATTACHMENTS_BUCKET: attachments.name,
        SES_CONFIGURATION_SET: configurationSet.name,
        STAGE: $app.stage,
      },
      permissions: [
        {
          actions: ['ses:SendEmail'],
          resources: [identityArn, configurationSet.arn],
          conditions: [
            { test: 'StringLike', variable: 'ses:FromAddress', values: [`*@${config.mailDomain}`] },
          ],
        },
        {
          actions: ['s3:GetObject', 's3:PutObject'],
          resources: [$interpolate`${attachments.arn}/attachments/*`],
        },
      ],
    })
    for (const path of ['/v1', '/api', '/health', '/sign-in']) router.route(path, api.url)
    new sst.aws.StaticSite('Console', {
      path: 'apps/web',
      build: { command: 'pnpm build', output: 'dist' },
      router: { instance: router },
    })
    return { console: router.url, inboundDomain: config.mailDomain }
  },
})
