import { describe, expect, it } from 'vitest'
import Fastify from 'fastify'

import corsPlugin from '../../../src/plugins/cors.plugin.js'

async function buildApp() {
  const app = Fastify()
  await app.register(corsPlugin)
  app.get('/health', async () => ({ ok: true }))
  await app.ready()
  return app
}

describe('cors.plugin', () => {
  it('refuses a stranger site, also on vercel.app', async () => {
    const app = await buildApp()
    const response = await app.inject({ url: '/health', headers: { origin: 'https://evil.vercel.app' } })
    expect(response.headers['access-control-allow-origin']).toBeUndefined()
    await app.close()
  })

  it('allows the configured dashboard origin through preflight', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/health',
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization, content-type',
      },
    })

    expect(response.statusCode).toBe(204)
    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:3000')
    expect(response.headers['access-control-allow-credentials']).toBe('true')
    await app.close()
  })

  it('lets the website send the headers it uses', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/health',
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization,content-type,x-storefront-token,if-none-match',
      },
    })
    expect(response.headers['access-control-allow-headers']).toContain('If-None-Match')
    expect(response.headers['access-control-allow-headers']).toContain('X-Storefront-Token')
    await app.close()
  })
})
