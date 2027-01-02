import http from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Fastify from 'fastify'

import { allowEmptyDelete } from '../../../src/middlewares/allow-empty-delete.js'

/**
 * Regression for 2027-01-01: after the Fastify 5 upgrade the customer app's cart "Remove"
 * failed with "Body cannot be empty when content-type is set to 'application/json'".
 * A real socket is used so the headers are exactly what a client puts on the wire.
 */
let app
let port

const json = { 'content-type': 'application/json' }

const send = (method, headers, body) =>
  new Promise((resolve, reject) => {
    const request = http.request({ port, host: '127.0.0.1', method, path: '/thing', headers }, (res) => {
      let text = ''
      res.on('data', (chunk) => (text += chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }))
    })
    request.on('error', reject)
    request.end(body)
  })

beforeAll(async () => {
  app = Fastify()
  app.addHook('onRequest', allowEmptyDelete)
  app.delete('/thing', async (request) => ({ received: request.body ?? null }))
  app.post('/thing', async () => ({}))
  await app.listen({ port: 0, host: '127.0.0.1' })
  port = app.server.address().port
})

afterAll(async () => {
  await app.close()
})

describe('allowEmptyDelete', () => {
  it('accepts a JSON-labelled DELETE with no content-length (the Android app)', async () => {
    const res = await send('DELETE', json)
    expect(res).toEqual({ status: 200, body: { received: null } })
  })

  it('accepts a JSON-labelled DELETE with content-length 0', async () => {
    const res = await send('DELETE', { ...json, 'content-length': '0' })
    expect(res).toEqual({ status: 200, body: { received: null } })
  })

  it('still parses the body of a DELETE that sends one', async () => {
    const body = JSON.stringify({ reason: 'x' })
    const res = await send('DELETE', { ...json, 'content-length': String(body.length) }, body)
    expect(res).toEqual({ status: 200, body: { received: { reason: 'x' } } })
  })

  it('still parses a chunked DELETE body', async () => {
    const res = await send('DELETE', { ...json, 'transfer-encoding': 'chunked' }, '{"reason":"y"}')
    expect(res).toEqual({ status: 200, body: { received: { reason: 'y' } } })
  })

  it('leaves other methods as they were', async () => {
    const res = await send('POST', { ...json, 'content-length': '0' })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('FST_ERR_CTP_EMPTY_JSON_BODY')
  })
})
