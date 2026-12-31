import { describe, expect, it } from 'vitest'

const realDb = process.env.PRIVACY_TEST_DB === '1' ? describe : describe.skip

realDb('old data cleanup', () => {
  it('only counts by default, and removes only old rows when switched on', async () => {
    const { query } = await import('../../src/config/database.js')
    const { runDataRetention, RETENTION_RULES } = await import('../../src/workers/data-retention.worker.js')
    const { rows: [u] } = await query(`INSERT INTO users (phone, role) VALUES ('9333300001', 'CUSTOMER') ON CONFLICT (phone) DO UPDATE SET phone = EXCLUDED.phone RETURNING id`)
    await query(`INSERT INTO notifications (user_id, title, body, type, is_read, created_at) VALUES ($1, 'old', 'x', 'SYSTEM', TRUE, NOW() - INTERVAL '400 days'), ($1, 'new', 'x', 'SYSTEM', TRUE, NOW())`, [u.id])
    const titles = async () => (await query(`SELECT title FROM notifications WHERE user_id = $1 ORDER BY title`, [u.id])).rows.map((r) => r.title)

    const counted = await runDataRetention({ apply: false })
    expect(Object.values(counted)).not.toContain(null)
    expect(Object.keys(counted)).toHaveLength(RETENTION_RULES.length)
    expect(await titles()).toEqual(['new', 'old'])

    const removed = await runDataRetention({ apply: true })
    expect(Object.values(removed)).not.toContain(null)
    expect(await titles()).toEqual(['new'])
  })
})
