/**
 * Field diagnostics from the customer app (startup steps, API calls, errors, screens), so a
 * phone that is stuck can be watched from the dashboard. No request bodies or headers are
 * accepted; the app strips query strings before sending.
 *
 * @module modules/app-diagnostics/app-diagnostics.service
 */

import { query } from '../../config/database.js'

const MAX_EVENTS = 50
const MAX_DATA_BYTES = 4096
const KEEP_DAYS = 14
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/
const LEVELS = new Set(['debug', 'info', 'warn', 'error'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode, code: 'VALIDATION' })
const clip = (v, n) => (v == null ? null : String(v).slice(0, n))

function cleanData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
  const text = JSON.stringify(data)
  return Buffer.byteLength(text) > MAX_DATA_BYTES ? { truncated: true, preview: text.slice(0, 1000) } : data
}

let lastPrune = 0

export const isUuid = (v) => UUID_RE.test(String(v ?? ''))

export class AppDiagnosticsService {
  async record(body, { userId = null, ip = null } = {}) {
    const deviceId = String(body?.deviceId ?? '')
    const sessionId = String(body?.sessionId ?? '')
    if (!ID_RE.test(deviceId) || !ID_RE.test(sessionId)) throw httpError(400, 'deviceId and sessionId are required')
    const events = Array.isArray(body?.events) ? body.events.slice(0, MAX_EVENTS) : []

    const rows = []
    for (const e of events) {
      const event = clip(e?.event, 64)
      if (!event) continue
      const at = e?.at ? new Date(e.at) : null
      rows.push([
        deviceId, sessionId, userId, clip(body.appVersion, 32), clip(body.platform, 16), event,
        LEVELS.has(e?.level) ? e.level : 'info', JSON.stringify(cleanData(e?.data)),
        at && !Number.isNaN(at.getTime()) ? at.toISOString() : null, clip(ip, 64),
      ])
    }
    if (!rows.length) return { stored: 0 }

    const values = rows
      .map((_, i) => `(${Array.from({ length: 10 }, (__, k) => `$${i * 10 + k + 1}`).join(',')})`)
      .join(',')
    await query(
      `INSERT INTO app_diagnostic_events
         (device_id, session_id, user_id, app_version, platform, event, level, data, client_at, ip)
       VALUES ${values}`,
      rows.flat(),
    )
    if (Date.now() - lastPrune > 60 * 60_000) {
      lastPrune = Date.now()
      query(`DELETE FROM app_diagnostic_events WHERE created_at < NOW() - make_interval(days => $1)`, [KEEP_DAYS]).catch(() => {})
    }
    return { stored: rows.length }
  }

  /** One row per device seen in the window, newest first. */
  async devices({ hours = 24, search = '' } = {}) {
    const h = Math.min(Math.max(Number(hours) || 24, 1), 24 * KEEP_DAYS)
    const s = String(search || '').trim()
    const { rows } = await query(
      `WITH recent AS (
         SELECT * FROM app_diagnostic_events WHERE created_at > NOW() - make_interval(hours => $1)
       ), last AS (
         SELECT DISTINCT ON (device_id) device_id, session_id, user_id, app_version, platform, ip,
                created_at AS last_seen, event AS last_event, data->>'model' AS model
           FROM recent ORDER BY device_id, created_at DESC, id DESC
       ), screen AS (
         SELECT DISTINCT ON (device_id) device_id, data->>'route' AS route
           FROM recent WHERE event = 'route' ORDER BY device_id, created_at DESC, id DESC
       ), counts AS (
         SELECT device_id, COUNT(*)::int AS events,
                COUNT(*) FILTER (WHERE level = 'error')::int AS errors,
                COUNT(*) FILTER (WHERE event = 'refetch_loop')::int AS loops
           FROM recent GROUP BY device_id
       )
       SELECT l.*, sc.route AS screen, u.name AS user_name, u.phone AS user_phone, c.events, c.errors, c.loops
         FROM last l
         JOIN counts c ON c.device_id = l.device_id
         LEFT JOIN screen sc ON sc.device_id = l.device_id
         LEFT JOIN users u ON u.id = l.user_id
        WHERE $2 = '' OR l.device_id ILIKE $3 OR u.phone ILIKE $3 OR u.name ILIKE $3 OR l.ip ILIKE $3
        ORDER BY l.last_seen DESC
        LIMIT 200`,
      [h, s, `%${s}%`],
    )
    return rows
  }

  /** Newest events of one device; `afterId` returns only newer ones, for live polling. */
  async events(deviceId, { afterId = null, limit = 300 } = {}) {
    if (!ID_RE.test(String(deviceId))) throw httpError(400, 'Unknown device')
    const n = Math.min(Math.max(Number(limit) || 300, 1), 1000)
    const params = [deviceId, n]
    let after = ''
    if (afterId && /^\d+$/.test(String(afterId))) {
      params.push(afterId)
      after = 'AND id > $3'
    }
    const { rows } = await query(
      `SELECT id, session_id, app_version, event, level, data, client_at, created_at
         FROM app_diagnostic_events WHERE device_id = $1 ${after}
        ORDER BY id DESC LIMIT $2`,
      params,
    )
    return rows
  }
}
