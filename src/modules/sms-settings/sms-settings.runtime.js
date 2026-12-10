import { query } from '../../config/database.js'
import { decryptSecret } from '../../utils/encryption.js'
import { normalizePhoneForOtp } from '../auth/account-deletion-phone.js'

/**
 * What the OTP code needs from `sms_settings` (migration 260), cached for 30 s so every login does not hit the
 * database. `getRuntime()` is synchronous (the rate limiter needs it) and returns the last loaded copy;
 * `refreshRuntime()` reloads when the cache is old. Nothing here ever throws: a missing table or a key that
 * cannot be decrypted simply means "dashboard SMS is off".
 */
const TTL_MS = 30_000
let loadedAt = 0
let runtime = { enabled: false, apiKey: null, template: null, demoPhones: new Set() }

export const getRuntime = () => runtime

export const invalidateRuntime = () => { loadedAt = 0 }

export async function refreshRuntime() {
  if (Date.now() - loadedAt < TTL_MS) return runtime
  loadedAt = Date.now()
  try {
    const { rows } = await query('SELECT api_key, template_name, is_enabled, demo_phones FROM sms_settings LIMIT 1')
    const row = rows[0]
    let apiKey = null
    try { apiKey = row?.api_key ? decryptSecret(row.api_key) : null } catch { apiKey = null }
    const template = row?.template_name?.trim() || null
    runtime = {
      enabled: Boolean(row?.is_enabled && apiKey && template),
      apiKey,
      template,
      demoPhones: new Set((row?.demo_phones || []).map((p) => normalizePhoneForOtp(p)).filter(Boolean)),
    }
  } catch {
    runtime = { enabled: false, apiKey: null, template: null, demoPhones: new Set() }
  }
  return runtime
}
