import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectDspecProtocol } from '../src/dspec-protocol.js'
import { compatibleProtocolService, protocolManifest } from './protocol-fixture.mjs'

function ctxWith(service) {
  return { get: (name) => name === 'dspecProtocol' ? service : undefined }
}

test('dspecProtocol: совместимый сервис проверяется заново через describe()', () => {
  let describes = 0
  const base = compatibleProtocolService()
  const service = {
    ...base,
    describe() {
      describes += 1
      return base.describe()
    },
  }
  const first = inspectDspecProtocol(ctxWith(service))
  const second = inspectDspecProtocol(ctxWith(service))
  assert.equal(first.ok, true)
  assert.equal(first.manual, false)
  assert.equal(second.ok, true)
  assert.equal(describes, 2)
})

test('dspecProtocol: отсутствующий или недоступный сервис означает ручной режим', () => {
  const missing = inspectDspecProtocol({ get: () => undefined })
  assert.equal(missing.ok, false)
  assert.equal(missing.manual, true)
  assert.match(missing.reason, /недоступен/u)
  const broken = inspectDspecProtocol({ get() { throw new Error('offline') } })
  assert.equal(broken.ok, false)
  assert.equal(broken.manual, true)
})

test('dspecProtocol: несовместимый major означает ручной режим', () => {
  const manifest = protocolManifest({ protocolVersion: '2.0' })
  const service = compatibleProtocolService({ protocolVersion: '2.0', manifest })
  const result = inspectDspecProtocol(ctxWith(service))
  assert.equal(result.ok, false)
  assert.equal(result.manual, true)
  assert.match(result.reason, /major 2/u)
})

test('dspecProtocol: нехватка возможностей, противоречивый describe и отказ checkCompatibility ведут в ручной режим', () => {
  const capabilities = ['command-transitions']
  const missing = compatibleProtocolService({
    capabilities,
    manifest: protocolManifest({ capabilities }),
  })
  assert.equal(inspectDspecProtocol(ctxWith(missing)).ok, false)

  const contradictory = compatibleProtocolService({
    describe: () => protocolManifest({ protocolVersion: '1.2' }),
  })
  assert.equal(inspectDspecProtocol(ctxWith(contradictory)).ok, false)

  const rejected = compatibleProtocolService({
    checkCompatibility: () => ({ ok: false, manual: true, reasons: ['policy'] }),
  })
  const result = inspectDspecProtocol(ctxWith(rejected))
  assert.equal(result.ok, false)
  assert.match(result.reason, /отклонил/u)
})
