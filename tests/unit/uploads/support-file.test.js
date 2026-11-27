import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'

// config/env.js validates process.env on import; give it throwaway values when the shell has none.
vi.hoisted(() => {
  const d = { JWT_ACCESS_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64), COOKIE_SECRET: 'c'.repeat(32),
    DB_NAME: 'x', DB_USER: 'x', DB_PASSWORD: 'x' }
  for (const [k, v] of Object.entries(d)) process.env[k] ||= v
})

// Never reach a real Cloudinary account from a test: the shell/.env may hold live credentials.
vi.mock('../../../src/config/env.js', () => ({ env: { CLOUDINARY_FOLDER: 'test', MAX_VIDEO_FILE_SIZE: 1 } }))
vi.mock('../../../src/modules/uploads/uploads.service.js', () => ({
  UploadsService: class { uploadFile() { throw new Error('Cloudinary must not be called in tests') } },
}))

// Handler runs for real (disk storage); only authenticate is a stand-in (the real one needs the DB).
describe('POST /uploads/support-file', () => {
  let app
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'support-file-'))

  beforeAll(async () => {
    Object.assign(process.env, {
      UPLOAD_DIR: tmp,
      NODE_ENV: 'test',
      JWT_ACCESS_SECRET: 'x'.repeat(64),
      JWT_REFRESH_SECRET: 'y'.repeat(64),
      CORS_ORIGINS: 'http://localhost:3000',
    })
    const { uploadSupportFile } = await import('../../../src/modules/uploads/support-file.handler.js')
    app = Fastify()
    await app.register(multipart, { limits: { fileSize: 5 * 1024 * 1024, files: 10 } })
    const authenticate = async (req, reply) => {
      if (req.headers.authorization !== 'Bearer ok') return reply.code(401).send({ success: false })
    }
    app.post('/api/v1/uploads/support-file', { preHandler: [authenticate] }, uploadSupportFile)
    await app.ready()
  })
  afterAll(async () => {
    await app?.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const send = (bytes, filename, type, headers = { authorization: 'Bearer ok' }) => {
    const b = '----tb'
    const head = Buffer.from(
      `--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`,
    )
    const payload = Buffer.concat([head, bytes, Buffer.from(`\r\n--${b}--\r\n`)])
    return app.inject({
      method: 'POST',
      url: '/api/v1/uploads/support-file',
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` },
      payload,
    })
  }

  it('accepts a valid PDF and stores it', async () => {
    const res = await send(Buffer.from('%PDF-1.4 hello'), 'bill.pdf', 'application/pdf')
    expect(res.statusCode).toBe(200)
    const d = res.json().data
    expect(d).toMatchObject({ name: 'bill.pdf', mimeType: 'application/pdf', size: 14 })
    expect(d.url).toMatch(/\.pdf$/)
    expect(fs.readdirSync(tmp, { recursive: true }).some((f) => String(f).endsWith('.pdf'))).toBe(true)
  })

  it('accepts docx and images', async () => {
    const docx = await send(Buffer.from('PK'), 'a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    const png = await send(Buffer.from('x'), 'a.png', 'image/png')
    expect([docx.statusCode, png.statusCode]).toEqual([200, 200])
  })

  it('rejects a wrong file type', async () => {
    const res = await send(Buffer.from('MZ'), 'virus.exe', 'application/x-msdownload')
    expect(res.statusCode).toBe(400)
  })

  it('rejects a file over 10 MB and removes it', async () => {
    const before = fs.readdirSync(tmp, { recursive: true }).length
    const res = await send(Buffer.alloc(10 * 1024 * 1024 + 10, 1), 'big.pdf', 'application/pdf')
    expect(res.statusCode).toBe(413)
    expect(fs.readdirSync(tmp, { recursive: true }).length).toBe(before)
  })

  it('rejects an unauthenticated call', async () => {
    const res = await send(Buffer.from('%PDF'), 'a.pdf', 'application/pdf', {})
    expect(res.statusCode).toBe(401)
  })
})
