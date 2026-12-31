import { describe, expect, it } from 'vitest'
import { redactUrl } from '../../../src/utils/log-redact.js'

describe('request log URLs', () => {
  it('hides secrets and phone searches, keeps the rest', () => {
    expect(redactUrl('/api/webhook/shipping/DELHIVERY?secret=abc123')).toBe('/api/webhook/shipping/DELHIVERY?secret=***')
    expect(redactUrl('/api/v1/admin/users?page=2&search=9876543210&sort=new')).toBe('/api/v1/admin/users?page=2&search=***&sort=new')
    expect(redactUrl('/health')).toBe('/health')
  })
})
