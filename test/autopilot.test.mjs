import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createPlan, setApprovedRevision, upsertFeature, loadPlan, linkFeatureSpec, markClarificationsReviewed, readDecisions, readAutoState } from '../src/roadmap.js'
import { autoApplyRequest, planAutoTargets, recommendNext } from '../src/autopilot.js'
import { DplanService } from '../src/service.js'
import { compatibleProtocolService } from './protocol-fixture.mjs'

function fixturePlan() {
  return {
    id: '001', slug: 'mvp', schemaVersion: 1, title: 'MVP', summary: '', revision: 1, approvedRevision: 1,
    nextFeatureNumber: 5, stages: [{ id: 'main', title: 'Этап', description: '', order: 1 }],
    features: [
      { id: '001-001-a', planId: '001', number: '001', slug: 'a', stageId: 'main', order: 10, title: 'А', purpose: '', scope: [], outOfScope: [], dependencies: [], doneWhen: [], spec: null },
      { id: '001-002-b', planId: '001', number: '002', slug: 'b', stageId: 'main', order: 20, title: 'Б', purpose: '', scope: [], outOfScope: [], dependencies: ['001-001-a'], doneWhen: [], spec: null },
      { id: '001-003-c', planId: '001', number: '003', slug: 'c', stageId: 'main', order: 30, title: 'В', purpose: '', scope: [], outOfScope: [], dependencies: [], doneWhen: [], spec: null },
      { id: '001-004-d', planId: '001', number: '004', slug: 'd', stageId: 'main', order: 40, title: 'Г', purpose: '', scope: [], outOfScope: [], dependencies: [], doneWhen: [], spec: { dir: 'context/spec/004-d', sessionId: 's4', linkedAt: 'x' } },
    ],
  }
}

test('auto N выбирает N новых, не считая уже запущенные', () => {
  const plan = fixturePlan()
  const statuses = {
    '001-001-a': { key: 'new' },
    '001-002-b': { key: 'new' },
    '001-003-c': { key: 'new' },
    '001-004-d': { key: 'in_progress' },
  }
  const ids = planAutoTargets(plan, statuses, { queue: [], runs: {} }, { kind: 'count', count: 2 })
  assert.deepEqual(ids, ['001-001-a', '001-002-b'])
  assert.throws(() => planAutoTargets(plan, statuses, { queue: [], runs: {} }, { kind: 'count', count: 5 }), /только 3|только 4/u)
})

test('until включает диапазон до цели включительно и уважает зависимости', () => {
  const plan = fixturePlan()
  const statuses = { '001-001-a': { key: 'new' }, '001-002-b': { key: 'new' }, '001-003-c': { key: 'new' }, '001-004-d': { key: 'new' } }
  assert.deepEqual(planAutoTargets(plan, statuses, { queue: [] }, { kind: 'until', featureId: '001-002-b' }), ['001-001-a', '001-002-b'])
  assert.throws(() => planAutoTargets(plan, statuses, { queue: [] }, { kind: 'only', featureIds: ['001-002-b'] }), /зависит/u)
  assert.deepEqual(planAutoTargets(plan, statuses, { queue: [] }, { kind: 'only', featureIds: ['001-002-b', '001-001-a'] }), ['001-001-a', '001-002-b'])
})

test('manual приостанавливает очередь, standby её не теряет', () => {
  const base = { mode: 'auto', controllerSessionId: 's1', autoReturn: true, queue: ['001-003-c'], runs: {} }
  const manual = autoApplyRequest(base, { kind: 'manual' }, 's1', [])
  assert.equal(manual.mode, 'manual')
  assert.deepEqual(manual.queue, ['001-003-c'])
  const resumed = autoApplyRequest(manual, { kind: 'standby' }, 's2', [])
  assert.equal(resumed.mode, 'auto')
  assert.equal(resumed.controllerSessionId, 's2')
  assert.deepEqual(resumed.queue, ['001-003-c'])
  assert.equal(resumed.autoReturn, true)
})

test('рекомендация продолжает уже запущенную фичу', () => {
  const plan = fixturePlan()
  const statuses = {
    '001-001-a': { key: 'done' }, '001-002-b': { key: 'planned' },
    '001-003-c': { key: 'new' }, '001-004-d': { key: 'done' },
  }
  const rec = recommendNext(plan, statuses)
  assert.equal(rec.kind, 'continue')
  assert.equal(rec.feature.id, '001-002-b')
})

test('сервис запускает независимую сессию один раз и сохраняет привязку', async (t) => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dplan-start-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const { mkdir, writeFile } = await import('node:fs/promises')
  const agents = new Map()
  const created = []
  const executed = []
  const protocol = compatibleProtocolService()
  const planMode = { active: false, set(_a, active) { this.active = active }, get() { return { active: this.active } } }
  const ctx = {
    workspaceRegistry: { list: () => [] },
    agents: {
      get: (id) => agents.get(id),
      withoutInitiator: (fn) => fn(),
    },
    sessionController: {
      create: async (request) => {
        const agent = { id: request.sessionId, session: { id: request.sessionId, header: { cwd: request.cwd ?? ws } } }
        agents.set(request.sessionId, agent)
        created.push(request)
        return { sessionId: request.sessionId }
      },
      resolveAgent: async (id) => agents.has(id) ? { agent: agents.get(id) } : { error: new Error('not found') },
      rename: async () => {},
    },
    commands: {
      execute: async (agent, line) => {
        executed.push({ agentId: agent.id, line })
        const dir = path.join(ws, 'context', 'spec', '001-auth')
        await mkdir(dir, { recursive: true })
        await writeFile(path.join(dir, 'request.md'), line)
        await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
        await writeFile(path.join(ws, '.dspec', 'sessions', `${agent.id}.json`), JSON.stringify({ spec: '001-auth', session: { id: agent.id } }))
        return { kind: 'success', text: 'Создано' }
      },
    },
    get(name) {
      if (name === 'planMode') return planMode
      if (name === 'workspaceRegistry') return this.workspaceRegistry
      if (name === 'dspecProtocol') return protocol
      return undefined
    },
    workingDirectory: { defaultDirectory: ws },
    logger: { warn() {} },
  }
  const service = new DplanService(ctx, { disableTimers: true })
  await createPlan(ws, { title: 'MVP' })
  let plan = await upsertFeature(ws, '001', {
    title: 'Вход',
    purpose: 'Войти в систему',
    scope: ['форма входа'],
    outOfScope: ['регистрация'],
    doneWhen: ['вход выполнен'],
  })
  await markClarificationsReviewed(ws, '001')
  plan = await setApprovedRevision(ws, '001', (await loadPlan(ws, '001')).revision)
  const first = await service.startFeature(ws, '001', plan.features[0].id)
  assert.equal(first.ok, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].sessionId, first.sessionId)
  assert.match(executed[0].line, /^\/dspec new /u)
  assert.match(executed[0].line, /dplan:feature=001-001-/u)
  const second = await service.startFeature(ws, '001', plan.features[0].id)
  assert.equal(second.already, true)
  assert.equal(created.length, 1)
  assert.equal(executed.length, 1)
})

test('guard пропускает чтение и блокирует запись в managed-планировании', async (t) => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dplan-guard-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const planMode = { active: false, set(_a, active) { this.active = active }, get() { return { active: this.active } } }
  const ctx = {
    planMode,
    get(name) { return name === 'planMode' ? planMode : undefined },
    workingDirectory: { defaultDirectory: ws },
  }
  const service = new DplanService(ctx, { disableTimers: true })
  await createPlan(ws, { title: 'MVP' })
  const plan = await loadPlan(ws, '001')
  const agent = { id: 'sess-1', session: { id: 'sess-1', header: { cwd: ws } } }
  await service.startPlanning(agent, ws, plan, '')
  assert.equal(service.guardTool({ agent, name: 'read' }), undefined)
  assert.match(service.guardTool({ agent, name: 'write' }), /запрещён/u)
  await service.leavePlanning(agent, ws, '001')
  assert.equal(service.guardTool({ agent, name: 'write' }), undefined)
})

test('снимок чипа привязан к сессии и показывает прогресс', async (t) => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dplan-panel-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const agent = { id: 'sess-chip', session: { id: 'sess-chip', header: { cwd: ws } } }
  const ctx = {
    agents: { get: (id) => id === 'sess-chip' ? agent : undefined },
    get: () => undefined,
    workingDirectory: { defaultDirectory: ws },
  }
  const service = new DplanService(ctx, { disableTimers: true })
  await createPlan(ws, { title: 'MVP', sessionId: 'sess-chip' })
  await upsertFeature(ws, '001', {
    title: 'Вход',
    purpose: 'Войти в систему',
    scope: ['форма входа'],
    outOfScope: ['регистрация'],
    doneWhen: ['вход выполнен'],
  })
  await markClarificationsReviewed(ws, '001')
  await setApprovedRevision(ws, '001', (await loadPlan(ws, '001')).revision)
  const snap = await service.panelSnapshot('sess-chip')
  assert.equal(snap.bound, true)
  assert.equal(snap.planId, '001')
  assert.equal(snap.progress.total, 1)
  assert.equal(snap.mode, 'manual')
  assert.equal((await service.panelSnapshot('other')).bound, false)
})

test('auto-воркер проходит Г1 один раз и пишет решение', async (t) => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dplan-auto-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  let plan = await createPlan(ws, { title: 'MVP' })
  plan = await upsertFeature(ws, '001', {
    title: 'Вход',
    purpose: 'Войти в систему',
    scope: ['форма входа'],
    outOfScope: ['регистрация'],
    doneWhen: ['вход работает'],
  })
  const feature = plan.features[0]
  await mkdir(path.join(ws, 'context', 'spec', 'auth'), { recursive: true })
  await linkFeatureSpec(ws, '001', feature.id, { dir: 'context/spec/auth', sessionId: 'feat-1' }, { bump: false })
  await markClarificationsReviewed(ws, '001')
  plan = await setApprovedRevision(ws, '001', (await loadPlan(ws, '001')).revision)
  const executed = []
  const protocol = compatibleProtocolService()
  const agent = { id: 'feat-1', status: 'idle', session: { id: 'feat-1', header: { cwd: ws } } }
  const provider = {
    list: async () => ({ specs: [{
      dir: 'auth',
      stage: 'ready',
      contractVersion: 1,
      capabilities: ['structured-blockers', 'structured-questions', 'report-freshness', 'structured-gates'],
      blockers: [],
      warnings: [],
      openQuestions: [],
      gates: {
        g1: { ready: true, blockers: [] },
        g2: { ready: false, reportFresh: false, allPass: false, blockers: [] },
      },
    }] }),
  }
  const ctx = {
    agents: { get: (id) => id === 'feat-1' ? agent : undefined },
    sessionController: {
      state: async () => ({ active: true, running: false, pendingInput: [] }),
    },
    commands: {
      execute: async (_agent, line) => {
        executed.push(line)
        return { result: { kind: 'success', text: 'ok' } }
      },
    },
    get(name) {
      if (name === 'dspecStatus') return provider
      if (name === 'dspecProtocol') return protocol
      return undefined
    },
    workingDirectory: { defaultDirectory: ws },
    logger: { warn() {} },
  }
  const service = new DplanService(ctx, { disableTimers: true })
  const set = await service.auto(ws, '001', 'orch-1', { kind: 'standby' })
  assert.equal(set.ok, true)
  await service.tickAuto(ws, '001')
  assert.deepEqual(executed, ['/dspec build'])
  await service.tickAuto(ws, '001')
  assert.deepEqual(executed, ['/dspec build'])
  const decisions = await readDecisions(ws, 'docs/plan', plan)
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].trigger, 'Г1')
  const auto = await readAutoState(ws, 'docs/plan', plan)
  assert.equal(auto.mode, 'auto')
  assert.equal(auto.runs[feature.id].state, 'implementing')
})
