import { createHmac, randomBytes } from 'node:crypto'
import { env } from '../../config/env.js'

const developmentSalt = randomBytes(32)

export function normalizePhoneForOtp(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '')
  return digits.startsWith('91') && digits.length === 12 ? digits.slice(2) : digits
}

export function deletionPhoneHash(phone) {
  const salt = process.env.ACCOUNT_DELETION_PHONE_SALT?.trim()
    || (env.NODE_ENV === 'production' ? null : developmentSalt)
  return salt ? createHmac('sha256', salt).update(normalizePhoneForOtp(phone)).digest('hex') : null
}
