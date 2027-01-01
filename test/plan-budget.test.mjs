import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createPlan, loadPlan, markClarificationsReviewed, planReadiness, upsertFeature } from '../src/roadmap.js'
import { planBudget } from '../src/plan-budget.js'

function feature(index, doneWhen = 1) {
  return {
    title: `Результат ${index}`,
    purpose: `Пользователь получает результат ${index}`,
    scope: [`сценарий ${index}`],
    outOfScope: ['внутренняя реализация'],
    doneWhen: Array.from({ length: doneWhen }, (_, item) => `результат ${index}.${item + 1} виден`),
  }
}

async function workspace(t) {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dplan-budget-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  return ws
}

test('medium: 5 фич и 17 doneWhen блокируют бюджет, 4×2 проходят', async (t) => {
  const five = planBudget({ size: 'medium', features: Array.from({ length: 5 }, (_, i) => feature(i)) })
  assert.equal(five.ok, false)
  assert.equal(five.issues.filter((item) => item.code === 'plan-budget-size').length, 1)
  const many = planBudget({
    size: 'medium',
    features: Array.from({ length: 4 }, (_, i) => feature(i, i === 0 ? 11 : 2)),
  })
  assert.equal(many.issues.some((item) => item.code === 'plan-budget-donewhen-feature'), true)
  assert.equal(many.counts.doneWhen, 17)
  assert.equal(many.ok, false)
  const four = planBudget({ size: 'medium', features: Array.from({ length: 4 }, (_, i) => feature(i, 2)) })
  assert.equal(four.ok, true)
})

test('auto валидируется как medium, large — явный escape', async (t) => {
  const auto = planBudget({ size: 'auto', features: Array.from({ length: 5 }, (_, i) => feature(i)) })
  assert.equal(auto.effectiveSize, 'medium')
  assert.equal(auto.ok, false)
  const large = planBudget({ size: 'large', features: Array.from({ length: 5 }, (_, i) => feature(i)) })
  assert.equal(large.ok, true)
})

test('readiness и Approve видят бюджет до одобрения; 4 фичи с полным TASK-набором полей готовы', async (t) => {
  const ws = await workspace(t)
  await createPlan(ws, { title: 'Spend', size: 'medium' })
  for (let index = 0; index < 4; index += 1) {
    await upsertFeature(ws, '001', feature(index, 2))
  }
  await markClarificationsReviewed(ws, '001')
  const plan = await loadPlan(ws, '001')
  const ready = planReadiness(plan)
  assert.equal(ready.ok, true)
  assert.equal(ready.budget.counts.features, 4)
  assert.equal(ready.budget.counts.doneWhen, 8)
  assert.equal(ready.budget.limits.maxFeatures, 4)

  await upsertFeature(ws, '001', feature(5, 3))
  const broken = planReadiness(await loadPlan(ws, '001'))
  assert.equal(broken.ok, false)
  assert.equal(broken.budget.counts.features, 5)
  assert.equal(broken.errors.some((item) => item.code === 'plan-budget-size'), true)
})
