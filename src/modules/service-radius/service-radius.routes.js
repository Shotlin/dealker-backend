/**
 * Request radius — one admin place for the three km limits (Settings → Request radius):
 *   exchangeKm → sell_settings.exchange_radius_km   (exchange offer shows within this distance of a seller)
 *   sellKm     → sell_settings.request_radius_km    (vendors see / are pinged about sell requests within this distance)
 *   repairKm   → repair_settings.search_radius_km   (shops see / quote repair requests within this distance)
 * Every request path reads these columns live, so a saved value applies to the very next request (no cache, no restart).
 *
 *   GET /api/v1/admin/service-radius
 *   PUT /api/v1/admin/service-radius   { exchangeKm?, sellKm?, repairKm? }
 *
 * @module modules/service-radius/service-radius.routes
 */

import { query } from '../../config/database.js'
import { DEFAULT_RADIUS_KM } from '../sell-requests/exchange-radius.js'
import { DEFAULT_SELL_RADIUS_KM } from '../sell-requests/sell-radius.js'

const LIMITS = {
  exchangeKm: { min: 0.5, max: 100, decimals: 1, label: 'Exchange radius' },
  sellKm: { min: 1, max: 500, decimals: 1, label: 'Sell request radius' },
  repairKm: { min: 1, max: 500, decimals: 0, label: 'Repair request radius' },
}

const bad = (message) => Object.assign(new Error(message), { statusCode: 422, code: 'VALIDATION' })

/** Validates one value; returns the number to store. */
export function cleanKm(key, value) {
  const l = LIMITS[key]
  const n = Number(value)
  if (value === null || value === '' || !Number.isFinite(n)) throw bad(`${l.label} must be a number`)
  if (n < l.min || n > l.max) throw bad(`${l.label} must be from ${l.min} to ${l.max} km`)
  const f = 10 ** l.decimals
  if (Math.round(n * f) / f !== n) throw bad(l.decimals ? `${l.label} can have at most one decimal place` : `${l.label} must be a whole number of km`)
  return n
}

export async function readRadius() {
  const [{ rows: s }, { rows: r }] = await Promise.all([
    query('SELECT exchange_radius_km, request_radius_km, updated_at FROM sell_settings WHERE id = TRUE'),
    query('SELECT search_radius_km, updated_at FROM repair_settings WHERE id = TRUE'),
  ])
  const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  return {
    exchangeKm: n(s[0]?.exchange_radius_km, DEFAULT_RADIUS_KM),
    sellKm: n(s[0]?.request_radius_km, DEFAULT_SELL_RADIUS_KM),
    repairKm: n(r[0]?.search_radius_km, 15),
    limits: LIMITS,
  }
}

export async function saveRadius(input = {}, actorId = null) {
  const keys = Object.keys(LIMITS).filter((k) => input[k] !== undefined)
  if (!keys.length) throw bad('Nothing to save')
  const v = Object.fromEntries(keys.map((k) => [k, cleanKm(k, input[k])]))
  if (v.exchangeKm !== undefined || v.sellKm !== undefined) {
    await query(
      `UPDATE sell_settings SET exchange_radius_km = COALESCE($1, exchange_radius_km), request_radius_km = COALESCE($2, request_radius_km),
              updated_by = COALESCE($3, updated_by), updated_at = NOW() WHERE id = TRUE`,
      [v.exchangeKm ?? null, v.sellKm ?? null, actorId])
  }
  if (v.repairKm !== undefined) {
    await query('UPDATE repair_settings SET search_radius_km = $1, updated_at = NOW() WHERE id = TRUE', [v.repairKm])
  }
  return readRadius()
}

export default async function serviceRadiusRoutes(fastify) {
  const adminAuth = [fastify.authenticate, fastify.requireAdmin]
  const send = (reply, e) => {
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ success: false, code: e.code, message: e.message })
    throw e
  }
  fastify.get('/', { preHandler: adminAuth }, async () => ({ success: true, data: await readRadius() }))
  fastify.put('/', {
    preHandler: adminAuth,
    schema: { body: { type: 'object', additionalProperties: false, properties: {
      exchangeKm: { type: ['number', 'string'] }, sellKm: { type: ['number', 'string'] }, repairKm: { type: ['number', 'string'] },
    } } },
  }, async (request, reply) => {
    try { return { success: true, data: await saveRadius(request.body || {}, request.user?.id ?? null) } } catch (e) { return send(reply, e) }
  })
}
