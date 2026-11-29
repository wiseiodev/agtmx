import pg from 'pg'

const { handler: processNotification } = await import('./ses-events.ts')

export async function handler(event: unknown) {
  try {
    await processNotification(event)
  } catch (error) {
    if (
      error instanceof Error &&
      [
        'Missing received MIME',
        'Unable to read received MIME from storage',
        'Expected binary MIME attachment',
        'Missing SES send attempt',
        'No mailbox assigned to SES recipient',
        'Verify the original mailbox before replay',
      ].includes(error.message)
    )
      throw new Error(error.message)
    if (error instanceof Error && ['ZodError', 'SyntaxError'].includes(error.name))
      throw new Error('Invalid SES notification')
    const cause = error instanceof Error ? (error.cause ?? error) : error
    if (cause instanceof pg.DatabaseError) throw new Error('SES database rejected query')
    if (cause instanceof Error && 'code' in cause) {
      if (
        ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(
          String(cause.code)
        )
      )
        throw new Error('SES database or provider connection failed')
    }
    throw new Error('SES notification processing failed')
  }
}
