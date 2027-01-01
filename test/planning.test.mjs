import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createPlan, loadPlan } from '../src/roadmap.js'
import { DplanService } from '../src/service.js'
import { PLANNING_POLICY } from '../src/planning.js'

const featureInput = (overrides = {}) => ({
  title: 'Вход',
  purpose: 'Пользователь входит в систему',
  scope: ['форма входа'],
  outOfScope: ['регистрация'],
  doneWhen: ['успешный вход'],
  ...overrides,
})

async function setup(t) {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dplan-planning-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const planMode = { active: false, set(_a, active) { this.active = active }, get() { return { active: this.active } } }
  const agent = { id: 'orch', session: { id: 'orch', header: { cwd: ws } } }
  const ctx = {
    planMode,
    get(name) {
      if (name === 'planMode') return planMode
      return undefined
    },
    agents: { get: (id) => id === 'orch' ? agent : undefined },
    workingDirectory: { defaultDirectory: ws },
    logger: { warn() {} },
  }
  await createPlan(ws, { title: 'MVP', sessionId: 'orch' })
  const service = new DplanService(ctx, { disableTimers: true })
  await service.startPlanning(agent, ws, await loadPlan(ws, '001'), '')
  const call = async (input) => JSON.parse(await service.planTool(agent, input))
  return { ws, agent, service, call }
}

test('get: индекс фич компактен, карточка по featureId полная', async (t) => {
  const { call } = await setup(t)
  const created = await call({ action: 'upsert_feature', ...featureInput() })
  const id = created.changed.id
  const index = await call({ action: 'get' })
  assert.equal(index.plan.features.length, 1)
  assert.equal(index.plan.features[0].id, id)
  assert.equal(index.plan.features[0].doneWhen, undefined)
  assert.equal(index.plan.features[0].purpose, undefined)
  assert.equal(index.plan.size, 'auto')
  assert.equal(index.feature, undefined)
  const one = await call({ action: 'get', featureId: id })
  assert.equal(one.feature.purpose, 'Пользователь входит в систему')
  assert.deepEqual(one.feature.doneWhen, ['успешный вход'])
  assert.equal(one.plan.features[0].doneWhen, undefined)
})

test('readiness мутации и validate с featureId не смешивают чужие ошибки, повторный validate компактен', async (t) => {
  const { call } = await setup(t)
  const a = await call({ action: 'upsert_feature', ...featureInput({ title: 'Вопрос' }) })
  const idA = a.changed.id
  await call({
    action: 'set_open_questions',
    featureId: idA,
    openQuestions: [{ id: 'Q-001', question: 'Нужна ли регистрация?', blocking: true }],
  })
  const b = await call({ action: 'upsert_feature', title: 'Черновик' })
  const idB = b.changed.id
  assert.equal(b.readiness.errors.some((item) => item.featureId === idA), false)
  assert.equal(b.readiness.errors.some((item) => item.code === 'open-question'), false)
  assert.equal(b.readiness.errors.some((item) => item.featureId === idB && item.code === 'missing-purpose'), true)

  const scoped = await call({ action: 'validate', featureId: idB })
  assert.equal(scoped.valid, true)
  assert.equal(scoped.readiness.ok, false)
  assert.equal(scoped.readiness.errors.some((item) => item.featureId === idA), false)
  assert.equal(scoped.readiness.errors.some((item) => item.featureId === idB), true)
  const again = await call({ action: 'validate', featureId: idB })
  assert.equal(again.unchanged, true)
  assert.equal(again.readiness, undefined)
  assert.equal(again.revision, scoped.revision)
  assert.equal(again.budget.limits.maxFeatures, 4)
  const full = await call({ action: 'validate' })
  assert.equal(full.unchanged, undefined)
  assert.equal(full.readiness.errors.some((item) => item.featureId === idA && item.code === 'open-question'), true)
})

test('после 3 содержательных правок без нового требования план уходит на Approve, решение сбрасывает счётчик', async (t) => {
  const { call } = await setup(t)
  const first = await call({ action: 'upsert_feature', ...featureInput({ title: 'Первая' }) })
  assert.equal(first.approveRecommended, undefined)
  const second = await call({ action: 'upsert_feature', ...featureInput({ title: 'Вторая' }) })
  assert.equal(second.approveRecommended, undefined)
  const third = await call({ action: 'upsert_feature', ...featureInput({ title: 'Третья' }) })
  assert.equal(third.approveRecommended, true)
  const decided = await call({
    action: 'record_decision',
    text: 'Нужна регистрация только по email',
    source: 'user',
    evidence: 'ответ пользователя',
    featureIds: [first.changed.id],
  })
  assert.equal(decided.approveRecommended, undefined)
  const afterDecision = await call({ action: 'upsert_feature', ...featureInput({ title: 'Четвёртая' }) })
  assert.equal(afterDecision.approveRecommended, undefined)
})

test('промпт планирования не содержит карточек фич и задаёт бюджеты и лимит ревизий', async (t) => {
  const { service, agent, call } = await setup(t)
  await call({ action: 'upsert_feature', ...featureInput({ title: 'Секретная фича', doneWhen: ['секретный критерий'] }) })
  const prompt = service.planningPrompt(agent)
  assert.match(prompt, /2–4 фичи/u)
  assert.match(prompt, /2–3 содержательных правок/u)
  assert.doesNotMatch(prompt, /Секретная фича/u)
  assert.doesNotMatch(prompt, /секретный критерий/u)
  assert.equal(prompt, PLANNING_POLICY)
})

test('шестая правка проходит, седьмая требует Approve или нового требования; no-op не тратит бюджет', async (t) => {
  const { call } = await setup(t)
  const first = await call({ action: 'upsert_feature', ...featureInput({ title: 'Первая' }) })
  const repeated = await call({
    action: 'upsert_feature',
    id: first.changed.id,
    ...featureInput({ title: 'Первая' }),
  })
  assert.equal(repeated.revision, first.revision)
  for (let index = 2; index <= 6; index += 1) {
    await call({ action: 'upsert_feature', ...featureInput({ title: `Фича ${index}` }) })
  }
  await assert.rejects(
    () => call({ action: 'upsert_feature', ...featureInput({ title: 'Седьмая' }) }),
    /бюджет правок/u,
  )
  await call({
    action: 'record_decision',
    text: 'Добавить седьмой пользовательский результат',
    source: 'user',
    evidence: 'новое требование пользователя',
    featureIds: [],
  })
  const allowed = await call({ action: 'upsert_feature', ...featureInput({ title: 'Седьмая' }) })
  assert.equal(allowed.ok, true)
})
