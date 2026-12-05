/**
 * Length of an MP4 / MOV file, read from its `moov/mvhd` box by seeking, so a large video is never
 * loaded into memory. The apps refuse videos over 2 minutes; this is the server's check of the same rule.
 */
import fs from 'node:fs'

export const MAX_VIDEO_SECONDS = 120

/** 2:00 (plus the few extra frames cameras record) is allowed, 2:01 is not — the same rule as the apps. */
export const videoTooLong = (seconds) => seconds !== null && Math.floor(seconds) > MAX_VIDEO_SECONDS

export const videoTooLongMessage = (seconds) => {
  const s = Math.floor(seconds)
  return `Videos can be at most 2 minutes. This one is ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}.`
}

async function read(handle, position, length) {
  const buf = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buf, 0, length, position)
  return bytesRead === length ? buf : null
}

/** Finds one box of [type] between [start] and [end]; returns the bounds of its content. */
async function findBox(handle, type, start, end) {
  let at = start
  for (let n = 0; n < 10000 && at + 8 <= end; n++) {
    const head = await read(handle, at, 8)
    if (!head) return null
    let size = head.readUInt32BE(0)
    let headerSize = 8
    if (size === 1) {
      const large = await read(handle, at + 8, 8)
      if (!large) return null
      size = Number(large.readBigUInt64BE(0))
      headerSize = 16
    } else if (size === 0) size = end - at
    if (size < headerSize) return null
    if (head.toString('latin1', 4, 8) === type) return { start: at + headerSize, end: Math.min(end, at + size) }
    at += size
  }
  return null
}

/** Seconds, or null when the file does not say (WebM, fragmented or unreadable files). */
export async function videoDurationSeconds(filePath) {
  const handle = await fs.promises.open(filePath, 'r')
  try {
    const { size } = await handle.stat()
    const moov = await findBox(handle, 'moov', 0, size)
    const mvhd = moov && await findBox(handle, 'mvhd', moov.start, moov.end)
    if (!mvhd) return null
    const version = (await read(handle, mvhd.start, 1))?.[0]
    // version/flags, creation, modification, timescale, duration (times are 64-bit in version 1)
    const body = await read(handle, mvhd.start, version === 1 ? 32 : 20)
    if (!body) return null
    const scale = body.readUInt32BE(version === 1 ? 20 : 12)
    const duration = version === 1 ? Number(body.readBigUInt64BE(24)) : body.readUInt32BE(16)
    return scale > 0 && duration > 0 && duration !== 0xffffffff ? duration / scale : null
  } finally {
    await handle.close()
  }
}
