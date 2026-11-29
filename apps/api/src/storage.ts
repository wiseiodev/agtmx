import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { HTTPException } from 'hono/http-exception'

const s3 = new S3Client({})

function bucket() {
  const name = process.env.ATTACHMENTS_BUCKET
  if (!name) throw new HTTPException(503, { message: 'Set ATTACHMENTS_BUCKET' })
  return name
}

export const attachmentStore = {
  async get(key: string, signal?: AbortSignal) {
    const response = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: key }), {
      abortSignal: signal,
    })
    if (!response.Body) throw new Error('Missing object body')
    return response.Body.transformToByteArray()
  },
  async put(key: string, body: Uint8Array) {
    await s3.send(new PutObjectCommand({ Bucket: bucket(), Key: key, Body: body }))
  },
  url(key: string, file: { filename: string; contentType: string }, expiresIn: number) {
    return getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: bucket(),
        Key: key,
        ResponseContentType: file.contentType,
        ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      }),
      { expiresIn }
    )
  },
}
