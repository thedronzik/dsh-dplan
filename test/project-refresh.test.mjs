import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  claimProjectRefresh,
  clearFailedProjectRefresh,
  finishProjectRefresh,
  projectRefreshState,
  refreshKeyOf,
} from '../src/project-refresh.js'

test('refreshKey читается только при явной capability и непустом значении', () => {
  assert.equal(refreshKeyOf({ capabilities: ['project-refresh-version'], project: { refreshKey: 'v1' } }), 'v1')
  assert.equal(refreshKeyOf({ capabilities: [], project: { refreshKey: 'v1' } }), '')
  assert.equal(refreshKeyOf({ capabilities: ['project-refresh-version'], project: { refreshKey: '' } }), '')
})

test('один refresh claim на версию проекта; ok блокирует повтор, новый key разрешён', async (t) => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dplan-refresh-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const first = await claimProjectRefresh(ws, 'docs/plan', 'v1', 'a1')
  assert.equal(first.allowed, true)
  const concurrent = await claimProjectRefresh(ws, 'docs/plan', 'v1', 'a2')
  assert.equal(concurrent.allowed, false)
  await finishProjectRefresh(ws, 'docs/plan', 'v1', 'ok', { featureId: '001-001-a' })
  const afterDone = await claimProjectRefresh(ws, 'docs/plan', 'v1', 'a3')
  assert.equal(afterDone.allowed, false)
  assert.equal(afterDone.state, 'ok')
  assert.equal((await projectRefreshState(ws, 'docs/plan', 'v1')).state, 'ok')
  const changed = await claimProjectRefresh(ws, 'docs/plan', 'v2', 'a4')
  assert.equal(changed.allowed, true)
})

test('failed refresh не повторяется сам, явный re-arm очищает только failed', async (t) => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dplan-refresh-failed-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  await claimProjectRefresh(ws, 'docs/plan', 'v1', 'a1')
  await finishProjectRefresh(ws, 'docs/plan', 'v1', 'failed', { error: 'network' })
  const denied = await claimProjectRefresh(ws, 'docs/plan', 'v1', 'a2')
  assert.equal(denied.allowed, false)
  assert.equal(denied.state, 'failed')
  await clearFailedProjectRefresh(ws, 'docs/plan')
  const again = await claimProjectRefresh(ws, 'docs/plan', 'v1', 'a3')
  assert.equal(again.allowed, true)
})
