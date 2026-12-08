import fp from 'fastify-plugin'
import { query } from '../config/database.js'
import { redis } from '../config/redis.js'
import { logger } from '../config/logger.js'
import { getSocketIo } from './socketio.plugin.js'

/**
 * Pushes every new row of admin_alerts to the open admin dashboards (rooms hq:global + admin:dashboard, event `admin:alert`)
 * within a few seconds, so the bell, sidebar dots and sound update with no refresh. Alerts are written by
 * database triggers (any process), so this polls by id. A short Redis lock makes only one API instance
 * publish per tick; the last published id lives in Redis so a restart never replays old alerts.
 */
const TICK_MS = 3000
const CURSOR = 'admin-alerts:last-id'
const LOCK = 'admin-alerts:lock'

async function tick() {
  const io = getSocketIo()
  if (!io) return
  if (!(await redis.set(LOCK, '1', 'PX', TICK_MS - 500, 'NX'))) return
  let last = await redis.get(CURSOR)
  if (last == null) {
    const { rows } = await query('SELECT COALESCE(MAX(id), 0)::text AS id FROM admin_alerts')
    last = rows[0].id
    await redis.set(CURSOR, last)
    return
  }
  const { rows } = await query(
    `SELECT a.id, a.type, a.severity, a.title, a.body, a.link, a.created_at, s.label AS type_label, s.grp
       FROM admin_alerts a LEFT JOIN alert_settings s ON s.type = a.type
      WHERE a.id > $1::bigint ORDER BY a.id LIMIT 50`, [last])
  for (const r of rows) io.to('hq:global').to('admin:dashboard').emit('admin:alert', r)
  if (rows.length) await redis.set(CURSOR, String(rows[rows.length - 1].id))
}

async function plugin(fastify) {
  const h = setInterval(() => tick().catch((e) => logger.debug({ err: e.message }, 'admin alert push failed')), TICK_MS)
  h.unref?.()
  fastify.addHook('onClose', async () => clearInterval(h))
}
export default fp(plugin, { name: 'admin-alerts-live' })
