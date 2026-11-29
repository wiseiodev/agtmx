import { config } from '../messaging.config'

export function mailStack(
  account: string,
  attachments: sst.aws.Bucket,
  databaseUrl: $util.Output<string>
) {
  const prefix = `agtmx-${$app.stage}`
  const identityArn = `arn:aws:ses:${config.region}:${account}:identity/${config.mailDomain}`
  const ruleArn = `arn:aws:ses:${config.region}:${account}:receipt-rule-set/${config.receiptRuleSet}:receipt-rule/${prefix}`
  const raw = new sst.aws.Bucket('RawMail', {
    policy: [
      {
        effect: 'allow',
        principals: [{ type: 'service', identifiers: ['ses.amazonaws.com'] }],
        actions: ['s3:PutObject'],
        paths: ['mime/*'],
        conditions: [
          { test: 'StringEquals', variable: 'AWS:SourceAccount', values: [account] },
          { test: 'ArnEquals', variable: 'AWS:SourceArn', values: [ruleArn] },
        ],
      },
    ],
  })
  const failures = new aws.sqs.Queue('MailFailures', {
    messageRetentionSeconds: 1209600,
    sqsManagedSseEnabled: true,
  })
  const events = new sst.aws.Function('MailEvents', {
    handler: 'apps/api/src/ses-lambda.handler',
    runtime: 'nodejs24.x',
    timeout: '60 seconds',
    memory: '1024 MB',
    nodejs: { install: ['pg'], esbuild: { external: ['pg-native'] } },
    environment: {
      DATABASE_URL: databaseUrl,
      NODE_EXTRA_CA_CERTS: '/var/runtime/ca-cert.pem',
      MIME_BUCKET: raw.name,
      ATTACHMENTS_BUCKET: attachments.name,
    },
    transform: { function: { deadLetterConfig: { targetArn: failures.arn } } },
    permissions: [
      { actions: ['sqs:SendMessage'], resources: [failures.arn] },
      { actions: ['s3:GetObject'], resources: [$interpolate`${raw.arn}/mime/*`] },
      { actions: ['s3:PutObject'], resources: [$interpolate`${attachments.arn}/attachments/*`] },
      {
        actions: ['ses:SendBounce'],
        resources: [identityArn],
        conditions: [
          {
            test: 'StringEquals',
            variable: 'ses:FromAddress',
            values: [`mailer-daemon@${config.mailDomain}`],
          },
        ],
      },
    ],
  })
  const invoke = new aws.lambda.Permission('ReceiveMail', {
    action: 'lambda:InvokeFunction',
    function: events.name,
    principal: 'ses.amazonaws.com',
    sourceAccount: account,
    sourceArn: ruleArn,
  })
  new aws.ses.ReceiptRule(
    'DomainRule',
    {
      name: prefix,
      ruleSetName: config.receiptRuleSet,
      recipients: [config.mailDomain],
      enabled: true,
      scanEnabled: true,
      s3Actions: [{ position: 1, bucketName: raw.name, objectKeyPrefix: 'mime/' }],
      lambdaActions: [{ position: 2, functionArn: events.arn, invocationType: 'Event' }],
    },
    { dependsOn: [raw, invoke] }
  )
  const configurationSet = new aws.ses.ConfigurationSet('OutgoingMail', { name: prefix })
  const topic = new sst.aws.SnsTopic('Delivery')
  topic.subscribe('DeliveryEvents', events.arn)
  const policy = new aws.sns.TopicPolicy('DeliveryPolicy', {
    arn: topic.arn,
    policy: $jsonStringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { Service: 'ses.amazonaws.com' },
          Action: 'sns:Publish',
          Resource: topic.arn,
          Condition: {
            StringEquals: { 'AWS:SourceAccount': account },
            ArnEquals: { 'AWS:SourceArn': configurationSet.arn },
          },
        },
      ],
    }),
  })
  new aws.ses.EventDestination(
    'DeliveryReports',
    {
      name: 'delivery',
      configurationSetName: configurationSet.name,
      enabled: true,
      matchingTypes: ['send', 'delivery', 'bounce', 'reject'],
      snsDestination: { topicArn: topic.arn },
    },
    { dependsOn: [policy] }
  )
  return { configurationSet, identityArn }
}
