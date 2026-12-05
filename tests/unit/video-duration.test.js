import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { videoDurationSeconds, videoTooLong, videoTooLongMessage } from '../../src/utils/video-duration.js'

const box = (type, body) => {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + body.length, 0)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, body])
}
const mvhd = (seconds, version = 0) => {
  const b = Buffer.alloc(version === 1 ? 32 : 20)
  b[0] = version
  b.writeUInt32BE(1000, version === 1 ? 20 : 12)
  if (version === 1) b.writeBigUInt64BE(BigInt(seconds * 1000), 24)
  else b.writeUInt32BE(seconds * 1000, 16)
  return box('mvhd', b)
}

let dir
const file = (name, ...parts) => {
  const p = path.join(dir, name)
  fs.writeFileSync(p, Buffer.concat(parts))
  return p
}
const ftyp = box('ftyp', Buffer.from('isom0000'))

describe('video duration', () => {
  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vdur-')) })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('reads moov at the end of the file, 32 and 64-bit', async () => {
    expect(await videoDurationSeconds(file('a.mp4', ftyp, box('mdat', Buffer.alloc(4096)), box('moov', mvhd(121))))).toBe(121)
    expect(await videoDurationSeconds(file('b.mov', ftyp, box('moov', mvhd(90, 1))))).toBe(90)
  })

  it('answers null when the file does not say', async () => {
    expect(await videoDurationSeconds(file('c.mp4', ftyp, Buffer.from('garbage')))).toBeNull()
  })

  it('allows 2:00 and refuses 2:01', () => {
    expect(videoTooLong(120.9)).toBe(false)
    expect(videoTooLong(121)).toBe(true)
    expect(videoTooLong(null)).toBe(false)
    expect(videoTooLongMessage(121)).toBe('Videos can be at most 2 minutes. This one is 2:01.')
  })
})
