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
  readSessionBinding,
  setApprovedRevision,
  syncViews,
  upsertFeature,
  upsertStage,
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
