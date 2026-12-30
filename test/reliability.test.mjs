import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createPlan,
  linkFeatureSpec,
  loadPlan,
  markClarificationsReviewed,
  readAutoState,
  readDecisions,
  readSessionBinding,
  setApprovedRevision,
  setOpenQuestions,
  updatePlanMeta,
  upsertFeature,
  writeAutoState,
} from '../src/roadmap.js'
import { DplanService } from '../src/service.js'
import { compatibleProtocolService } from './protocol-fixture.mjs'

const temp = async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dplan-reliability-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function addFeature(ws, overrides = {}) {
  const plan = await upsertFeature(ws, '001', {
    title: 'Вход',
    purpose: 'Пользователь входит в систему',
    scope: ['форма входа'],
    outOfScope: ['регистрация'],
    doneWhen: ['успешный вход'],
    ...overrides,
  })
  return { plan, feature: plan.features.find((item) => item.title === (overrides.title ?? 'Вход')) }
}

async function approvedPlan(ws, { linked = true } = {}) {
  await createPlan(ws, { title: 'MVP' })
  const { feature } = await addFeature(ws)
  if (linked) {
    await mkdir(path.join(ws, 'context', 'spec', 'auth'), { recursive: true })
    await linkFeatureSpec(ws, '001', feature.id, { dir: 'context/spec/auth', sessionId: 'feat-1' }, { bump: false })
  }
  await markClarificationsReviewed(ws, '001')
  return setApprovedRevision(ws, '001', (await loadPlan(ws, '001')).revision)
}

function gateSpec(overrides = {}) {
  const stage = overrides.stage ?? 'ready'
  const base = {
    dir: 'auth',
    stage,
    contractVersion: 1,
    capabilities: ['structured-blockers', 'structured-questions', 'report-freshness', 'structured-gates'],
    blockers: [],
    warnings: [],
    openQuestions: [],
    gates: {
      g1: { ready: stage === 'ready', blockers: [] },
      g2: { ready: stage === 'review', reportFresh: stage === 'review', allPass: stage === 'review', blockers: [] },
    },
  }
  const merged = { ...base, ...overrides }
  merged.gates = {
    g1: { ...base.gates.g1, ...(overrides.gates?.g1 ?? {}) },
    g2: { ...base.gates.g2, ...(overrides.gates?.g2 ?? {}) },
  }
  return merged
}

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

async function autoFixture(t, { stage = 'ready', pendingInput = [], specOverrides = {} } = {}) {
  const ws = await temp(t)
  await approvedPlan(ws)
  const agent = { id: 'feat-1', status: 'idle', session: { id: 'feat-1', header: { cwd: ws } } }
  const executed = []
  const sessionState = { active: true, running: false, pendingInput: [...pendingInput] }
  let currentSpec = gateSpec({ stage, ...specOverrides })
  let commandGate = null
  let commandsFail = false
  let commandEntered = null
  const protocol = compatibleProtocolService()
  const entered = () => {
    let resolve
    commandEntered = new Promise((done) => { resolve = done })
    return new Promise((done) => { resolve(() => done()) })
  }
  let advisor = null
  const provider = { list: async () => ({ specs: [currentSpec] }) }
  const ctx = {
    agents: { get: (id) => id === 'feat-1' ? agent : undefined },
    sessionController: { state: async () => ({ ...sessionState, pendingInput: [...sessionState.pendingInput] }) },
    commands: {
      execute: async (_agent, line) => {
        executed.push(line)
        if (commandGate) {
          commandEntered?.()
          await commandGate.promise
        }
        if (commandsFail) return { kind: 'error', text: 'команда не выполнена' }
        return { kind: 'success', text: 'ok' }
      },
    },
    get(name) {
      if (name === 'dspecStatus') return provider
      if (name === 'dplanAdvisor') return advisor
      if (name === 'dspecProtocol') return protocol
      return undefined
    },
    workingDirectory: { defaultDirectory: ws },
    logger: { warn() {} },
  }
  const service = new DplanService(ctx, { disableTimers: true })
  return {
    ws, service, agent, executed, sessionState, provider, ctx,
    setSpec(overrides) { currentSpec = gateSpec({ stage, ...specOverrides, ...overrides }) },
    setAdvisor(value) { advisor = value },
    setCommandFailure(value) { commandsFail = value },
    holdCommands() {
      const gate = deferred()
      commandGate = gate
      const reach = new Promise((resolve) => { commandEntered = resolve })
      return { gate, reach }
    },
    get feature() { return { id: '001-001-vhod' } },
  }
}

test('повреждённый реестр планов не обнуляется и не перезаписывает существующий план', async (t) => {
  const ws = await temp(t)
  await createPlan(ws, { title: 'MVP', slug: 'mvp' })
  await addFeature(ws)
  const planFile = path.join(ws, 'docs', 'plan', '001-mvp', 'plan.json')
  const before = await readFile(planFile, 'utf8')
  await writeFile(path.join(ws, 'docs', 'plan', 'plans.json'), '{broken', 'utf8')
  await assert.rejects(() => createPlan(ws, { title: 'MVP', slug: 'mvp' }), /plans\.json/u)
  assert.equal(await readFile(planFile, 'utf8'), before)
  assert.equal(JSON.parse(await readFile(planFile, 'utf8')).features.length, 1)
})

test('неизвестный ID при обновлении не создаёт новую фичу', async (t) => {
  const ws = await temp(t)
  await createPlan(ws, { title: 'MVP' })
  await addFeature(ws)
  await assert.rejects(() => upsertFeature(ws, '001', { id: '001-999-typo', title: 'Ошибочная' }), /не найдена/u)
  assert.equal((await loadPlan(ws, '001')).features.length, 1)
})

test('полный и короткий ID одновременно создают только одну сессию и одну спеку', async (t) => {
  const ws = await temp(t)
  const plan = await approvedPlan(ws, { linked: false })
  const feature = plan.features[0]
  const agents = new Map()
  const created = []
  const lines = []
  const protocol = compatibleProtocolService()
  const ctx = {
    workspaceRegistry: { list: () => [] },
    agents: { get: (id) => agents.get(id), withoutInitiator: (fn) => fn() },
    sessionController: {
      create: async (request) => {
        const agent = { id: request.sessionId, session: { id: request.sessionId, header: { cwd: ws } } }
        agents.set(request.sessionId, agent)
        created.push(request.sessionId)
        return { sessionId: request.sessionId }
      },
      resolveAgent: async (id) => agents.has(id) ? { agent: agents.get(id) } : { error: new Error('not found') },
      rename: async () => {},
    },
    commands: {
      execute: async (agent, line) => {
        lines.push(line)
        const dir = path.join(ws, 'context', 'spec', 'auth')
        await mkdir(dir, { recursive: true })
        await writeFile(path.join(dir, 'request.md'), line, 'utf8')
        await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
        await writeFile(path.join(ws, '.dspec', 'sessions', `${agent.id}.json`), JSON.stringify({ spec: 'auth' }))
        return { kind: 'success' }
      },
    },
    get(name) {
      if (name === 'workspaceRegistry') return this.workspaceRegistry
      if (name === 'dspecProtocol') return protocol
      return undefined
    },
    workingDirectory: { defaultDirectory: ws },
    logger: { warn() {} },
  }
  const service = new DplanService(ctx, { disableTimers: true })
  const first = service.startFeature(ws, '001', feature.id)
  const second = service.startFeature(ws, '001', '001-001')
  const results = await Promise.all([first, second])
  assert.equal(created.length, 1)
  assert.equal(lines.length, 1)
  assert.equal(results.filter((item) => item.ok && !item.already).length, 1)
  const planAfter = await loadPlan(ws, '001')
  assert.equal(planAfter.features[0].spec.dir, 'context/spec/auth')
})

test('параллельные тики выполняют одну команду и пишут одно решение', async (t) => {
  const fixture = await autoFixture(t)
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'standby' })
  const held = fixture.holdCommands()
  const first = fixture.service.tickAuto(fixture.ws, '001')
  await held.reach
  const second = await fixture.service.tickAuto(fixture.ws, '001')
  assert.equal(second.reason, 'already-running')
  held.gate.resolve()
  await first
  assert.deepEqual(fixture.executed, ['/dspec build'])
  assert.equal((await readDecisions(fixture.ws, 'docs/plan', await loadPlan(fixture.ws, '001'))).length, 1)
})

test('manual во время уже отправленной команды не перезаписывается авто-режимом', async (t) => {
  const fixture = await autoFixture(t)
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'standby' })
  const held = fixture.holdCommands()
  const tick = fixture.service.tickAuto(fixture.ws, '001')
  await held.reach
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'manual' })
  held.gate.resolve()
  await tick
  assert.equal((await readAutoState(fixture.ws, 'docs/plan', await loadPlan(fixture.ws, '001'))).mode, 'manual')
  assert.equal((await readDecisions(fixture.ws, 'docs/plan', await loadPlan(fixture.ws, '001'))).length, 0)
})

test('устаревшее одобрение останавливает авто-режим до команды', async (t) => {
  const fixture = await autoFixture(t)
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'standby' })
  await updatePlanMeta(fixture.ws, '001', { title: 'Изменённый план' })
  await fixture.service.tickAuto(fixture.ws, '001')
  assert.deepEqual(fixture.executed, [])
  assert.equal((await readAutoState(fixture.ws, 'docs/plan', await loadPlan(fixture.ws, '001'))).mode, 'manual')
})

test('вопрос паркует фичу, а после его снятия тик возобновляет работу', async (t) => {
  const fixture = await autoFixture(t, { pendingInput: ['question'] })
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'standby' })
  await fixture.service.tickAuto(fixture.ws, '001')
  assert.deepEqual(fixture.executed, [])
  const parked = await readAutoState(fixture.ws, 'docs/plan', await loadPlan(fixture.ws, '001'))
  assert.equal(parked.runs['001-001-vhod'].state, 'waiting_human')
  fixture.sessionState.pendingInput = []
  await fixture.service.tickAuto(fixture.ws, '001')
  assert.deepEqual(fixture.executed, ['/dspec build'])
})

test('Г2 не принимает устаревший отчёт и принимает только чистый структурный статус', async (t) => {
  const fixture = await autoFixture(t, { stage: 'review', specOverrides: { gates: { g2: { reportFresh: false } } } })
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'standby' })
  await fixture.service.tickAuto(fixture.ws, '001')
  assert.deepEqual(fixture.executed, [])
  let state = await readAutoState(fixture.ws, 'docs/plan', await loadPlan(fixture.ws, '001'))
  assert.equal(state.runs['001-001-vhod'].parkCode, 'gate-g2')
  fixture.setSpec({ gates: { g2: { reportFresh: true } } })
  await fixture.service.tickAuto(fixture.ws, '001')
  assert.deepEqual(fixture.executed, ['/dspec accept'])
})

test('реальный вопрос и FAIL паркуют авто-гейт без разрешающей команды', async (t) => {
  const withQuestion = await autoFixture(t, {
    specOverrides: { openQuestions: [{ id: 'q1', question: 'Нужна ли регистрация?', blocking: true }] },
  })
  await withQuestion.service.auto(withQuestion.ws, '001', 'orch', { kind: 'standby' })
  await withQuestion.service.tickAuto(withQuestion.ws, '001')
  assert.deepEqual(withQuestion.executed, [])
  const parkedG1 = await readAutoState(withQuestion.ws, 'docs/plan', await loadPlan(withQuestion.ws, '001'))
  assert.equal(parkedG1.runs['001-001-vhod'].parkCode, 'gate-g1')
  assert.equal(parkedG1.mode, 'auto')

  const failedReview = await autoFixture(t, { stage: 'review', specOverrides: { gates: { g2: { allPass: false } } } })
  await failedReview.service.auto(failedReview.ws, '001', 'orch', { kind: 'standby' })
  await failedReview.service.tickAuto(failedReview.ws, '001')
  assert.deepEqual(failedReview.executed, [])
  const parkedG2 = await readAutoState(failedReview.ws, 'docs/plan', await loadPlan(failedReview.ws, '001'))
  assert.equal(parkedG2.runs['001-001-vhod'].parkCode, 'gate-g2')
  assert.match(parkedG2.runs['001-001-vhod'].parkedReason, /PASS|FAIL/u)
  assert.equal(failedReview.executed.some((line) => line.includes('force')), false)
})

test('старый dspec без structured-gates паркует фичу, но не выключает auto', async (t) => {
  const fixture = await autoFixture(t, {
    specOverrides: { capabilities: ['structured-blockers', 'structured-questions', 'report-freshness'] },
  })
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'standby' })
  await fixture.service.tickAuto(fixture.ws, '001')
  assert.deepEqual(fixture.executed, [])
  const state = await readAutoState(fixture.ws, 'docs/plan', await loadPlan(fixture.ws, '001'))
  assert.equal(state.mode, 'auto')
  assert.equal(state.runs['001-001-vhod'].parkCode, 'gate-capability')
})

test('detach удаляет привязку, снимает промпт и не подставляет единственный план', async (t) => {
  const ws = await temp(t)
  const planMode = { active: false, set(_a, active) { this.active = active }, get() { return { active: this.active } } }
  const agent = { id: 'bound', session: { id: 'bound', header: { cwd: ws } } }
  const ctx = {
    planMode,
    get(name) { return name === 'planMode' ? planMode : undefined },
    agents: { get: (id) => id === 'bound' ? agent : undefined },
    workingDirectory: { defaultDirectory: ws },
  }
  const service = new DplanService(ctx, { disableTimers: true })
  await createPlan(ws, { title: 'MVP', sessionId: 'bound' })
  await service.detachPlan(agent, ws)
  assert.equal(await readSessionBinding(ws, 'bound'), null)
  assert.equal(service.orchestrationPrompt(agent), '')
  assert.equal(await service.resolvePlanForSession(ws, 'never-bound'), null)
})

test('managed-планирование и guard восстанавливаются после создания нового экземпляра сервиса', async (t) => {
  const ws = await temp(t)
  const planMode = { active: false, set(_a, active) { this.active = active }, get() { return { active: this.active } } }
  const agent = { id: 'orch', session: { id: 'orch', header: { cwd: ws } } }
  const ctx = {
    planMode,
    get(name) { return name === 'planMode' ? planMode : undefined },
    agents: { get: (id) => id === 'orch' ? agent : undefined },
    workingDirectory: { defaultDirectory: ws },
  }
  await createPlan(ws, { title: 'MVP', sessionId: 'orch' })
  const first = new DplanService(ctx, { disableTimers: true })
  await first.startPlanning(agent, ws, await loadPlan(ws, '001'), '')
  const second = new DplanService(ctx, { disableTimers: true })
  assert.match(second.guardTool({ agent, name: 'write' }), /запрещён/u)
  assert.equal(second.guardTool({ agent, name: 'read' }), undefined)
})

test('блокирующий вопрос запрещает проверку уточнений и Approve, пока не закрыт ответом', async (t) => {
  const ws = await temp(t)
  await createPlan(ws, { title: 'MVP' })
  const { feature } = await addFeature(ws)
  await setOpenQuestions(ws, '001', feature.id, [{ id: 'Q-001', question: 'Нужна ли регистрация?', blocking: true }])
  await assert.rejects(() => markClarificationsReviewed(ws, '001'), /блокирующие/u)
  await setOpenQuestions(ws, '001', feature.id, [])
  const unreviewedRevision = (await loadPlan(ws, '001')).revision
  await assert.rejects(() => setApprovedRevision(ws, '001', unreviewedRevision), /не готов/u)
  await markClarificationsReviewed(ws, '001')
  const plan = await setApprovedRevision(ws, '001', (await loadPlan(ws, '001')).revision)
  assert.equal(plan.approvedRevision, plan.revision)
})

test('авто-арбитр отвечает только с основанием и не перехватывает вопрос в ручном режиме', async (t) => {
  const fixture = await autoFixture(t)
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'standby' })
  const request = {
    agent: fixture.agent,
    questions: [{ id: 'q1', header: 'Лимит', question: 'Какой лимит?', options: [{ label: '100' }] }],
  }
  let nextCalls = 0
  const next = async () => { nextCalls += 1; return { answers: [{ id: 'q1', selected: ['100'] }] } }
  let consulted = 0
  fixture.setAdvisor({
    consult: async () => {
      consulted += 1
      return { decision: 'answer', answers: [{ id: 'q1', selected: ['100'] }], basis: 'решение D-001' }
    },
  })
  const answer = await fixture.service.handleUserQuestion(request, next)
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['100'] }] })
  assert.equal(nextCalls, 0)
  assert.equal(consulted, 1)
  assert.equal((await readDecisions(fixture.ws, 'docs/plan', await loadPlan(fixture.ws, '001'))).at(-1).source, 'dplanAdvisor')
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'manual' })
  await fixture.service.handleUserQuestion(request, next)
  assert.equal(nextCalls, 1)
})

test('мутация dplan_plan компактна, а exit_plan_mode закрыт до готовности плана', async (t) => {
  const ws = await temp(t)
  const planMode = { active: false, set(_a, active) { this.active = active }, get() { return { active: this.active } } }
  const agent = { id: 'orch', session: { id: 'orch', header: { cwd: ws } } }
  const ctx = {
    planMode,
    get(name) { return name === 'planMode' ? planMode : undefined },
    agents: { get: (id) => id === 'orch' ? agent : undefined },
    workingDirectory: { defaultDirectory: ws },
  }
  await createPlan(ws, { title: 'MVP', sessionId: 'orch' })
  const service = new DplanService(ctx, { disableTimers: true })
  await service.startPlanning(agent, ws, await loadPlan(ws, '001'), '')
  const compact = JSON.parse(await service.planTool(agent, {
    action: 'upsert_feature',
    title: 'Новая',
    purpose: 'Назначение',
    scope: ['входит'],
    outOfScope: ['не входит'],
    doneWhen: ['критерий'],
  }))
  assert.equal(compact.ok, true)
  assert.equal(compact.plan, undefined)
  assert.match(compact.changed.id, /^001-001-/u)
  assert.match(service.guardTool({ agent, name: 'exit_plan_mode' }), /не готов/u)
  await service.planTool(agent, { action: 'mark_clarified' })
  assert.equal(service.guardTool({ agent, name: 'exit_plan_mode' }), undefined)
  const full = JSON.parse(await service.planTool(agent, { action: 'get' }))
  assert.equal(full.plan.features.length, 1)
})

test('ошибка команды не повторяется автоматически, а явный /dplan auto её сбрасывает', async (t) => {
  const fixture = await autoFixture(t)
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'standby' })
  fixture.setCommandFailure(true)
  await fixture.service.tickAuto(fixture.ws, '001')
  const failed = await readAutoState(fixture.ws, 'docs/plan', await loadPlan(fixture.ws, '001'))
  assert.equal(failed.runs['001-001-vhod'].state, 'error')
  await fixture.service.tickAuto(fixture.ws, '001')
  assert.equal(fixture.executed.length, 1)
  fixture.setCommandFailure(false)
  await fixture.service.auto(fixture.ws, '001', 'orch', { kind: 'standby' })
  await fixture.service.tickAuto(fixture.ws, '001')
  assert.equal(fixture.executed.length, 2)
  const recovered = await readAutoState(fixture.ws, 'docs/plan', await loadPlan(fixture.ws, '001'))
  assert.equal(recovered.runs['001-001-vhod'].state, 'implementing')
})

test('ожидание человека по одной фиче не выключает auto, независимая фича идёт, re-arm не нужен', async (t) => {
  const ws = await temp(t)
  await createPlan(ws, { title: 'MVP' })
  const { feature: first } = await addFeature(ws)
  const { plan: withSecond, feature: second } = await addFeature(ws, {
    title: 'Профиль',
    purpose: 'Пользователь видит профиль',
    scope: ['страница профиля'],
    outOfScope: ['редактирование'],
    doneWhen: ['профиль открывается'],
  })
  assert.equal(withSecond.features.length, 2)
  for (const [feature, dir, sessionId] of [[first, 'auth', 's-auth'], [second, 'profile', 's-profile']]) {
    await mkdir(path.join(ws, 'context', 'spec', dir), { recursive: true })
    await writeFile(path.join(ws, 'context', 'spec', dir, 'request.md'), `<!-- dplan:feature=${feature.id} -->`)
    await linkFeatureSpec(ws, '001', feature.id, { dir: `context/spec/${dir}`, sessionId }, { bump: false })
  }
  await markClarificationsReviewed(ws, '001')
  await setApprovedRevision(ws, '001', (await loadPlan(ws, '001')).revision)

  const stages = { auth: 'ready', profile: 'ready' }
  const sessions = {
    's-auth': { active: true, running: false, pendingInput: ['question'] },
    's-profile': { active: true, running: false, pendingInput: [] },
  }
  const agents = new Map([
    ['s-auth', { id: 's-auth', status: 'idle', session: { id: 's-auth', header: { cwd: ws } } }],
    ['s-profile', { id: 's-profile', status: 'idle', session: { id: 's-profile', header: { cwd: ws } } }],
  ])
  const executed = []
  const protocol = compatibleProtocolService()
  const gates = (stage) => ({
    g1: { ready: stage === 'ready', blockers: [] },
    g2: { ready: stage === 'review', reportFresh: stage === 'review', allPass: stage === 'review', blockers: [] },
  })
  const spec = (dir, stage) => ({
    dir, stage, contractVersion: 1,
    capabilities: ['structured-blockers', 'structured-questions', 'report-freshness', 'structured-gates'],
    blockers: [], warnings: [], openQuestions: [], gates: gates(stage),
  })
  const provider = { list: async () => ({ specs: [spec('auth', stages.auth), spec('profile', stages.profile)] }) }
  const ctx = {
    agents: { get: (id) => agents.get(id) },
    sessionController: { state: async ({ sessionId }) => sessions[sessionId] },
    commands: {
      execute: async (agent, line) => {
        executed.push({ sessionId: agent.id, line })
        const dir = agent.id === 's-auth' ? 'auth' : 'profile'
        if (line === '/dspec build') stages[dir] = 'review'
        if (line === '/dspec accept') stages[dir] = 'done'
        return { kind: 'success', text: 'ok' }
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
  await service.auto(ws, '001', 'orch', { kind: 'standby' })
  const initial = await readAutoState(ws, 'docs/plan', await loadPlan(ws, '001'))
  const generation = initial.generation

  await service.tickAuto(ws, '001')
  let state = await readAutoState(ws, 'docs/plan', await loadPlan(ws, '001'))
  assert.equal(state.mode, 'auto')
  assert.equal(state.runs[first.id].parkCode, 'pending-input')
  assert.equal(state.generation, generation)
  assert.equal(executed.some((item) => item.sessionId === 's-profile' && item.line === '/dspec build'), true)
  // Очередь конечна: autoReturn можно включить, но он не должен срабатывать раньше всех done.
  await writeAutoState(ws, 'docs/plan', await loadPlan(ws, '001'), { ...state, autoReturn: true })

  await service.tickAuto(ws, '001')
  assert.equal(executed.some((item) => item.sessionId === 's-profile' && item.line === '/dspec accept'), true)
  state = await readAutoState(ws, 'docs/plan', await loadPlan(ws, '001'))
  assert.equal(state.mode, 'auto')

  sessions['s-auth'].pendingInput = []
  await service.tickAuto(ws, '001')
  await service.tickAuto(ws, '001')
  await service.tickAuto(ws, '001')
  const finalPlan = await loadPlan(ws, '001')
  state = await readAutoState(ws, 'docs/plan', finalPlan)
  assert.equal(executed.filter((item) => item.sessionId === 's-auth').map((item) => item.line).join('|'), '/dspec build|/dspec accept')
  assert.equal(state.mode, 'manual')
  assert.equal(state.generation, generation + 1)
  assert.equal(state.runs[first.id].state, 'done')
  assert.equal(state.runs[second.id].state, 'done')
  assert.equal(state.gates.auto.build, 2)
  assert.equal(state.gates.auto.accept, 2)
  const decisions = await readDecisions(ws, 'docs/plan', finalPlan)
  assert.equal(decisions.some((entry) => entry.event === 'park' && entry.featureId === first.id), true)
  assert.equal(decisions.some((entry) => entry.event === 'build' && entry.featureId === second.id), true)
})
