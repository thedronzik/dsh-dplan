import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  acquireEditor,
  approvalIsCurrent,
  createPlan,
  listPlans,
  loadPlan,
  markClarificationsReviewed,
  planReadiness,
  readSessionBinding,
  setApprovedRevision,
  syncViews,
  updatePlanMeta,
  upsertFeature,
  upsertStage,
  validatePlan,
} from '../src/roadmap.js'

async function workspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dplan-roadmap-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('несколько планов: номера не переиспользуются, слаг уникален', async (t) => {
  const ws = await workspace(t)
  const first = await createPlan(ws, { title: 'MVP', slug: 'mvp' })
  const second = await createPlan(ws, { title: 'Project', slug: 'mvp' })
  assert.equal(first.id, '001')
  assert.equal(second.id, '002')
  assert.notEqual(second.slug, first.slug)
  const plans = await listPlans(ws)
  assert.equal(plans.length, 2)
  assert.equal(plans[0].plan.features.length, 0)
})

test('ID фичи PPP-NNN-slug, зависимости только на более ранние фичи', async (t) => {
  const ws = await workspace(t)
  await createPlan(ws, { title: 'MVP' })
  const withStage = await upsertStage(ws, '001', { title: 'Аутентификация' })
  assert.ok(withStage.stages.some((stage) => stage.title === 'Аутентификация'))
  const one = await upsertFeature(ws, '001', {
    title: 'Вход по паролю',
    stageId: 'main',
    purpose: 'Пользователь может войти.',
    scope: ['форма входа'],
    doneWhen: ['успешный вход'],
  })
  assert.equal(one.features[0].id, '001-001-vhod-po-parolyu')
  const two = await upsertFeature(ws, '001', {
    title: 'Выход',
    stageId: 'main',
    dependencies: [one.features[0].id],
  })
  assert.equal(two.features[1].id, '001-002-vyhod')
  await assert.rejects(() => upsertFeature(ws, '001', {
    title: 'Уведомления',
    dependencies: ['001-999-unknown'],
  }), /более ранней/u)
})

test('одобрение привязано к ревизии', async (t) => {
  const ws = await workspace(t)
  await createPlan(ws, { title: 'MVP' })
  await upsertFeature(ws, '001', {
    title: 'Одна',
    purpose: 'Проверить одобрение',
    scope: ['входит'],
    outOfScope: ['не входит'],
    doneWhen: ['критерий проверен'],
  })
  await markClarificationsReviewed(ws, '001')
  let plan = await loadPlan(ws, '001')
  plan = await setApprovedRevision(ws, '001', plan.revision)
  assert.equal(approvalIsCurrent(plan), true)
  await upsertFeature(ws, '001', { title: 'Две' })
  plan = await loadPlan(ws, '001')
  assert.equal(approvalIsCurrent(plan), false)
})

test('рендер защищает ручные правки и force перезаписывает', async (t) => {
  const ws = await workspace(t)
  await createPlan(ws, { title: 'MVP' })
  const plan = await upsertFeature(ws, '001', { title: 'Вход', purpose: 'Войти', doneWhen: ['вход работает'] })
  const statuses = { '001-001-vhod': { key: 'planned' } }
  const first = await syncViews(ws, plan, statuses, [])
  assert.equal(first.conflicts.length, 0)
  assert.ok(first.written.includes('master-plan.md'))
  const file = path.join(ws, 'docs', 'plan', '001-mvp', 'master-plan.md')
  const generated = await readFile(file, 'utf8')
  assert.match(generated, /001-001-vhod/u)
  assert.match(generated, /запланирована/u)
  await writeFile(file, `${generated}\nручная правка\n`, 'utf8')
  const conflict = await syncViews(ws, plan, { ...statuses, '001-001-vhod': { key: 'done' } }, [])
  assert.equal(conflict.conflicts.length, 1)
  const forced = await syncViews(ws, plan, { ...statuses, '001-001-vhod': { key: 'done' } }, [], { force: true })
  assert.equal(forced.conflicts.length, 0)
  assert.doesNotMatch(await readFile(file, 'utf8'), /ручная правка/u)
})

test('редактор плана один, сессия привязывается и отвязывается', async (t) => {
  const ws = await workspace(t)
  const plan = await createPlan(ws, { title: 'MVP', sessionId: 's1' })
  assert.equal((await readSessionBinding(ws, 's1')).planId, '001')
  const locked = await acquireEditor(ws, 'docs/plan', plan, 's1')
  assert.equal(locked.ok, true)
  const denied = await acquireEditor(ws, 'docs/plan', await loadPlan(ws, '001'), 's2')
  assert.equal(denied.ok, false)
})

function fullFeature(overrides = {}) {
  return {
    title: 'Вход',
    purpose: 'Пользователь входит в систему',
    scope: ['форма входа'],
    outOfScope: ['регистрация'],
    doneWhen: ['успешный вход'],
    ...overrides,
  }
}

test('size плана валидируется, меняется через meta и создаётся по умолчанию auto', async (t) => {
  const ws = await workspace(t)
  const created = await createPlan(ws, { title: 'MVP', size: 'small' })
  assert.equal(created.size, 'small')
  const updated = await updatePlanMeta(ws, '001', { size: 'large' })
  assert.equal(updated.size, 'large')
  planReadiness(updated)
  assert.throws(() => validatePlan({ ...updated, size: 'huge' }), /size/u)
  await assert.rejects(() => updatePlanMeta(ws, '001', { size: 'huge' }), /size/u)
  assert.equal((await loadPlan(ws, '001')).size, 'large')
  const plain = await createPlan(ws, { title: 'Default' })
  assert.equal(plain.size, 'auto')
})

test('валидатор блокирует превышение бюджета фич, но large остаётся явным выбором', async (t) => {
  const ws = await workspace(t)
  await createPlan(ws, { title: 'MVP', size: 'small' })
  let plan
  for (let index = 1; index <= 5; index += 1) {
    plan = await upsertFeature(ws, '001', fullFeature({ title: `Фича ${index}` }))
  }
  const bySize = planReadiness(plan).errors.filter((item) => item.code === 'plan-budget-size')
  assert.equal(bySize.length, 1)

  const medium = await workspace(t)
  await createPlan(medium, { title: 'Spend', size: 'medium' })
  let mediumPlan
  for (let index = 1; index <= 5; index += 1) {
    mediumPlan = await upsertFeature(medium, '001', fullFeature({ title: `Сценарий ${index}` }))
  }
  assert.equal(planReadiness(mediumPlan).errors.some((item) => item.code === 'plan-budget-size'), true)
  const largePlan = await updatePlanMeta(medium, '001', { size: 'large' })
  assert.equal(planReadiness(largePlan).errors.some((item) => item.code === 'plan-budget-size'), false)

  const ws2 = await workspace(t)
  await createPlan(ws2, { title: 'MVP' })
  const first = (await upsertFeature(ws2, '001', fullFeature({ title: 'Отчёт' }))).features[0]
  let secondPlan = await upsertFeature(ws2, '001', fullFeature({
    title: 'Единые правила',
    dependencies: [first.id],
    doneWhen: ['единые правила CLI для всех фич соблюдены'],
  }))
  const second = secondPlan.features.find((item) => item.title === 'Единые правила')
  let warnings = planReadiness(secondPlan).warnings.filter((item) => item.code === 'cross-cutting-feature')
  assert.deepEqual(warnings.map((item) => item.featureId), [second.id])

  secondPlan = await upsertFeature(ws2, '001', fullFeature({
    title: 'Сводка',
    dependencies: [first.id, second.id],
    doneWhen: ['пользователь видит сводку своих заказов'],
  }))
  warnings = planReadiness(secondPlan).warnings.filter((item) => item.code === 'cross-cutting-feature')
  // «Сводка» зависит от всех остальных, но имеет собственный пользовательский AC — предупреждения нет;
  // «Единые правила» больше не зависит от всех фич, поэтому тоже не предупреждается.
  assert.deepEqual(warnings.map((item) => item.featureId), [])
})

test('бюджеты размера plan.json и карточки дают предупреждения, а не блокировку', async (t) => {
  const ws = await workspace(t)
  await createPlan(ws, { title: 'MVP' })
  const plan = await upsertFeature(ws, '001', fullFeature({ doneWhen: ['x'.repeat(5000)] }))
  assert.equal(planReadiness(plan).warnings.some((item) => item.code === 'feature-budget'), true)
  const big = await updatePlanMeta(ws, '001', { summary: 'y'.repeat(70000) })
  const readiness = planReadiness(big)
  assert.equal(readiness.warnings.some((item) => item.code === 'plan-budget'), true)
  assert.equal(readiness.errors.some((item) => item.code === 'plan-budget'), false)
})
