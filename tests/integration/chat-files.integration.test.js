import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const realDb = process.env.PRIVACY_TEST_DB === '1' ? describe : describe.skip

realDb('chat files are private', () => {
  let app
  let query
  let files
  let publicUrl

  beforeAll(async () => {
    const { buildApp } = await import('../../src/app.js')
    ;({ query } = await import('../../src/config/database.js'))
    files = await import('../../src/utils/chat-files.js')
    const { UPLOAD_DIR, PUBLIC_BASE } = await import('../../src/modules/uploads/local-uploads.routes.js')
    app = await buildApp()
    await app.ready()
    fs.mkdirSync(path.join(UPLOAD_DIR, 'chat-test'), { recursive: true })
    fs.writeFileSync(path.join(UPLOAD_DIR, 'chat-test', 'a.pdf'), '%PDF-1.4 test')
    publicUrl = `${PUBLIC_BASE}/chat-test/a.pdf`
  })
  afterAll(async () => {
    const { UPLOAD_DIR } = await import('../../src/modules/uploads/local-uploads.routes.js')
    fs.rmSync(path.join(UPLOAD_DIR, 'chat-test'), { recursive: true, force: true })
    await app?.close()
  })

  it('moves an upload out of public storage and serves it only by signed link', async () => {
    const [stored] = await files.protectAttachments([{ url: publicUrl, name: 'a.pdf', type: 'FILE' }])
    expect(stored.url).toMatch(/^private:\d{4}-\d{2}\/[0-9a-f-]+\.pdf$/)
    const { rows } = await query(`SELECT 1 FROM media_deletion_queue WHERE url = $1 AND source = 'chat.upload'`, [publicUrl])
    expect(rows.length).toBeGreaterThan(0)

    const [open] = files.openAttachments([stored])
    const link = new URL(open.url)
    const good = await app.inject({ url: link.pathname + link.search })
    expect(good.statusCode).toBe(200)
    expect(good.headers['content-type']).toBe('application/pdf')
    expect(good.body).toBe('%PDF-1.4 test')

    expect((await app.inject({ url: link.pathname })).statusCode).toBe(403)
    expect((await app.inject({ url: `${link.pathname}?exp=${link.searchParams.get('exp')}&sig=wrong` })).statusCode).toBe(403)
    const old = new URL(files.signedChatUrl(stored.url.slice(8), Date.now() - 5 * 86_400_000))
    expect((await app.inject({ url: old.pathname + old.search })).statusCode).toBe(403)
  })

  it('refuses a private name typed by a sender and leaves other links alone', async () => {
    expect(await files.protectAttachments([{ url: 'private:2026-12/x.pdf' }])).toEqual([])
    const other = { url: 'https://example.com/x.pdf' }
    expect(await files.protectAttachments([other])).toEqual([other])
  })
})
