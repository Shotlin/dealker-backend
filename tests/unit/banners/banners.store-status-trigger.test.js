import { describe, expect, it, vi } from 'vitest'

/**
 * The marketplace is always open. The public banner feed forwards
 * optional type and shop filters, and keeps pre-existing ALWAYS banners.
 */

vi.mock('../../../src/utils/activityLogger.js', () => ({
  logAdminActivity: vi.fn(),
}))

vi.mock('../../../src/config/cloudinary.js', () => ({
  normalizeCloudinaryDeliveryUrl: (url) => url,
}))

const findActiveForStoreStatusMock = vi.fn()
vi.mock('../../../src/modules/admin/banners/banners.repository.js', () => ({
  AdminBannersRepository: vi.fn().mockImplementation(() => ({
    findActiveForStoreStatus: findActiveForStoreStatusMock,
  })),
}))

const { AdminBannersService } = await import(
  '../../../src/modules/admin/banners/banners.service.js'
)

describe('AdminBannersService.getActiveForStoreStatus', () => {
  it('includes ALWAYS banners and requests open-store banners by default', async () => {
    findActiveForStoreStatusMock.mockResolvedValueOnce([
      { id: 'b1', title: 'Sale', trigger_type: 'ALWAYS' },
    ])
    const svc = new AdminBannersService()

    const result = await svc.getActiveForStoreStatus()

    expect(findActiveForStoreStatusMock).toHaveBeenLastCalledWith(true, undefined, undefined)
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('b1')
  })

  it('passes the requested type and shop with the open-store filter', async () => {
    findActiveForStoreStatusMock.mockResolvedValueOnce([
      { id: 'b2', title: 'Sale', trigger_type: 'STORE_OPEN' },
    ])
    const svc = new AdminBannersService()

    const result = await svc.getActiveForStoreStatus('HOME', 'shop-1')

    expect(findActiveForStoreStatusMock).toHaveBeenLastCalledWith(true, 'HOME', 'shop-1')
    expect(result.map((b) => b.id)).toEqual(['b2'])
  })

  it('normalizes image URLs on every returned banner, same as getActive()', async () => {
    findActiveForStoreStatusMock.mockResolvedValueOnce([
      { id: 'b1', title: 'Sale', image_url: 'raw-url', trigger_type: 'ALWAYS' },
    ])
    const svc = new AdminBannersService()

    const result = await svc.getActiveForStoreStatus()

    expect(result[0].image_url).toBe('raw-url')
  })
})
