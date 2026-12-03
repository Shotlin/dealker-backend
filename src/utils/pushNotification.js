import { readFileSync } from 'node:fs'
import { env } from '../config/env.js'
import { logger } from '../config/logger.js'

let firebaseApp = null
let _admin = null

/**
 * Service-account credentials, first match wins:
 *   1. FIREBASE_SERVICE_ACCOUNT_PATH — path to the downloaded key JSON (preferred; keeps the key out of .env)
 *   2. FIREBASE_SERVICE_ACCOUNT_JSON — the key JSON itself, raw or base64
 *   3. FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY
 */
function loadServiceAccount() {
  try {
    if (env.FIREBASE_SERVICE_ACCOUNT_PATH) {
      return JSON.parse(readFileSync(env.FIREBASE_SERVICE_ACCOUNT_PATH, 'utf8'))
    }
    const raw = env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()
    if (raw) {
      return JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'))
    }
  } catch (err) {
    logger.error({ err: err.message }, 'Firebase service-account file/JSON is unreadable')
    return null
  }
  if (env.FIREBASE_PROJECT_ID && env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY) {
    return {
      projectId: env.FIREBASE_PROJECT_ID,
      clientEmail: env.FIREBASE_CLIENT_EMAIL,
      privateKey: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    }
  }
  return null
}

/**
 * Initialize Firebase Admin SDK (lazy singleton — safe to call multiple times)
 */
async function getFirebaseApp() {
  if (firebaseApp) return firebaseApp

  if (!env.FCM_ENABLED) return null
  const credential = loadServiceAccount()
  if (!credential) {
    logger.warn('FCM_ENABLED is true but no Firebase credentials are configured')
    return null
  }

  try {
    const admin = (await import('firebase-admin')).default
    _admin = admin

    // Guard: if default app already exists (e.g. from another import path), reuse it
    if (admin.apps.length > 0) {
      firebaseApp = admin.apps[0]
      logger.info('Firebase Admin SDK reused existing app')
      return firebaseApp
    }

    firebaseApp = admin.initializeApp({
      credential: admin.credential.cert(credential),
    })

    logger.info('Firebase Admin SDK initialized')
    return firebaseApp
  } catch (err) {
    logger.error({ err }, 'Firebase Admin SDK init failed')
    return null
  }
}

/**
 * Send push notification to a single device token.
 * Returns { success, messageId } or { success: false, reason, tokenInvalid }
 */
export const DEFAULT_CHANNEL_ID = 'dealker_notifications'

/**
 * Android takes the alert sound from the notification CHANNEL (created by the app, Android 8+); the
 * `sound` below only matters on older phones. It is the raw-resource name, no extension. iOS needs the
 * bundled file name WITH extension, so `sound: 'default'` stays 'default' there and any custom name
 * gets ".caf" appended (the apps bundle the same name as .caf).
 */
function iosSound(sound) {
  if (!sound || sound === 'default') return 'default'
  return /\.[a-z0-9]+$/i.test(sound) ? sound : `${sound}.caf`
}

function toStringData({ data = {}, deepLink, imageUrl, channelId, sound }) {
  return Object.fromEntries(
    Object.entries({
      ...data,
      ...(deepLink ? { deepLink } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      // The app's foreground handler draws its own notification, so it needs to know which loud channel to use.
      ...(channelId ? { channelId } : {}),
      ...(sound ? { sound } : {}),
    })
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)])
  )
}

export function buildMessage(token, { title, body, imageUrl, deepLink, data, channelId = DEFAULT_CHANNEL_ID, sound = 'default' }) {
  const image = imageUrl && isValidHttpsUrl(imageUrl) ? imageUrl : undefined
  return {
    token,
    notification: { title, body, ...(image ? { imageUrl: image } : {}) },
    data: toStringData({ data, deepLink, imageUrl, channelId, sound }),
    android: {
      priority: 'high',
      ttl: 24 * 60 * 60 * 1000,
      notification: {
        sound,
        channelId,
        imageUrl: image,
        defaultVibrateTimings: true,
        visibility: 'public',
        clickAction: 'FLUTTER_NOTIFICATION_CLICK',
      },
    },
    apns: {
      headers: { 'apns-priority': '10' },
      payload: { aps: { sound: iosSound(sound), badge: 1 } },
      fcmOptions: image ? { imageUrl: image } : undefined,
    },
  }
}

/**
 * Send push notification to a single device token.
 * Returns { success, messageId } or { success: false, reason, tokenInvalid }
 */
export async function sendPush(fcmToken, options) {
  const { title } = options
  const app = await getFirebaseApp()
  if (!app) {
    logger.debug({ title }, 'FCM not configured — skipping push notification')
    return { success: false, reason: 'FCM not configured' }
  }

  try {
    const admin = _admin || (await import('firebase-admin')).default
    const result = await admin.messaging().send(buildMessage(fcmToken, options))
    logger.info({ messageId: result, title, channelId: options.channelId }, 'Push notification sent')
    return { success: true, messageId: result }
  } catch (err) {
    const tokenInvalid = isTokenInvalidError(err)
    logger.error({ err: err.message, title, tokenInvalid }, 'Push notification failed')
    return { success: false, reason: err.message, tokenInvalid }
  }
}

/**
 * Send push to multiple tokens with partial failure handling.
 * Deactivates invalid tokens in bulk.
 */
export async function sendPushBatch(fcmTokens, options) {
  const { title } = options
  if (!fcmTokens?.length) return { success: false, reason: 'No tokens', sent: 0, failed: 0 }

  const app = await getFirebaseApp()
  if (!app) {
    logger.debug({ title }, 'FCM not configured — skipping batch push')
    return { success: false, reason: 'FCM not configured', sent: 0, failed: 0 }
  }

  try {
    const admin = _admin || (await import('firebase-admin')).default
    const messages = fcmTokens.map((token) => buildMessage(token, options))
    const result = await admin.messaging().sendEach(messages)
    logger.info({ title, sent: result.successCount, failed: result.failureCount }, 'Batch push complete')

    // Collect invalid token indices
    const invalidTokens = []
    result.responses.forEach((r, i) => {
      if (!r.success && isTokenInvalidError(r.error)) {
        invalidTokens.push(fcmTokens[i])
      }
    })

    return {
      success: true,
      sent: result.successCount,
      failed: result.failureCount,
      invalidTokens,
    }
  } catch (err) {
    logger.error({ err: err.message, title }, 'Batch push failed')
    return { success: false, reason: err.message, sent: 0, failed: 0, invalidTokens: [] }
  }
}

// Export a getter for messaging instance (used by firebase.js re-export)
export const firebaseMessaging = null // lazy — use sendPush/sendPushBatch

function isValidHttpsUrl(url) {
  if (!url || typeof url !== 'string') return false
  try {
    const u = new URL(url)
    return u.protocol === 'https:'
  } catch {
    return false
  }
}

function isTokenInvalidError(err) {
  if (!err) return false
  const code = err.code || err.errorInfo?.code || ''
  // Only deactivate on definitive "token no longer valid" errors
  // Do NOT deactivate on quota/rate-limit/server errors
  return (
    code === 'messaging/registration-token-not-registered' ||
    code === 'messaging/invalid-registration-token' ||
    code.includes('registration-token-not-registered')
  )
}
