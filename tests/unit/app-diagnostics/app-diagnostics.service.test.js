import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/config/database.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }))

const { query } = await import('../../../src/config/database.js')
const { AppDiagnosticsService } = await import('../../../src/modules/app-diagnostics/app-diagnostics.service.js')

const svc = new AppDiagnosticsService()
const base = { deviceId: 'dev123456', sessionId: 'ses123456', appVersion: '1.0.64+102', platform: 'android' }

describe('app diagnostics', () => {
  beforeEach(() => query.mockClear())

  it('rejects a missing or odd device id', async () => {
    await expect(svc.record({ ...base, deviceId: 'x' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(svc.record({ ...base, deviceId: "a'; drop" })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('stores up to 50 events in one insert and drops nameless ones', async () => {
    const events = [{ event: 'app_start' }, { level: 'error' }, ...Array.from({ length: 60 }, () => ({ event: 'api' }))]
    const out = await svc.record({ ...base, events }, { ip: '1.2.3.4' })
    expect(out.stored).toBe(49)
    const [sql, params] = query.mock.calls[0]
    expect(sql).toMatch(/INSERT INTO app_diagnostic_events/)
    expect(params).toHaveLength(49 * 10)
  })

  it('cuts oversized data and unknown levels', async () => {
    await svc.record({ ...base, events: [{ event: 'x', level: 'panic', data: { big: 'a'.repeat(10_000) } }] })
    const params = query.mock.calls[0][1]
    expect(params[6]).toBe('info')
    expect(JSON.parse(params[7]).truncated).toBe(true)
  })
})
