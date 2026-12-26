import { CartController } from './cart.controller.js'
import { wholesaleGuard } from '../../middlewares/wholesale-guard.js'
import { CartService } from './cart.service.js'
import { CartRepository } from './cart.repository.js'
import { BillSummaryService } from './bill-summary.service.js'
import { PaymentSettingsService } from '../payment-settings/payment-settings.service.js'
import * as orderExchanges from '../order-exchanges/order-exchanges.service.js'
import { resolveCoords } from '../sell-requests/exchange-radius.js'
import { SellError } from '../sell-requests/sell-requests.service.js'
import { ProductsService } from '../products/products.service.js'
import { ProductsRepository } from '../products/products.repository.js'
import {
  getCartSchema,
  addItemSchema,
  updateItemSchema,
  removeItemSchema,
  clearCartSchema,
  validateCartSchema,
  getCartSummarySchema,
  getQuickAddSchema,
  updateTipSchema,
  updateDeliveryInstructionsSchema,
} from './cart.schema.js'

/**
 * Cart routes plugin
 * Prefix: /api/v1/cart
 * All routes require authentication
 */
export default async function cartRoutes(fastify) {
  const repository = new CartRepository()
  const service = new CartService(repository, { fastify })
  const paymentSettingsService = new PaymentSettingsService()
  const billSummaryService = new BillSummaryService({
    cartService: service,
    cartRepository: repository,
    paymentSettingsService,
  })
  const productsService = new ProductsService(new ProductsRepository())
  const controller = new CartController(service, billSummaryService, repository, productsService)

  // All cart routes require auth
  fastify.addHook('preHandler', fastify.authenticate)
  fastify.addHook('preHandler', wholesaleGuard)

  // GET / — Get current cart
  fastify.get('/', {
    schema: getCartSchema,
  }, controller.get.bind(controller))

  // GET /summary — Full bill breakdown
  fastify.get('/summary', {
    schema: getCartSummarySchema,
  }, controller.getSummary.bind(controller))

  // GET /points — Dealkr Points preview for this cart
  fastify.get('/points', {
    schema: {
      tags: ['Cart'],
      summary: 'Dealkr Points: balance, redeemable on this cart, points this order would earn',
      querystring: { type: 'object', properties: { couponDiscount: { type: 'number', minimum: 0 }, priceMode: { type: 'string' } } },
    },
  }, controller.getPoints.bind(controller))

  // GET /quick-add — "Quick Add" rail suggestions based on cart contents
  fastify.get('/quick-add', {
    schema: getQuickAddSchema,
  }, controller.getQuickAdd.bind(controller))

  // POST /items — Add item to cart
  fastify.post('/items', {
    schema: addItemSchema,
  }, controller.addItem.bind(controller))

  // PUT /items/:productId — Update quantity
  fastify.put('/items/:productId', {
    schema: updateItemSchema,
  }, controller.updateItem.bind(controller))

  // DELETE /items/:productId — Remove item
  fastify.delete('/items/:productId', {
    schema: removeItemSchema,
  }, controller.removeItem.bind(controller))

  // DELETE / — Clear cart
  fastify.delete('/', {
    schema: clearCartSchema,
  }, controller.clear.bind(controller))

  // POST /validate — Validate cart before checkout
  fastify.post('/validate', {
    schema: validateCartSchema,
  }, controller.validate.bind(controller))

  // PUT /tip — Save tip amount
  fastify.put('/tip', {
    schema: updateTipSchema,
  }, controller.updateTip.bind(controller))

  // PUT /delivery-instructions — Save delivery instructions
  fastify.put('/delivery-instructions', {
    schema: updateDeliveryInstructionsSchema,
  }, controller.updateInstructions.bind(controller))

  // ── Exchange (trade-in) applied to a product in the cart ──
  const exchangeWrap = (fn) => async (request, reply) => {
    try { return { success: true, data: await fn(request) } } catch (err) {
      if (err instanceof SellError) return reply.code(err.statusCode).send({ success: false, code: err.code, message: err.message })
      throw err
    }
  }
  const uuid = { type: 'string', format: 'uuid' }
  // the device position: only used for a customer who has no saved address yet
  const coordProps = { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } }
  fastify.get('/exchange', { schema: { tags: ['Cart'], summary: 'Exchanges applied to products (net price per product)', querystring: { type: 'object', properties: { productId: uuid, ...coordProps } } } },
    exchangeWrap(async (r) => orderExchanges.listApplied(r.user.id, r.query?.productId || null, await resolveCoords(r))))
  fastify.post('/exchange', { schema: { tags: ['Cart'], summary: 'Apply a saved exchange to a product', body: { type: 'object', required: ['productId', 'requestId'], properties: { productId: uuid, requestId: uuid, ...coordProps }, additionalProperties: false } } },
    exchangeWrap(async (r) => orderExchanges.applyToCart(r.user.id, r.body, await resolveCoords(r))))
  fastify.delete('/exchange/:productId', { schema: { tags: ['Cart'], summary: 'Remove the exchange from a product', params: { type: 'object', required: ['productId'], properties: { productId: uuid } } } },
    exchangeWrap(async (r) => orderExchanges.removeFromCart(r.user.id, r.params.productId, await resolveCoords(r))))
}
