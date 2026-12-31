import { redis } from '../config/redis.js'
import { env } from '../config/env.js'

/**
 * Per-phone OTP limits, kept in Redis. The keys start with `otpguard:` on purpose: account
 * deletion clears the `otp:*` keys of a phone, and that must not give back a fresh daily quota.
 * Redis errors are not caught: when the counters cannot be read, no OTP is sent or checked.
 */
const PREFIX = 'otpguard:'
const DAY_SECONDS = 26 * 60 * 60

const refuse = (message, code) => Object.assign(new Error(message), { statusCode: 400, code })

/** Calendar day in India, so "3 a day" resets at midnight IST. */
export const istDay = (now = Date.now()) => new Date(now + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10)

/** Counts one SMS for this phone, or throws. Call the returned function if the SMS was not sent. */
export async function reserveOtpSend(phone) {
  const cooldownKey = `${PREFIX}cooldown:${phone}`
  const countKey = `${PREFIX}sends:${istDay()}:${phone}`

  if (env.OTP_RESEND_COOLDOWN_SECONDS > 0) {
    const free = await redis.set(cooldownKey, '1', 'EX', env.OTP_RESEND_COOLDOWN_SECONDS, 'NX')
    if (!free) {
      const wait = Math.max(1, await redis.ttl(cooldownKey))
      throw refuse(`Please wait ${wait} seconds before asking for another OTP.`, 'OTP_COOLDOWN')
    }
  }

  const sent = await redis.incr(countKey)
  if (sent === 1) await redis.expire(countKey, DAY_SECONDS)
  if (sent > env.OTP_DAILY_SEND_LIMIT) {
    await redis.decr(countKey)
    throw refuse('You have used all OTPs for today on this number. Please try again tomorrow.', 'OTP_DAILY_LIMIT')
  }

  return async () => {
    await redis.decr(countKey)
    await redis.del(cooldownKey)
  }
}

/**
 * Counts a guess BEFORE the code is checked, so parallel requests cannot slip past the limit.
 * @returns {Promise<boolean>} false when this phone has no guesses left
 */
export async function takeOtpGuess(key) {
  const triesKey = `${PREFIX}tries:${key}`
  const tries = await redis.incr(triesKey)
  if (tries === 1) await redis.expire(triesKey, env.OTP_GUESS_WINDOW_SECONDS)
  return tries <= env.OTP_MAX_ATTEMPTS
}

export const clearOtpGuesses = (key) => redis.del(`${PREFIX}tries:${key}`)
