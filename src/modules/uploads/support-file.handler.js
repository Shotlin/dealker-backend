import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pipeline } from 'node:stream/promises'

import { env } from '../../config/env.js'
import { UploadsService } from './uploads.service.js'
import { UPLOAD_DIR, PUBLIC_BASE } from './local-uploads.routes.js'

export const SUPPORT_FILE_TYPES = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
}
export const MAX_SUPPORT_FILE_BYTES = 10 * 1024 * 1024
const cloudinaryEnabled = () =>
  Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET)

/**
 * POST /api/v1/uploads/support-file — one PDF / doc / docx / image (≤ 10 MB) attached to a support message.
 * Any authenticated user (customer, vendor, admin). Same storage as the other uploads:
 * Cloudinary (raw) when configured, otherwise local disk served from /uploads/*.
 * → { success, data: { url, name, mimeType, size } }
 */
export async function uploadSupportFile(req, reply) {
  const part = await req.file({ limits: { files: 1, fileSize: MAX_SUPPORT_FILE_BYTES } })
  if (!part) return reply.code(400).send({ success: false, message: 'No file received' })
  const ext = SUPPORT_FILE_TYPES[part.mimetype]
  if (!ext) {
    part.file.resume()
    return reply.code(400).send({ success: false, message: 'Only PDF, DOC, DOCX or image files are allowed' })
  }
  const tooLarge = () => reply.code(413).send({ success: false, message: 'File is larger than 10 MB' })
  const name = path.basename(part.filename || `file.${ext}`).slice(0, 120)

  if (cloudinaryEnabled()) {
    let buffer
    try {
      buffer = await part.toBuffer()
    } catch (err) {
      if (err?.code === 'FST_REQ_FILE_TOO_LARGE') return tooLarge()
      throw err
    }
    try {
      const folder = `${env.CLOUDINARY_FOLDER}/support`
      const withExt = name.toLowerCase().endsWith(`.${ext}`) ? name : `${name}.${ext}`
      const result = await new UploadsService().uploadFile(buffer, `${crypto.randomUUID()}-${withExt}`, folder)
      return { success: true, data: { url: result.url, name, mimeType: part.mimetype, size: buffer.length } }
    } catch (err) {
      req.log.error({ err }, 'Support file upload failed')
      return reply.code(502).send({ success: false, message: 'File upload failed. Please try again.' })
    }
  }

  const dir = path.join(UPLOAD_DIR, new Date().toISOString().slice(0, 7))
  await fs.promises.mkdir(dir, { recursive: true })
  const stored = `${crypto.randomUUID()}.${ext}`
  const target = path.join(dir, stored)
  await pipeline(part.file, fs.createWriteStream(target))
  if (part.file.truncated) {
    await fs.promises.unlink(target).catch(() => {})
    return tooLarge()
  }
  const { size } = await fs.promises.stat(target)
  return { success: true, data: { url: `${PUBLIC_BASE}/${path.basename(dir)}/${stored}`, name, mimeType: part.mimetype, size } }
}
