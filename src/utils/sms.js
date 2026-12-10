import { env } from '../config/env.js'
import { logger } from '../config/logger.js'
import { refreshRuntime } from '../modules/sms-settings/sms-settings.runtime.js'

// Fixed in production; the env override exists only so tests can point at a local fake of 2Factor.
const TWO_FACTOR_BASE = process.env.TWO_FACTOR_BASE_URL || 'https://2factor.in/API/V1'

/**
 * Which 2Factor account to use: the dashboard's SMS OTP settings when switched on, else the legacy env vars,
 * else null (real SMS is not configured).
 * @returns {Promise<{ source: 'dashboard'|'env', apiKey: string, template: string } | null>}
 */
export async function resolveSmsConfig() {
  const rt = await refreshRuntime()
  if (rt.enabled) return { source: 'dashboard', apiKey: rt.apiKey, template: rt.template }
  if (env.SMS_PROVIDER === '2factor' && env.TWO_FACTOR_API_KEY) {
    return { source: 'env', apiKey: env.TWO_FACTOR_API_KEY, template: env.TWO_FACTOR_TEMPLATE || env.TWO_FACTOR_SENDER || 'GroceryAppOTP' }
  }
  return null
}

/** 2Factor SMS balance for a key: also proves the key is valid. No SMS is sent. */
export async function checkSmsBalance(apiKey) {
  try {
    const res = await fetch(`${TWO_FACTOR_BASE}/${encodeURIComponent(apiKey)}/BAL/SMS`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    const data = await res.json().catch(() => null)
    if (data?.Status === 'Success') return { success: true, balance: Number(data.Details), message: `Connected. SMS balance: ${data.Details}` }
    return { success: false, balance: null, message: data?.Details ? `2Factor says: ${data.Details}` : `2Factor returned ${res.status}` }
  } catch (err) {
    return { success: false, balance: null, message: `Could not reach 2Factor (${err.name === 'TimeoutError' ? 'timed out' : err.message})` }
  }
}

/**
 * Normalize phone number to 10-digit Indian mobile number for 2Factor API
 * Strips +91 or 91 prefix if present
 * @param {string} phone
 * @returns {string} 10-digit number
 */
function normalizePhone(phone) {
  // Remove +91 prefix
  if (phone.startsWith('+91')) return phone.slice(3)
  // Remove 91 prefix (if 12-digit number starting with 91)
  if (phone.startsWith('91') && phone.length === 12) return phone.slice(2)
  return phone
}

/**
 * Send OTP via 2Factor.in
 * @param {string} phone - 10-digit Indian mobile number
 * @returns {{ success: boolean, sessionId?: string, message?: string }}
 */
export async function sendSmsOtp(phone, override = null) {
  const cfg = override || (await resolveSmsConfig())
  if (!cfg) {
    logger.warn('SMS provider not configured — skipping real SMS')
    return { success: false, message: 'SMS not configured' }
  }

  try {
    const cleanPhone = normalizePhone(phone)
    // 2Factor API: GET /API/V1/{api_key}/SMS/{phone}/AUTOGEN/{template}
    const url = `${TWO_FACTOR_BASE}/${encodeURIComponent(cfg.apiKey)}/SMS/${cleanPhone}/AUTOGEN/${encodeURIComponent(cfg.template)}`

    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    })

    const data = await res.json()

    if (data.Status === 'Success') {
      logger.info({ phone: phone.slice(-4) }, '2Factor OTP sent')
      return { success: true, sessionId: data.Details }
    }

    logger.error({ phone: phone.slice(-4), error: data }, '2Factor OTP send failed')
    return { success: false, message: data.Details || 'Failed to send OTP' }
  } catch (err) {
    logger.error({ err, phone: phone.slice(-4) }, '2Factor API error')
    return { success: false, message: 'SMS service unavailable' }
  }
}

/**
 * Verify OTP via 2Factor.in
 * @param {string} sessionId - Session ID from sendSmsOtp
 * @param {string} otp - OTP entered by user
 * @returns {{ success: boolean, message?: string }}
 */
export async function verifySmsOtp(sessionId, otp, override = null) {
  const cfg = override || (await resolveSmsConfig())
  if (!cfg) {
    return { success: false, message: 'SMS not configured' }
  }

  try {
    // VERIFY uses sessionId (not VERIFY3 which expects phone number)
    const url = `${TWO_FACTOR_BASE}/${encodeURIComponent(cfg.apiKey)}/SMS/VERIFY/${encodeURIComponent(sessionId)}/${encodeURIComponent(String(otp ?? '').trim())}`

    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    })

    const data = await res.json()

    if (data.Status === 'Success' && data.Details === 'OTP Matched') {
      logger.info('2Factor OTP verified')
      return { success: true }
    }

    logger.warn({ response: data }, '2Factor OTP verify failed')
    return { success: false, message: data.Details || 'Invalid OTP' }
  } catch (err) {
    logger.error({ err }, '2Factor verify API error')
    return { success: false, message: 'SMS service unavailable' }
  }
}
