import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/config/database.js', () => ({
  query: vi.fn(async () => ({ rows: [{ name: 'Asha', phone: '9999999999', email: 'a@x.in', id: 'u1' }] })),
}))
vi.mock('../../../src/middlewares/vendor-scope.js', () => ({
  requireVendorScope: () => async (request) => { request.vendorId = 'v1' },
}))

const { vendorGrowthRoutes } = await import('../../../src/modules/vendor-growth/vendor-growth.routes.js')

describe('GET /followers', () => {
  it('returns names only, even if the query returns contact fields', async () => {
    const app = Fastify()
    app.decorate('authenticate', async () => {})
    await app.register(vendorGrowthRoutes)
    const res = await app.inject({ method: 'GET', url: '/followers' })
    expect(res.json()).toEqual({ success: true, data: [{ name: 'Asha' }] })
    await app.close()
  })
})
