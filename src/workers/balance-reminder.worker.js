import { logger } from '../config/logger.js'
import { sweepBalanceReminders } from '../modules/balance-reminders/balance-reminders.service.js'

/** Hourly sweep: remind buyers who still owe the balance of a partial payment (B2B + B2C). */
export function createBalanceReminderProcessor() {
  return async function processBalanceReminderJob(job) {
    const type = job?.data?.type || job?.name
    if (type === 'sweep') return { type, ...(await sweepBalanceReminders()) }
    logger.warn({ jobId: job?.id, type }, 'Unknown balance-reminder job type')
    return { type: 'unknown', skipped: true }
  }
}

/** Register the hourly beat (fixed jobId keeps it idempotent across restarts, like the auction beats). */
export async function scheduleBalanceReminders(queue) {
  if (!queue) return
  await queue.add('sweep', { type: 'sweep' }, {
    repeat: { pattern: '0 * * * *', tz: 'UTC' }, jobId: 'balance-reminder-sweep', removeOnComplete: true, removeOnFail: true,
  })
  logger.info({ action: 'balance_reminder_beat_registered' }, 'Balance reminder sweep registered (hourly)')
}
