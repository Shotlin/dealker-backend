import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/config/env.js', () => ({ env: { CLOUDINARY_CLOUD_NAME: 'dealkr' } }))

const { cleanAttachments, attachmentPreview } = await import('../../src/utils/chat-attachments.js')
const bad = (m) => Object.assign(new Error(m), { statusCode: 422 })

describe('chat attachments', () => {
  it('accepts our own uploads (local path and our Cloudinary account), nothing else', () => {
    const ok = cleanAttachments([
      { url: 'http://localhost:4500/uploads/2026-11/a.jpg', name: 'a.jpg', type: 'IMAGE', size: 10 },
      { url: 'https://res.cloudinary.com/dealkr/raw/upload/v1/x/b.pdf', name: 'b.pdf' },
    ], bad)
    expect(ok.map((a) => a.type)).toEqual(['IMAGE', 'FILE'])
    for (const url of ['https://res.cloudinary.com/someone-else/image/upload/a.jpg', 'https://evil.example.com/a.jpg', 'javascript:alert(1)', 'ftp://x/y', ''])
      expect(() => cleanAttachments([{ url, name: 'a' }], bad)).toThrow()
  })
  it('limits to five, trims names, previews', () => {
    const f = { url: 'http://localhost:4500/uploads/2026-11/a.jpg', name: 'a.jpg' }
    expect(() => cleanAttachments(Array(6).fill(f), bad)).toThrow()
    expect(cleanAttachments([{ ...f, name: ' x\ny ' }], bad)[0].name).toBe('x y')
    expect(cleanAttachments(null, bad)).toEqual([])
    expect(attachmentPreview([{ type: 'IMAGE' }])).toBe('📷 Photo')
    expect(attachmentPreview([{ type: 'FILE', name: 'b.pdf' }])).toBe('📎 b.pdf')
    expect(attachmentPreview([{}, {}])).toBe('📎 2 attachments')
  })
})
