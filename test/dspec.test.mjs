import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createPlan, loadPlan, linkFeatureSpec, markClarificationsReviewed, setApprovedRevision, upsertFeature } from '../src/roadmap.js'
import { DplanService } from '../src/service.js'
import { markerDirs, resolveSpecLocation, statusesForPlan } from '../src/dspec.js'

async function workspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dplan-dspec-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function fakeCtx(ws) {
  const planMode = { active: false, set(_agent, active) { this.active = active }, get() { return { active: this.active } } }
  return {
    planMode,
    commands: {},
    agents: { get: () => undefined },
    get(name) {
      if (name === 'planMode') return planMode
      if (name === 'workspaceRegistry') return { list: () => [] }
      return undefined
    },
    logger: { warn() {} },
    workingDirectory: { defaultDirectory: ws },
  }
}

test('статусы dspec: новая, запланирована, в работе, завершена, битая', async (t) => {
  const ws = await workspace(t)
  const service = new DplanService(fakeCtx(ws), { disableTimers: true })
  await createPlan(ws, { title: 'MVP' })
  let plan = await loadPlan(ws, '001')
  plan = await upsertFeature(ws, '001', { title: 'Новая' })
  const second = await upsertFeature(ws, '001', { title: 'В работе' })
  const third = await upsertFeature(ws, '001', { title: 'Готова' })
  const fourth = await upsertFeature(ws, '001', { title: 'Битая' })
  const features = fourth.features
  const f1 = features[0]
  const f2 = features[1]
  const f3 = features[2]
  const f4 = features[3]
  const root = path.join(ws, 'context', 'spec')
  await mkdir(path.join(root, '001-planned'), { recursive: true })
  await writeFile(path.join(root, '001-planned', 'request.md'), `<!-- dplan:feature=${f1.id} -->`)
  await mkdir(path.join(root, '002-working'), { recursive: true })
  await writeFile(path.join(root, '002-working', 'request.md'), `<!-- dplan:feature=${f2.id} -->`)
  await writeFile(path.join(root, '002-working', 'state.json'), JSON.stringify({ stage: 'working' }))
  await mkdir(path.join(root, '003-done'), { recursive: true })
  await writeFile(path.join(root, '003-done', 'request.md'), `<!-- dplan:feature=${f3.id} -->`)
  await writeFile(path.join(root, '003-done', 'state.json'), JSON.stringify({ stage: 'done', acceptedAt: '2026-01-01' }))
  await mkdir(path.join(root, '004-broken'), { recursive: true })
  await writeFile(path.join(root, '004-broken', 'request.md'), `<!-- dplan:feature=${f4.id} -->`)
  await writeFile(path.join(root, '004-broken', 'state.json'), '{broken')
  for (const feature of [f1, f2, f3, f4]) {
    await linkFeatureSpec(ws, '001', feature.id, { dir: `context/spec/placeholder-${feature.number}`, sessionId: `s-${feature.number}` }, { bump: false })
  }
  plan = await loadPlan(ws, '001')
  const result = await statusesForPlan(ws, plan)
  assert.equal(result.statuses[f1.id].key, 'planned')
  assert.equal(result.statuses[f2.id].key, 'in_progress')
  assert.equal(result.statuses[f3.id].key, 'done')
  assert.equal(result.statuses[f4.id].key, 'unknown')
})

test('переименованный каталог находится по маркеру и путь исправляется', async (t) => {
  const ws = await workspace(t)
  const service = new DplanService(fakeCtx(ws), { disableTimers: true })
  await createPlan(ws, { title: 'MVP' })
  let plan = await upsertFeature(ws, '001', {
    title: 'Вход',
    purpose: 'Войти в систему',
    scope: ['форма входа'],
    outOfScope: ['регистрация'],
    doneWhen: ['вход выполнен'],
  })
  const feature = plan.features[0]
  await linkFeatureSpec(ws, '001', feature.id, { dir: 'context/spec/001-old', sessionId: 's1' }, { bump: false })
  await mkdir(path.join(ws, 'context', 'spec', '001-old'), { recursive: true })
  await writeFile(path.join(ws, 'context', 'spec', '001-old', 'request.md'), `<!-- dplan:feature=${feature.id} -->`)
  await writeFile(path.join(ws, 'context', 'spec', '001-old', 'state.json'), JSON.stringify({ stage: 'working' }))
  await markClarificationsReviewed(ws, '001')
  await setApprovedRevision(ws, '001', (await loadPlan(ws, '001')).revision)
  await rename(path.join(ws, 'context', 'spec', '001-old'), path.join(ws, 'context', 'spec', '001-auth'))
  const info = await service.statusesDetailed(ws, '001')
  assert.equal(info.plan.features[0].spec.dir, 'context/spec/001-auth')
  assert.equal(info.statuses[feature.id].key, 'in_progress')
  assert.equal(info.plan.approvedRevision, info.plan.revision)
})

test('предпочтение публичному dspecStatus', async (t) => {
  const ws = await workspace(t)
  await createPlan(ws, { title: 'MVP' })
  let plan = await upsertFeature(ws, '001', { title: 'Вход' })
  const feature = plan.features[0]
  await linkFeatureSpec(ws, '001', feature.id, { dir: 'context/spec/001-auth', sessionId: 's1' }, { bump: false })
  await mkdir(path.join(ws, 'context', 'spec', '001-auth'), { recursive: true })
  await writeFile(path.join(ws, 'context', 'spec', '001-auth', 'state.json'), JSON.stringify({ stage: 'draft' }))
  plan = await loadPlan(ws, '001')
  const provider = { list: async () => ({ specs: [{ dir: '001-auth', stage: 'review', blockers: [] }] }) }
  const result = await statusesForPlan(ws, plan, { provider })
  assert.equal(result.providerUsed, true)
  assert.equal(result.statuses[feature.id].key, 'in_progress')
  assert.equal(result.statuses[feature.id].source, 'provider')
})

test('done с остаточным blocker остаётся done, blocker показывается предупреждением', async (t) => {
  const ws = await workspace(t)
  const service = new DplanService(fakeCtx(ws), { disableTimers: true })
  await createPlan(ws, { title: 'MVP' })
  let plan = await upsertFeature(ws, '001', { title: 'Вход', purpose: 'Войти', scope: ['вход'], outOfScope: ['регистрация'], doneWhen: ['вход выполнен'] })
  const feature = plan.features[0]
  await linkFeatureSpec(ws, '001', feature.id, { dir: 'context/spec/001-auth', sessionId: 's1' }, { bump: false })
  await mkdir(path.join(ws, 'context', 'spec', '001-auth'), { recursive: true })
  const provider = {
    list: async () => ({ specs: [{
      dir: '001-auth',
      stage: 'done',
      acceptedAt: '2026-12-30T00:00:00Z',
      blockers: [{ code: 'approval-stale', message: 'остаточное замечание' }],
      warnings: [],
      openQuestions: [],
    }] }),
  }
  const result = await statusesForPlan(ws, await loadPlan(ws, '001'), { provider })
  assert.equal(result.statuses[feature.id].key, 'done')
  assert.equal(result.statuses[feature.id].warnings.length, 1)
  assert.match(result.statuses[feature.id].reason, /предупреждения/u)

  const ctx = fakeCtx(ws)
  ctx.get = (name) => name === 'dspecStatus' ? provider : (name === 'planMode' ? ctx.planMode : undefined)
  const detailed = await new DplanService(ctx, { disableTimers: true }).statusesDetailed(ws, '001')
  assert.equal(detailed.progress.done, 1)
  assert.equal(detailed.progress.total, 1)
})

test('маркер одного ID не совпадает с более длинным ID-префиксом', async (t) => {
  const ws = await workspace(t)
  const root = path.join(ws, 'context', 'spec')
  await mkdir(path.join(root, '001-a'), { recursive: true })
  await mkdir(path.join(root, '002-ab'), { recursive: true })
  await writeFile(path.join(root, '001-a', 'request.md'), '<!-- dplan:feature=001-001-a; dplan:plan=001-mvp -->')
  await writeFile(path.join(root, '002-ab', 'request.md'), '<!-- dplan:feature=001-001-ab; dplan:plan=001-mvp -->')
  assert.deepEqual(await markerDirs(ws, '001-001-a'), ['001-a'])
  assert.deepEqual(await markerDirs(ws, '001-001-ab'), ['002-ab'])
})

test('dplan не добавляет свои системные секции в dspec-сессию', async (t) => {
  const ws = await workspace(t)
  await createPlan(ws, { title: 'MVP', sessionId: 's-dspec' })
  const plan = await loadPlan(ws, '001')
  const agent = { id: 's-dspec', session: { id: 's-dspec', header: { cwd: ws } } }
  let prompts = 0
  const ctx = fakeCtx(ws)
  ctx.sessionController = { prompt: async () => { prompts += 1 } }
  const service = new DplanService(ctx, { disableTimers: true })
  await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
  await writeFile(path.join(ws, '.dspec', 'sessions', 's-dspec.json'), JSON.stringify({ spec: 'auth' }))
  await service.startPlanning(agent, ws, plan, 'тема')
  assert.equal(service.orchestrationPrompt(agent), '')
  assert.equal(service.planningPrompt(agent), '')
  assert.equal(prompts, 0)
})
