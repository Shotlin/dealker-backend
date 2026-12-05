/**
 * One definition of "which shops can a customer buy from": their own storefront
 * shop PLUS every vendor shop with an approved, live listing. Search, home
 * sections and category pages all use it, so a product is never visible in one
 * place and missing in another.
 */
import { cacheGet, cacheSet } from '../../utils/cache.js'
import { logger } from '../../config/logger.js'
import { ProductsRepository } from './products.repository.js'

const KEY = 'products:marketplace-shops:v1'
const repository = new ProductsRepository()

/**
 * @param {string[]|null} base  null (staff) and [] (no storefront) pass through unchanged
 * @param {{ findMarketplaceShopIds: () => Promise<string[]> }} [repo]
 * @returns {Promise<string[]|null>} own shop(s) first, then vendor shops
 */
export async function withMarketplaceShops(base, repo = repository) {
  if (!Array.isArray(base) || base.length === 0) return base
  let extra = await cacheGet(KEY)
  if (!Array.isArray(extra)) {
    try {
      extra = await repo.findMarketplaceShopIds()
      await cacheSet(KEY, extra, 60)
    } catch (err) {
      logger.error({ err: err.message }, 'products.marketplace_shops failed')
      return base
    }
  }
  return extra.length ? [...new Set([...base, ...extra])] : base
}
