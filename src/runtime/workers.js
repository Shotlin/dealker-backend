import { logger } from '../config/logger.js'
import {
  orderQueue,
  settlementQueue,
  payoutQueue,
  addressPurgeQueue,
  auctionsQueue,
  balanceRemindersQueue,
  closeBullMQ,
  startNotificationWorker,
  startOrderWorker,
  startSmsWorker,
  startThemeWorker,
  startAllocationWorker,
  startSettlementWorker,
  startPayoutWorker,
  startStockNotificationsWorker,
  startReportPrecomputeWorker,
  startAddressPurgeWorker,
  startAuctionWorker,
  startBalanceReminderWorker,
} from '../config/bullmq.js'

export async function startWorkerRuntime() {
  const {
    processNotificationJob,
    processOrderJob,
    processSmsJob,
    processThemeJob,
    clearLegacyAssignmentTimeoutJobs,
  } = await import('../workers/processors.js')

  const { createAllocationProcessor } = await import(
    '../workers/allocation.worker.js'
  )

  const { createSettlementProcessor, scheduleSettlementCron } = await import(
    '../workers/settlement.worker.js'
  )

  const { createPayoutProcessor, schedulePayoutCron } = await import(
    '../workers/payout.worker.js'
  )

  const { createStockNotificationsProcessor } = await import(
    '../workers/stock-notifications.worker.js'
  )

  const { createReportPrecomputeProcessor } = await import(
    '../workers/report-precompute.worker.js'
  )

  const { createAddressPurgeProcessor, scheduleAddressPurgeCron } = await import(
    '../workers/address-purge.worker.js'
  )

  const { createAuctionProcessor, scheduleAuctionBeats } = await import(
    '../workers/auction.worker.js'
  )

  const { createBalanceReminderProcessor, scheduleBalanceReminders } = await import(
    '../workers/balance-reminder.worker.js'
  )

  const { startEventLoopMonitor } = await import(
    '../utils/event-loop-monitor.js'
  )

  startNotificationWorker(processNotificationJob)
  startOrderWorker(processOrderJob)
  startSmsWorker(processSmsJob)
  startThemeWorker(processThemeJob)
  startAllocationWorker(createAllocationProcessor())
  startSettlementWorker(
    createSettlementProcessor({ queue: settlementQueue })
  )
  startPayoutWorker(createPayoutProcessor({ queue: payoutQueue }))
  // (Scheduled-orders worker removed with the quick-commerce module strip —
  // its worker file no longer exists, and importing it crashed the whole runtime.)
  // Stock-notifications worker (task 13.2) — fans out restock push +
  // in-app notifications to every customer who wishlisted a product
  // when its Shop_Product transitions from stock 0 → positive
  // (Requirements 3.4, 11.6).
  startStockNotificationsWorker(createStockNotificationsProcessor())
  // Report-precompute worker (task 13.4) — runs slow report queries
  // (>100ms median) and caches results to Redis under deterministic keys.
  startReportPrecomputeWorker(createReportPrecomputeProcessor())
  // Address-purge worker — daily job that hard-deletes soft-deleted
  // addresses once their security/audit retention window has elapsed.
  startAddressPurgeWorker(createAddressPurgeProcessor())

  // Auction worker — starts/closes auctions on time, sweeps payment deadlines.
  startAuctionWorker(createAuctionProcessor())

  // Balance reminders — hourly sweep for unpaid partial-payment balances (B2B + B2C).
  startBalanceReminderWorker(createBalanceReminderProcessor())

  // Subscription sweeper — expires lapsed plans, warns before expiry.
  const { startSubscriptionSweeper } = await import('../workers/subscription.worker.js')
  startSubscriptionSweeper()
  const { startEvidenceCleanup } = await import('../workers/evidence-cleanup.worker.js')
  startEvidenceCleanup()
  const { startDataRetention } = await import('../workers/data-retention.worker.js')
  startDataRetention()

  // Promo campaigns — starts/ends scheduled discounts and sections on time.
  const { startPromoCampaignWorker } = await import('../workers/promo-campaign.worker.js')
  startPromoCampaignWorker()
  const { startAlertSweeper } = await import('../workers/alert-sweep.worker.js')
  startAlertSweeper()

  // Event-loop blocking detector (task 13.6) — logs warning when
  // the event loop is blocked for >100ms.
  startEventLoopMonitor()

  try {
    await scheduleSettlementCron(settlementQueue)
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Settlement daily cron registration failed'
    )
  }

  try {
    await schedulePayoutCron(payoutQueue)
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Payout weekly cron registration failed'
    )
  }

  try {
    await scheduleAuctionBeats(auctionsQueue)
  } catch (err) {
    logger.warn({ err: err.message }, 'Auction beat registration failed')
  }

  try {
    await scheduleBalanceReminders(balanceRemindersQueue)
  } catch (err) {
    logger.warn({ err: err.message }, 'Balance reminder beat registration failed')
  }

  try {
    await scheduleAddressPurgeCron(addressPurgeQueue)
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Address-purge daily cron registration failed'
    )
  }

  try {
    const removedTimeoutJobs = await clearLegacyAssignmentTimeoutJobs()
    if (removedTimeoutJobs > 0) {
      logger.info(
        { removedTimeoutJobs },
        'Cleared legacy assignment timeout jobs'
      )
    }
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Legacy assignment timeout jobs were not cleared'
    )
  }

  try {
    await orderQueue.add(
      'auto-assign-backlog',
      { type: 'auto-assign-backlog', limit: 500 },
      {
        jobId: 'auto-assign-backlog-startup',
        removeOnComplete: true,
        removeOnFail: true,
      }
    )
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Startup backlog auto-assign job was not queued'
    )
  }

  logger.info('BullMQ workers started')
}

export async function closeWorkerRuntime() {
  await closeBullMQ()
  logger.info('BullMQ queues and workers closed')
}
