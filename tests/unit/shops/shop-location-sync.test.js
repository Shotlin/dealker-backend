import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../../src/utils/cache.js', () => ({
  cacheDel: vi.fn(async () => {}),
  cacheDeletePattern: vi.fn(async () => {}),
}))
vi.mock('../../../src/utils/serviceable-pincode-cache.js', () => ({ invalidateServiceablePincodeCache: vi.fn() }))
vi.mock('../../../src/config/bullmq.js', () => ({ allocationQueue: { add: vi.fn(), getJob: vi.fn() } }))
vi.mock('../../../src/config/logger.js', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))

import { onShopLocationChanged, enqueueShopRecompute } from '../../../src/utils/shop-location-sync.js'
import { cacheDel, cacheDeletePattern } from '../../../src/utils/cache.js'
import { invalidateServiceablePincodeCache } from '../../../src/utils/serviceable-pincode-cache.js'

const queueWith = (job) => ({ add: vi.fn(async () => ({})), getJob: vi.fn(async () => job) })

describe('shop location sync', () => {
  beforeEach(() => vi.clearAllMocks())

  it('drops shop caches and queues a recompute when a shop moves', async () => {
    const queue = queueWith(null)
    await onShopLocationChanged(['s1', 's1', 's2'], { queue })
    expect(cacheDel).toHaveBeenCalledWith('bakaloo:shops:v1:s1')
    expect(cacheDel).toHaveBeenCalledWith('bakaloo:shops:v1:s2')
    expect(cacheDeletePattern).toHaveBeenCalledWith('bakaloo:shops:active:*')
    expect(invalidateServiceablePincodeCache).toHaveBeenCalled()
    expect(queue.add).toHaveBeenCalledTimes(2)
    expect(queue.add.mock.calls[0][2]).toEqual({ jobId: 'recompute-by-shop:s1' })
  })

  it('removes a FINISHED job with the same id so a second move is not silently ignored', async () => {
    const job = { getState: vi.fn(async () => 'completed'), remove: vi.fn(async () => {}) }
    const queue = queueWith(job)
    await enqueueShopRecompute('s1', queue)
    expect(job.remove).toHaveBeenCalled()
    expect(queue.add).toHaveBeenCalledWith('recompute-by-shop', { type: 'recompute-by-shop', shopId: 's1' }, { jobId: 'recompute-by-shop:s1' })
  })

  it('queues a follow-up run when one is already running (it may have read the old location)', async () => {
    const job = { getState: vi.fn(async () => 'active'), remove: vi.fn() }
    const queue = queueWith(job)
    await enqueueShopRecompute('s1', queue)
    expect(job.remove).not.toHaveBeenCalled()
    expect(queue.add.mock.calls[0][2].jobId).toMatch(/^recompute-by-shop:s1:next:\d+$/)
  })

  it('never throws when the queue is down', async () => {
    const queue = { getJob: vi.fn(async () => { throw new Error('redis down') }), add: vi.fn() }
    await expect(onShopLocationChanged(['s1'], { queue })).resolves.toBeUndefined()
  })
})
