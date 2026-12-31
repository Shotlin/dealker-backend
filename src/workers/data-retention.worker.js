/**
 * Daily removal of old technical data about people (DPDP: do not keep what is no longer needed).
 * Orders, payments, invoices, KYC, consent and audit records are never touched here.
 * It only COUNTS unless DATA_RETENTION_APPLY=true.
 * One year is the minimum for anything that records sign-ins or activity (DPDP Rules, rule 6).
 */
import { query } from '../config/database.js'
import { logger } from '../config/logger.js'

export const RETENTION_RULES = [
  { name: 'diagnostic events', table: 'app_diagnostic_events', where: `created_at < NOW() - INTERVAL '365 days'` },
  { name: 'product views', table: 'product_views', where: `viewed_at < NOW() - INTERVAL '365 days'` },
  { name: 'ended sign-in sessions', table: 'user_device_sessions', where: `expires_at < NOW() - INTERVAL '365 days'` },
  { name: 'dead push tokens', table: 'fcm_tokens', where: `is_active = FALSE AND updated_at < NOW() - INTERVAL '90 days'` },
  { name: 'read notifications', table: 'notifications', where: `is_read = TRUE AND created_at < NOW() - INTERVAL '365 days'` },
  // The click stays (it is what the vendor was billed for); only the network address goes.
  { name: 'ad click addresses', table: 'ad_clicks', where: `ip IS NOT NULL AND created_at < NOW() - INTERVAL '365 days'`, set: 'ip = NULL' },
]

export async function runDataRetention({ apply = process.env.DATA_RETENTION_APPLY === 'true' } = {}) {
  const result = {}
  for (const rule of RETENTION_RULES) {
    try {
      if (apply) {
        const sql = rule.set ? `UPDATE ${rule.table} SET ${rule.set} WHERE ${rule.where}` : `DELETE FROM ${rule.table} WHERE ${rule.where}`
        result[rule.name] = (await query(sql)).rowCount
      } else {
        result[rule.name] = (await query(`SELECT COUNT(*)::int AS n FROM ${rule.table} WHERE ${rule.where}`)).rows[0].n
      }
    } catch (err) {
      logger.error({ err: err.message, rule: rule.name }, 'Data retention rule failed')
      result[rule.name] = null
    }
  }
  logger.info({ action: 'data_retention', apply, result }, apply ? 'Old data removed' : 'Old data counted only')
  return result
}

const EVERY_MS = 24 * 60 * 60 * 1000
let handle = null

export function startDataRetention() {
  if (handle) return
  handle = setInterval(runDataRetention, EVERY_MS)
  handle.unref?.()
  setTimeout(runDataRetention, 60_000).unref?.()
}
