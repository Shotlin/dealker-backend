import { buildApp } from './app.js'
import { startDemandPaySweep } from './modules/b2b/demand-pay.js'
import { startCourierPoller } from './modules/courier-bookings/courier-sync.js'
import { startVendorGeoReconcile } from './utils/vendor-geo-reconcile.js'
import { refundLeads } from './modules/deal-fees/deal-fees.service.js'
import { startCatalogChangeListener, stopCatalogChangeListener } from './utils/catalog-change-listener.js'
import { env } from './config/env.js'
import { testConnection, closePool } from './config/database.js'
import { closeRedis } from './config/redis.js'
import { logger } from './config/logger.js'
import { runPermissionAudit } from './utils/permission-audit.js'
import { refreshRazorpayClient } from './config/razorpay.js'
import { ShiprocketOrdersService } from './modules/shiprocket/shiprocket.orders.service.js'
import { startCampaignScheduler, stopCampaignScheduler } from './workers/campaign-scheduler.worker.js'
import { startPaymentExpiryWorker, stopPaymentExpiryWorker } from './workers/payment-expiry.worker.js'
import { startAbandonedCartWorker, stopAbandonedCartWorker } from './workers/abandoned-cart.worker.js'
import { startSubscriptionSweeper } from './workers/subscription.worker.js'
import { startEvidenceCleanup } from './workers/evidence-cleanup.worker.js'
import { startMediaCleanup } from './modules/uploads/media-cleanup.js'
import { startPromoCampaignWorker } from './workers/promo-campaign.worker.js'
import { startAlertSweeper } from './workers/alert-sweep.worker.js'
import {
  startWalletTopupReconciliationWorker,
  stopWalletTopupReconciliationWorker,
} from './workers/wallet-topup-reconciliation.worker.js'

const start = async () => {
  try {
    // Test database connection before starting
    await testConnection()

    // Load the active Razorpay credentials (dashboard-managed, falls back
    // to env vars) before anything that might touch payments can run.
    await refreshRazorpayClient()

    // Build Fastify app
    const app = await buildApp()

    // ─── BOOT-TIME PERMISSION AUDIT (R17 AC#9, task 2.7) ───────────
    // After every plugin and module route has been registered, ensure
    // each protected dashboard route declares a canonical Permission_String
    // (design §4.5). `app.ready()` flushes all pending registrations so
    // every onRoute hook callback has fired into `app.permissionAuditRoutes`.
    // When STRICT_PERMISSION_AUDIT is true and any violation is found, abort
    // boot with exit code 1 per R17 AC#9; otherwise log a warning so the
    // misconfiguration stays visible while Phase C wires permissions in.
    await app.ready()
    const audit = runPermissionAudit({
      collectedRoutes: app.permissionAuditRoutes,
      strict: env.STRICT_PERMISSION_AUDIT,
      logger,
    })
    if (!audit.ok) {
      // Logged at error level inside runPermissionAudit. Close the
      // half-built app to release sockets and DB clients before exit so
      // graceful shutdown observers do not see a stuck process.
      await app.close().catch(() => {})
      await closePool().catch(() => {})
      await closeRedis().catch(() => {})
      process.exit(1)
    }

    // Start listening
    await app.listen({ port: env.PORT, host: env.HOST })
    // Clear product/home caches the moment listings change in the DB.
    startCatalogChangeListener()

    logger.info(`🚀 ${env.APP_NAME} running on http://${env.HOST}:${env.PORT}`)
    if (env.ENABLE_SWAGGER) {
      logger.info(`📖 Swagger docs at http://localhost:${env.PORT}/documentation`)
    }
    if (app.io) {
      logger.info(`🔌 Socket.IO ready on ws://${env.HOST}:${env.PORT}`)
    }

    // Shiprocket Quick tracking poller (no-op while nothing is active)
    const shiprocketOrders = new ShiprocketOrdersService()
    setInterval(() => { shiprocketOrders.syncActive().catch(() => {}) }, 60_000).unref()

    // Demand deals: remind buyers who have not paid, close what nobody paid for
    startDemandPaySweep()

    // Delhivery parcels: shipped / out for delivery / delivered are applied by themselves
    startCourierPoller()

    // A vendor's saved map pin and their shop's pin must agree (every "nearby" feature reads the shop's); heals + clears caches.
    startVendorGeoReconcile()

    // Safety net: a lead fee paid for a repair the customer then cancelled / declined always goes back to the vendor's wallet
    // (the cancel itself triggers it at once; this catches anything that was missed). Idempotent — a refunded fee is never refunded twice.
    setTimeout(() => refundLeads(), 30_000).unref?.()
    setInterval(() => refundLeads(), 5 * 60 * 1000).unref?.()

    // Start campaign scheduler poller
    startCampaignScheduler()

    // Start payment expiry worker (cleans up abandoned 15-min payment windows)
    startPaymentExpiryWorker()
    // Idempotent clocks (atomic claims) — safe even if a separate worker process also runs them.
    startSubscriptionSweeper()
    startEvidenceCleanup()
    startMediaCleanup()
    startPromoCampaignWorker()
    startAlertSweeper()

    // Start abandoned-cart sweep (detects idle carts; pushes live updates to the dashboard)
    startAbandonedCartWorker(app)

    // Start wallet top-up reconciliation worker (catches payments Razorpay
    // captured but the app never confirmed back to us)
    startWalletTopupReconciliationWorker()

    // PM2 ready signal
    if (process.send) {
      process.send('ready')
    }

    // ─── GRACEFUL SHUTDOWN ──────────────────────────
    const shutdown = async (signal) => {
      logger.info({ signal }, 'Shutdown signal received')

      // Stop campaign scheduler
      stopCampaignScheduler()

      // Stop payment expiry worker
      stopPaymentExpiryWorker()

      // Stop abandoned-cart sweep
      stopAbandonedCartWorker()

      // Stop wallet top-up reconciliation worker
      stopWalletTopupReconciliationWorker()

      await stopCatalogChangeListener()

      // Close Socket.IO
      if (app.io) {
        app.io.close()
        logger.info('Socket.IO closed')
      }

      // Stop accepting new connections
      await app.close()
      logger.info('Fastify closed')

      // Close database pool
      await closePool()
      logger.info('PostgreSQL pool closed')

      // Close Redis
      await closeRedis()
      logger.info('Redis closed')

      logger.info('Graceful shutdown complete')
      process.exit(0)
    }

    process.on('SIGINT', () => shutdown('SIGINT'))
    process.on('SIGTERM', () => shutdown('SIGTERM'))

    // Unhandled errors — log and exit
    process.on('unhandledRejection', (err) => {
      logger.fatal({ err }, 'Unhandled rejection')
      process.exit(1)
    })

    process.on('uncaughtException', (err) => {
      logger.fatal({ err }, 'Uncaught exception')
      process.exit(1)
    })
  } catch (err) {
    logger.fatal({ err }, 'Failed to start server')
    process.exit(1)
  }
}

start()
