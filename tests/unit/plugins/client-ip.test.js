import { describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

vi.mock('../../../src/config/redis.js', () => ({ redis: {} }))
vi.mock('../../../src/config/env.js', () => ({ env: {} }))
const { trustProxyHops } = await import('../../../src/plugins/trust-proxy.js')
const { clientIpKey, isExempt } = await import('../../../src/plugins/rateLimit.plugin.js')

describe('client IP behind one proxy', () => {
  it('ignores headers the caller wrote and uses the hop nginx added', async () => {
    const app = Fastify({ trustProxy: trustProxyHops(1) })
    app.get('/', async (request) => ({ ip: clientIpKey(request) }))
    const res = await app.inject({
      url: '/',
      remoteAddress: '172.18.0.1',
      headers: { 'cf-connecting-ip': '1.1.1.1', 'x-real-ip': '2.2.2.2', 'x-forwarded-for': '3.3.3.3, 9.9.9.9' },
    })
    expect(res.json().ip).toBe('9.9.9.9')
  })

  it('does not believe a caller who reaches the server directly', async () => {
    const app = Fastify({ trustProxy: trustProxyHops(1) })
    app.get('/', async (request) => ({ ip: clientIpKey(request) }))
    const res = await app.inject({ url: '/', remoteAddress: '8.8.4.4', headers: { 'x-forwarded-for': '1.1.1.1' } })
    expect(res.json().ip).toBe('8.8.4.4')
  })
})

describe('never throttled', () => {
  it('covers the paths the payment and courier services call', () => {
    for (const url of ['/health/ready', '/api/v1/payments/webhook', '/api/webhook/shipping/DELHIVERY?secret=x']) {
      expect(isExempt({ url })).toBe(true)
    }
    expect(isExempt({ url: '/api/v1/auth/send-otp' })).toBe(false)
  })
})
