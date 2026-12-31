import { query } from '../../config/database.js'
import { env } from '../../config/env.js'

export const REQUEST_TYPES = ['ACCESS', 'CORRECTION', 'ERASURE', 'WITHDRAWAL', 'GRIEVANCE']
export const REQUEST_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'REJECTED']
const MAX_OPEN_REQUESTS = 5

const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code })

/** Newest answer per purpose. A purpose with no row was never asked. */
async function latestConsents(userId) {
  const { rows } = await query(
    `SELECT DISTINCT ON (purpose) purpose, granted, policy_version, language, created_at
       FROM consent_records WHERE user_id = $1 ORDER BY purpose, id DESC`, [userId])
  return Object.fromEntries(rows.map((r) => [r.purpose, r]))
}

async function record(userId, app, purpose, granted, language) {
  await query(
    `INSERT INTO consent_records (user_id, app, purpose, granted, policy_version, language)
     VALUES ($1, $2, $3, $4, $5, $6)`, [userId, app, purpose, granted, env.PRIVACY_POLICY_VERSION, language])
}

export async function getStatus(userId) {
  const consents = await latestConsents(userId)
  const { rows: [nominee] } = await query('SELECT name, phone, relation FROM privacy_nominees WHERE user_id = $1', [userId])
  const terms = consents.TERMS_PRIVACY
  return {
    policy_version: env.PRIVACY_POLICY_VERSION,
    needs_consent: !(terms?.granted && terms.policy_version === env.PRIVACY_POLICY_VERSION && consents.AGE_18?.granted),
    marketing: consents.MARKETING ? consents.MARKETING.granted : null,
    nominee: nominee ?? null,
  }
}

/** The sign-up notice: terms and age are required, offers are a separate free choice. */
export async function giveConsent(userId, { app, language = 'en', accepted, age_18: age18, marketing = false }) {
  if (accepted !== true) throw fail(400, 'CONSENT_REQUIRED', 'Please accept the Terms and Privacy Policy to continue.')
  if (age18 !== true) throw fail(400, 'AGE_REQUIRED', 'Please confirm that you are 18 years or older.')
  await record(userId, app, 'TERMS_PRIVACY', true, language)
  await record(userId, app, 'AGE_18', true, language)
  await record(userId, app, 'MARKETING', marketing === true, language)
  return getStatus(userId)
}

export async function setMarketing(userId, { app, granted, language = 'en' }) {
  await record(userId, app, 'MARKETING', granted === true, language)
  return getStatus(userId)
}

/** Of these users, those who said no to offers. People never asked are not in the list. */
export async function marketingOptOuts(userIds) {
  if (!userIds.length) return new Set()
  const { rows } = await query(
    `SELECT user_id FROM (
       SELECT DISTINCT ON (user_id) user_id, granted FROM consent_records
        WHERE purpose = 'MARKETING' AND user_id = ANY($1::uuid[]) ORDER BY user_id, id DESC) latest
     WHERE NOT granted`, [userIds])
  return new Set(rows.map((r) => r.user_id))
}

export async function setNominee(userId, { name, phone, relation = '' }) {
  await query(
    `INSERT INTO privacy_nominees (user_id, name, phone, relation) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET name = $2, phone = $3, relation = $4, updated_at = now()`,
    [userId, name.trim(), phone, relation.trim()])
  return getStatus(userId)
}

export const removeNominee = (userId) => query('DELETE FROM privacy_nominees WHERE user_id = $1', [userId])

/** A readable summary of the personal data held about this person, and who receives it. */
export async function dataSummary(userId) {
  const one = async (sql) => (await query(sql, [userId])).rows
  const [profile] = await one('SELECT name, phone, email, created_at FROM users WHERE id = $1')
  const addresses = await one('SELECT * FROM addresses WHERE user_id = $1 AND deleted_at IS NULL')
  const counts = {}
  for (const [key, sql] of Object.entries({
    orders: 'SELECT count(*)::int n FROM orders WHERE customer_id = $1',
    sell_requests: 'SELECT count(*)::int n FROM sell_requests WHERE user_id = $1',
    repair_requests: 'SELECT count(*)::int n FROM repair_requests WHERE user_id = $1',
    support_tickets: 'SELECT count(*)::int n FROM support_tickets WHERE user_id = $1',
    reviews: 'SELECT count(*)::int n FROM reviews WHERE user_id = $1',
  })) counts[key] = (await one(sql))[0].n
  return {
    generated_at: new Date().toISOString(),
    profile,
    addresses,
    records: counts,
    consents: Object.values(await latestConsents(userId)),
    nominee: (await getStatus(userId)).nominee,
    shared_with: [
      'Payment provider (Razorpay) for payments and refunds',
      'SMS provider (2Factor) for login codes',
      'Delivery partners for pickup and delivery',
      'The vendor who handles your order, sale or repair',
      'Google Firebase for notifications, Ola Maps for addresses, and our cloud hosting and media storage',
    ],
  }
}

export async function createRequest(userId, { type, details = '' }) {
  const { rows: [{ n }] } = await query(
    `SELECT count(*)::int n FROM privacy_requests WHERE user_id = $1 AND status IN ('OPEN', 'IN_PROGRESS')`, [userId])
  if (n >= MAX_OPEN_REQUESTS) throw fail(409, 'TOO_MANY_OPEN_REQUESTS', 'You already have open requests. We will answer them first.')
  const { rows: [row] } = await query(
    `INSERT INTO privacy_requests (user_id, type, details) VALUES ($1, $2, $3)
     RETURNING id, type, details, status, response, due_at, created_at`, [userId, type, details.trim()])
  return row
}

export async function listRequests(userId) {
  const { rows } = await query(
    `SELECT id, type, details, status, response, due_at, created_at FROM privacy_requests
      WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`, [userId])
  return rows
}

export async function adminListRequests({ status }) {
  const { rows } = await query(
    `SELECT r.id, r.type, r.details, r.status, r.response, r.due_at, r.created_at, u.name, u.phone
       FROM privacy_requests r JOIN users u ON u.id = r.user_id
      WHERE ($1::text IS NULL OR r.status = $1) ORDER BY r.due_at LIMIT 200`, [status ?? null])
  return rows
}

export async function adminUpdateRequest(id, adminId, { status, response }) {
  const { rows: [row] } = await query(
    `UPDATE privacy_requests SET status = $2, response = COALESCE($3, response), handled_by = $4, updated_at = now()
      WHERE id = $1 RETURNING id, type, status, response`, [id, status, response ?? null, adminId])
  if (!row) throw fail(404, 'NOT_FOUND', 'Request not found')
  return row
}
