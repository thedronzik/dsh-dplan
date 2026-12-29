import test from 'node:test'
import assert from 'node:assert/strict'
import { checkAgentContract } from '../scripts/agent-contract.mjs'

test('контракт поведения и блок README соответствуют источнику и фактической поверхности', () => {
  const result = checkAgentContract()
  assert.equal(result.ok, true, result.errors.join('\n'))
})
