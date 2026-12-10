import { getClient, query } from '../../config/database.js'
import { getRuntime } from '../sms-settings/sms-settings.runtime.js'
import { env } from '../../config/env.js'
import { redis } from '../../config/redis.js'
import { invalidateAuthContext } from '../../utils/auth-context.js'
import { CartRepository } from '../cart/cart.repository.js'
import { readDeletionBlockers } from './account-deletion-blockers.js'
import { scrubAccountData } from './account-deletion-data.js'
import { deletionPhoneHash, normalizePhoneForOtp } from './account-deletion-phone.js'
import { refreshKeyFor } from './auth.service.js'

const ELIGIBLE_ROLES = new Set(['CUSTOMER', 'VENDOR', 'VENDOR_OWNER', 'RIDER', 'DELIVERY'])
const PROTECTED_PHONES = new Set(['9000000001', '9000000003'])

export class AccountDeletionError extends Error {
  constructor(statusCode, code, message, blockers) {
    super(message)
    this.statusCode = statusCode
    this.code = code
    this.blockers = blockers
  }
}

function requireEligible(user) {
  if (!user) throw new AccountDeletionError(404, 'ACCOUNT_NOT_FOUND', 'Account not found.')

  const demoPhones = [...String(env.DEMO_OTP_PHONES || '').split(',').map(normalizePhoneForOtp).filter(Boolean), ...getRuntime().demoPhones]
  const phone = normalizePhoneForOtp(user.phone)
  const protectedPhone = PROTECTED_PHONES.has(phone) || demoPhones.includes(phone)
  if (!ELIGIBLE_ROLES.has(user.role) || user.platform_role || user.is_staff
      || (protectedPhone && process.env.ALLOW_DEMO_ACCOUNT_DELETION !== '1')) {
    throw new AccountDeletionError(403, 'ACCOUNT_DELETION_NOT_ALLOWED', 'Self-service deletion is unavailable for this account. Contact Dealkr support.')
  }
}

async function loadUser(run, userId) {
  const { rows: [user] } = await run(`
    SELECT u.id, u.phone, u.email, u.role::text AS role, u.platform_role, u.deleted_at, u.scheduled_purge_at,
      (EXISTS (SELECT 1 FROM shop_staff s WHERE s.user_id = u.id AND s.is_active AND s.deleted_at IS NULL)
       OR EXISTS (SELECT 1 FROM vendor_users v
                   WHERE v.user_id = u.id AND v.is_active AND v.deleted_at IS NULL AND v.role <> 'VENDOR_OWNER')) AS is_staff
    FROM users u WHERE u.id = $1
  `, [userId])
  return user
}

async function loadVendorOwnership(run, userId, lock = false) {
  if (lock) {
    // Re-read memberships after acquiring the locks so simultaneous deletions of two owners
    // agree on who is the last owner.
    await run(`
      SELECT v.id FROM vendors v JOIN vendor_users member ON member.vendor_id = v.id
       WHERE member.user_id = $1 AND member.role = 'VENDOR_OWNER'
         AND member.is_active AND member.deleted_at IS NULL AND v.deleted_at IS NULL
       ORDER BY v.id FOR UPDATE OF v
    `, [userId])
  }
  const { rows } = await run(`
    SELECT v.id, NOT EXISTS (
      SELECT 1 FROM vendor_users other
      WHERE other.vendor_id = v.id AND other.user_id <> $1 AND other.role = 'VENDOR_OWNER'
        AND other.is_active AND other.deleted_at IS NULL
    ) AS last_owner
      FROM vendors v
      JOIN vendor_users member ON member.vendor_id = v.id
     WHERE member.user_id = $1 AND member.role = 'VENDOR_OWNER'
       AND member.is_active AND member.deleted_at IS NULL AND v.deleted_at IS NULL
     ORDER BY v.id
  `, [userId])
  return rows
}

function retentionDate(now, variable) {
  const configured = process.env[variable]?.trim()
  if (!configured) return null
  const days = Number(configured)
  if (!Number.isSafeInteger(days) || days < 1 || days > 36525) throw new Error(`Invalid ${variable}`)
  return new Date(now.getTime() + days * 86_400_000)
}

function audit(run, user, via, reason, result, blockers = []) {
  // A free-text reason can contain PII. Store only that a reason was provided.
  return run(`
    INSERT INTO account_deletion_audit (user_id, role, requested_via, reason, blockers_json, result)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [user.id, user.role, via, reason?.trim() ? 'provided' : null,
    JSON.stringify(blockers.map(({ type }) => ({ type }))), result])
}

async function revokeSessions(userId, phone) {
  const keys = new Set(['CUSTOMER', 'RIDER', 'VENDOR', 'DELIVERY', 'ADMIN', 'SUPER_ADMIN']
    .map(role => refreshKeyFor(userId, role)))
  keys.add(`rider:location:${userId}`)
  if (phone) {
    for (const key of [
      `sms:session:${phone}`, `otp:${phone}`, `otp:attempts:${phone}`, `otp:lockout:${phone}`,
      `sms:session:account-deletion:${userId}:${phone}`, `otp:account-deletion:${userId}:${phone}`,
      `otp:attempts:account-deletion:${userId}:${phone}`, `otp:lockout:account-deletion:${userId}:${phone}`,
    ]) keys.add(key)
  }
  await redis.del(...keys)

  const cart = new CartRepository()
  for (const mode of ['retail', 'wholesale']) {
    await cart.clearCart(userId, mode)
    await cart.clearTip(userId, mode)
    await cart.clearInstructions(userId, mode)
  }
}

export class AccountDeletionService {
  async checkDeletion(userId) {
    const user = await loadUser(query, userId)
    requireEligible(user)
    if (user.deleted_at) return { can_delete: true, blockers: [] }
    const vendors = await loadVendorOwnership(query, userId)
    const blockers = await readDeletionBlockers(query, userId, user.phone, vendors.map(vendor => vendor.id))
    return { can_delete: blockers.length === 0, blockers }
  }

  async deleteAccount(userId, { reason, via = 'app', expectedPhone } = {}) {
    const client = await getClient()
    const run = client.query.bind(client)
    let blockers = []
    let scheduledPurgeAt
    try {
      await run('BEGIN')
      await run('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId])
      const user = await loadUser(run, userId)
      requireEligible(user)
      if (expectedPhone && !user.deleted_at && user.phone !== expectedPhone) {
        throw new AccountDeletionError(400, 'INVALID_OTP', 'Request a new account deletion code.')
      }
      scheduledPurgeAt = user.scheduled_purge_at
      if (user.deleted_at) {
        await revokeSessions(userId)
      } else {
        const vendors = await loadVendorOwnership(run, userId, true)
        const auditUser = vendors.length && user.role === 'CUSTOMER' ? { ...user, role: 'VENDOR' } : user
        // Wallet credits can update an existing balance without taking a user FK lock.
        await run('SELECT id FROM wallets WHERE user_id = $1 FOR UPDATE', [userId])
        blockers = await readDeletionBlockers(run, userId, user.phone, vendors.map(vendor => vendor.id))
        if (blockers.length) {
          await audit(run, auditUser, via, reason, 'blocked', blockers)
        } else {
          const hash = deletionPhoneHash(user.phone)
          if (!hash) throw new Error('ACCOUNT_DELETION_PHONE_SALT is required in production')
          const now = new Date()
          const purge = {
            finance: retentionDate(now, 'ACCOUNT_DELETION_FINANCE_RETENTION_DAYS'),
            kyc: retentionDate(now, 'ACCOUNT_DELETION_KYC_RETENTION_DAYS'),
          }
          const closedVendors = vendors.filter(vendor => vendor.last_owner).map(vendor => vendor.id)
          const dates = closedVendors.length ? [purge.finance, purge.kyc] : [purge.finance]
          scheduledPurgeAt = dates.every(Boolean) ? new Date(Math.max(...dates)) : null
          await run(`
            UPDATE users SET phone = 'deleted:' || id, phone_hash = $2, deleted_at = $3,
              scheduled_purge_at = $4, is_active = false, session_version = session_version + 1,
              name = NULL, email = NULL, avatar_url = NULL, fcm_token = NULL, birthday = NULL,
              password_hash = NULL, force_password_change = false, referral_code = NULL, referred_by = NULL,
              notification_preferences = '{}', last_location = NULL, location_updated_at = NULL, last_active_at = NULL,
              loyalty_points = 0, wallet_balance = 0, block_reason = NULL, updated_at = NOW()
            WHERE id = $1
          `, [userId, hash, now, scheduledPurgeAt])
          await scrubAccountData(run, user, closedVendors, purge)
          await audit(run, auditUser, via, reason, 'deleted')
          await revokeSessions(userId, user.phone)
        }
      }
      await run('COMMIT')
    } catch (error) {
      await run('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    if (blockers.length) {
      throw new AccountDeletionError(409, 'DELETION_BLOCKED', 'Resolve the blockers before deleting your account.', blockers)
    }
    invalidateAuthContext(userId)
    return { deleted: true, scheduled_purge_at: scheduledPurgeAt?.toISOString() ?? null }
  }
}
