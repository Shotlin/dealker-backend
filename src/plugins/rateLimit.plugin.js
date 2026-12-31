import fp from 'fastify-plugin'
import rateLimit from '@fastify/rate-limit'
import { env } from '../config/env.js'
import { redis } from '../config/redis.js'

/**
 * Default rate-limit key: the client IP. `request.ip` comes from Fastify's `trustProxy`
 * (the hop nginx added). Never read CF-Connecting-IP / X-Forwarded-For here: any caller can write them.
 */
export function clientIpKey(request) {
  return request.ip
}

/** Never throttled: payment provider callbacks and health checks. */
export const isExempt = (request) => /^\/(health|api\/v1\/payments\/webhook|api\/webhook\/shipping\/)/.test(request.url)

/**
 * Redis-backed rate limiting: a general ceiling on every route; `config.rateLimit` sets a tighter one.
 */
async function rateLimitPlugin(fastify) {
  if (!env.RATE_LIMIT_ENABLED) {
    fastify.log.warn('Rate limiting is disabled by configuration')
    return
  }

  await fastify.register(rateLimit, {
    global: true,
    allowList: isExempt,
    redis,
    hook: 'onRequest',
    nameSpace: 'bakaloo:ratelimit:',
    max: env.RATE_LIMIT_GLOBAL_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW,
    skipOnError: true,
    keyGenerator: clientIpKey,
  })
}

export default fp(rateLimitPlugin, { name: 'rate-limit' })
