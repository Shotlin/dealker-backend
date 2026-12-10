import { query } from '../../config/database.js'
import { redis } from '../../config/redis.js'
import { encryptSecret, decryptSecret } from '../../utils/encryption.js'
import { checkSmsBalance, sendSmsOtp, verifySmsOtp } from '../../utils/sms.js'
import { normalizePhoneForOtp } from '../auth/account-deletion-phone.js'
import { invalidateRuntime } from './sms-settings.runtime.js'

/**
 * Admin side of the dashboard "SMS OTP" page. The 2Factor API key is stored encrypted and is never sent back
 * (only its last 4 characters). A real SMS is sent only by `sendTestOtp`, to a phone the admin types.
 */
export class SmsSettingsError extends Error {
  constructor(message, statusCode = 400, code = 'VALIDATION') {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

const TEST_SESSION = (userId, phone) => `smstest:${userId}:${phone}`
const mask = (k) => (k ? `${'•'.repeat(8)}${k.slice(-4)}` : null)
const iso = (d) => d?.toISOString?.() ?? null

async function loadRow() {
  const { rows } = await query('SELECT * FROM sms_settings LIMIT 1')
  return rows[0] || null
}

function storedKey(row) {
  try { return row?.api_key ? decryptSecret(row.api_key) : null } catch { return null }
}

function view(row) {
  const key = storedKey(row)
  return {
    configured: Boolean(key),
    templateName: row?.template_name ?? '',
    isEnabled: Boolean(row?.is_enabled && key && row?.template_name),
    maskedKey: mask(key),
    demoPhones: row?.demo_phones ?? [],
    lastTestedAt: iso(row?.last_tested_at),
    lastTestStatus: row?.last_test_status ?? null,
    lastTestMessage: row?.last_test_message ?? null,
    lastOtpTestAt: iso(row?.last_otp_test_at),
    lastOtpTestStatus: row?.last_otp_test_status ?? null,
    lastOtpTestMessage: row?.last_otp_test_message ?? null,
    updatedAt: iso(row?.updated_at),
  }
}

export async function getAdminSettings() {
  return view(await loadRow())
}

const cleanPhone = (v) => {
  const p = normalizePhoneForOtp(String(v ?? '').trim())
  return /^[6-9]\d{9}$/.test(p) ? p : null
}

/** Demo numbers: 10-digit Indian mobiles, no wildcards, no duplicates, at most 50. */
function parseDemoPhones(list) {
  if (!Array.isArray(list)) throw new SmsSettingsError('demoPhones must be a list of phone numbers')
  const out = []
  for (const raw of list) {
    const p = cleanPhone(raw)
    if (!p) throw new SmsSettingsError(`"${String(raw).slice(0, 20)}" is not a valid 10-digit mobile number`)
    if (!out.includes(p)) out.push(p)
  }
  if (out.length > 50) throw new SmsSettingsError('At most 50 demo numbers are allowed')
  return out
}

/** Check a key (draft or stored) against 2Factor — no SMS is sent. */
export async function testKey({ apiKey } = {}) {
  const key = String(apiKey ?? '').trim() || storedKey(await loadRow())
  if (!key) throw new SmsSettingsError('Enter the 2Factor API key first')
  return checkSmsBalance(key)
}

export async function saveSettings({ apiKey, templateName, isEnabled, demoPhones }, userId) {
  const row = await loadRow()
  if (!row) throw new SmsSettingsError('SMS settings are not set up yet (run the latest migration)', 500, 'NOT_READY')
  let enc = row.api_key
  let template = row.template_name
  let enable = typeof isEnabled === 'boolean' ? isEnabled : Boolean(row.is_enabled)
  let test = null

  if (apiKey !== undefined) {
    if (typeof apiKey !== 'string') throw new SmsSettingsError('apiKey must be text')
    const k = apiKey.trim()
    if (!k) { enc = null; enable = false } else {
      test = await checkSmsBalance(k)
      enc = encryptSecret(k)
      if (!test.success) enable = false   // a key that fails the live check is stored but never switched on
    }
  }
  if (templateName !== undefined) {
    if (typeof templateName !== 'string') throw new SmsSettingsError('templateName must be text')
    const t = templateName.trim()
    if (t.length > 100 || /[^\w .-]/.test(t)) throw new SmsSettingsError('The template name can only have letters, numbers, spaces, dots, dashes and underscores')
    template = t || null
  }
  const phones = demoPhones === undefined ? row.demo_phones : parseDemoPhones(demoPhones)
  if (enable && (!enc || !template)) {
    if (typeof isEnabled === 'boolean' && isEnabled) throw new SmsSettingsError('Add both the API key and the template name before switching real SMS on')
    enable = false
  }

  const { rows } = await query(
    `UPDATE sms_settings SET api_key = $1, template_name = $2, is_enabled = $3, demo_phones = $4,
            last_tested_at = COALESCE($5, last_tested_at), last_test_status = COALESCE($6, last_test_status),
            last_test_message = COALESCE($7, last_test_message), updated_by = $8, updated_at = NOW() RETURNING *`,
    [enc, template, enable && Boolean(enc), phones, test ? new Date() : null, test ? (test.success ? 'SUCCESS' : 'FAILED') : null, test?.message ?? null, userId || null])
  invalidateRuntime()
  return { settings: view(rows[0]), test }
}

/** Send a real OTP SMS to a phone the admin types (with the draft or stored key + template). */
export async function sendTestOtp({ phone, apiKey, templateName }, userId) {
  const p = cleanPhone(phone)
  if (!p) throw new SmsSettingsError('Enter a valid 10-digit mobile number')
  const row = await loadRow()
  const key = String(apiKey ?? '').trim() || storedKey(row)
  const template = String(templateName ?? '').trim() || row?.template_name
  if (!key) throw new SmsSettingsError('Enter the 2Factor API key first')
  if (!template) throw new SmsSettingsError('Enter the OTP template name first')
  const r = await sendSmsOtp(p, { apiKey: key, template })
  if (!r.success) {
    await recordOtpTest(false, `Could not send: ${r.message}`)
    return { sent: false, message: r.message || 'Could not send the SMS' }
  }
  await redis.set(TEST_SESSION(userId, p), JSON.stringify({ sessionId: r.sessionId, key, template }), 'EX', 600)
  return { sent: true, message: `OTP sent to ${p.slice(0, 2)}••••••${p.slice(-2)}. Type the code you receive.` }
}

/** The admin types back the code that arrived by SMS: proof the whole path works. */
export async function verifyTestOtp({ phone, otp }, userId) {
  const p = cleanPhone(phone)
  if (!p) throw new SmsSettingsError('Enter the same 10-digit number you sent the OTP to')
  const raw = await redis.get(TEST_SESSION(userId, p))
  if (!raw) throw new SmsSettingsError('No test OTP is waiting for this number (it expires after 10 minutes). Send it again.', 409, 'NO_TEST_OTP')
  const { sessionId, key, template } = JSON.parse(raw)
  const r = await verifySmsOtp(sessionId, otp, { apiKey: key, template })
  await recordOtpTest(r.success, r.success ? 'A real OTP SMS was delivered and verified' : `Verification failed: ${r.message}`)
  if (r.success) await redis.del(TEST_SESSION(userId, p))
  return { success: r.success, message: r.success ? 'OTP verified. Real SMS login is working.' : (r.message || 'That code is not correct') }
}

async function recordOtpTest(ok, message) {
  await query(`UPDATE sms_settings SET last_otp_test_at = NOW(), last_otp_test_status = $1, last_otp_test_message = $2`, [ok ? 'SUCCESS' : 'FAILED', message.slice(0, 300)])
}
