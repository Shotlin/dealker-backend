import { beforeEach, describe, expect, it, vi } from 'vitest'
import Redis from 'ioredis'

const redis = new Redis(Number(process.env.REDIS_PORT || 6379))
vi.mock('../../../src/config/redis.js', () => ({ redis }))
vi.mock('../../../src/config/env.js', () => ({
  env: { OTP_DAILY_SEND_LIMIT: 3, OTP_RESEND_COOLDOWN_SECONDS: 0, OTP_GUESS_WINDOW_SECONDS: 900, OTP_MAX_ATTEMPTS: 5 },
}))
const { reserveOtpSend, takeOtpGuess, clearOtpGuesses, istDay } = await import('../../../src/utils/otp-guard.js')

describe('otp guard', () => {
  let phone
  beforeEach(() => { phone = `9${String(Math.random()).slice(2, 11)}` })

  it('allows 3 sends a day, also when asked in parallel', async () => {
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => reserveOtpSend(phone)))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
    await expect(reserveOtpSend(phone)).rejects.toMatchObject({ code: 'OTP_DAILY_LIMIT' })
  })

  it('gives the send back when the SMS failed', async () => {
    for (let i = 0; i < 5; i += 1) (await reserveOtpSend(phone))()
    await new Promise((r) => setTimeout(r, 50))
    await expect(reserveOtpSend(phone)).resolves.toBeTypeOf('function')
  })

  it('stops after 5 guesses until cleared', async () => {
    for (let i = 0; i < 5; i += 1) expect(await takeOtpGuess(phone)).toBe(true)
    expect(await takeOtpGuess(phone)).toBe(false)
    await clearOtpGuesses(phone)
    expect(await takeOtpGuess(phone)).toBe(true)
  })

  it('counts days in India time', () => {
    expect(istDay(Date.UTC(2026, 0, 1, 18, 31))).toBe('2026-01-02')
  })
})
