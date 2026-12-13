/**
 * Create (or reset the password of) a super admin. Run it yourself; the password is typed
 * at the prompt and is never stored or printed.
 *
 *   docker exec -it dealker-api-1 node scripts/create-admin.mjs you@example.com
 */
import pg from 'pg'
import bcrypt from 'bcrypt'
import { randomInt } from 'node:crypto'
import readline from 'node:readline'
import { Writable } from 'node:stream'

const email = String(process.argv[2] || '').trim().toLowerCase()
if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Usage: node scripts/create-admin.mjs <email>')

function askHidden(label) {
  let hide = false
  const out = new Writable({ write(chunk, enc, done) { if (!hide) process.stdout.write(chunk, enc); done() } })
  const rl = readline.createInterface({ input: process.stdin, output: out, terminal: true })
  return new Promise((resolve) => {
    rl.question(label, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer) })
    hide = true
  })
}

const password = await askHidden('New password (8+ characters): ')
if (password.length < 8) throw new Error('Password must be at least 8 characters')
if (password !== await askHidden('Type it again: ')) throw new Error('The two passwords do not match')

const client = new pg.Client({
  host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
})
await client.connect()
try {
  // Same access as an existing super admin
  const { rows: [like] } = await client.query(
    `SELECT role_id, platform_role FROM users WHERE role = 'ADMIN' AND is_active AND platform_role = 'SUPER_ADMIN' ORDER BY created_at LIMIT 1`)
  if (!like) throw new Error('No existing super admin to copy access from')
  const hash = await bcrypt.hash(password, 12)
  const updated = await client.query(
    `UPDATE users SET role = 'ADMIN', role_id = $2, platform_role = $3, password_hash = $4, is_active = TRUE, is_blocked = FALSE,
            session_version = session_version + 1, updated_at = NOW() WHERE lower(email) = $1`,
    [email, like.role_id, like.platform_role, hash])
  if (!updated.rowCount) {
    await client.query(
      `INSERT INTO users (phone, email, name, role, role_id, platform_role, password_hash, is_active, is_blocked)
       VALUES ($1, $2, 'Super Admin', 'ADMIN', $3, $4, $5, TRUE, FALSE)`,
      [`00${randomInt(10_000_000, 99_999_999)}`, email, like.role_id, like.platform_role, hash])
  }
  console.log(`${updated.rowCount ? 'Password reset' : 'Super admin created'}: ${email}`)
} finally {
  await client.end()
}
