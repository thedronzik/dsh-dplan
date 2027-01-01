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
  setApprovedRevision,
  upsertFeature,
} from '../src/roadmap.js'
import { DplanService } from '../src/service.js'
import { assertDspecCommand, dspecCommandKind } from '../src/dspec.js'
import { compatibleProtocolService, protocolManifest } from './protocol-fixture.mjs'

async function temp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dplan-protocol-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const specCapabilities = ['structured-blockers', 'structured-questions', 'report-freshness', 'structured-gates']

async function approvedPlan(ws, { linked = false, title = 'Вход', purpose = 'Войти в систему', sessionId = 'feat-1' } = {}) {
  await createPlan(ws, { title: 'MVP' })
  let plan = await upsertFeature(ws, '001', {
    title,
    purpose,
    scope: ['форма входа'],
    outOfScope: ['регистрация'],
    doneWhen: ['вход выполнен'],
  })
  const feature = plan.features[0]
  if (linked) {
    const dir = path.join(ws, 'context', 'spec', 'auth')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'request.md'), `<!-- dplan:feature=${feature.id}; dplan:plan=001-mvp -->`)
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ stage: 'ready' }))
    await linkFeatureSpec(ws, '001', feature.id, { dir: 'context/spec/auth', sessionId }, { bump: false })
  }
  await markClarificationsReviewed(ws, '001')
  plan = await setApprovedRevision(ws, '001', (await loadPlan(ws, '001')).revision)
  return plan
}

function startWorld(t) {
  return temp(t).then(async (ws) => {
    const plan = await approvedPlan(ws)
    const agents = new Map()
    const created = []
    const executed = []
    const prompts = []
    const state = { protocol: compatibleProtocolService() }
    const sessionController = {
      create: async (request) => {
        const agent = { id: request.sessionId, session: { id: request.sessionId, header: { cwd: ws } } }
        agents.set(request.sessionId, agent)
        created.push(request.sessionId)
        return { sessionId: request.sessionId }
      },
      resolveAgent: async (id) => agents.has(id) ? { agent: agents.get(id) } : { error: new Error('not found') },
      rename: async () => {},
      prompt: async (...args) => { prompts.push(args); return { accepted: true } },
      state: async ({ sessionId }) => agents.has(sessionId) ? { active: true, running: false, pendingInput: [] } : null,
    }
    const ctx = {
      agents: {
        get: (id) => agents.get(id),
        withoutInitiator: (fn) => fn(),
      },
      sessionController,
      commands: {
        execute: async (agent, line) => {
          executed.push(line)
          const dir = path.join(ws, 'context', 'spec', 'auth')
          await mkdir(dir, { recursive: true })
          await writeFile(path.join(dir, 'request.md'), line)
          await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
          await writeFile(path.join(ws, '.dspec', 'sessions', `${agent.id}.json`), JSON.stringify({ spec: 'auth', session: { id: agent.id } }))
          return { kind: 'success', text: 'ok' }
        },
      },
      get(name) {
        if (name === 'dspecProtocol') return state.protocol
        return undefined
      },
      workingDirectory: { defaultDirectory: ws },
      logger: { warn() {} },
    }
    return {
      ws, ctx, plan, agents, created, executed, prompts, state,
      service: new DplanService(ctx, { disableTimers: true }),
    }
  })
}

async function autoWorld(t, options = {}) {
  const ws = await temp(t)
  const plan = await approvedPlan(ws, {
    linked: true,
    title: options.title,
    purpose: options.purpose,
    sessionId: 'feat-1',
  })
  const feature = plan.features[0]
  const agents = new Map()
  const created = []
  const executed = []
  const prompts = []
  const state = { protocol: compatibleProtocolService(), stage: options.stage ?? 'ready' }
  if (options.oldSessionAvailable !== false) {
    agents.set('feat-1', { id: 'feat-1', status: 'idle', session: { id: 'feat-1', header: { cwd: ws } } })
  }
  const sessionController = {
    create: async (request) => {
      const agent = { id: request.sessionId, session: { id: request.sessionId, header: { cwd: ws } } }
      agents.set(request.sessionId, agent)
      created.push(request.sessionId)
      return { sessionId: request.sessionId }
    },
    resolveAgent: async (id) => agents.has(id) ? { agent: agents.get(id) } : { error: new Error('not found') },
    rename: async () => {},
    prompt: async (...args) => { prompts.push(args); return { accepted: true } },
    state: async ({ sessionId }) => {
      if (sessionId === 'feat-1') {
        return agents.has('feat-1') ? { active: true, running: false, pendingInput: [] } : null
      }
      return agents.has(sessionId) ? { active: true, running: false, pendingInput: [] } : null
    },
  }
  const gatesFor = (stage) => ({
    g1: { ready: stage === 'ready', blockers: [] },
    g2: { ready: stage === 'review', reportFresh: stage === 'review', allPass: stage === 'review', blockers: [] },
  })
  const provider = {
    list: async () => ({
      specs: [{
        dir: 'auth',
        stage: state.stage,
        contractVersion: 1,
        capabilities: specCapabilities,
        blockers: [],
        warnings: [],
        openQuestions: [],
        gates: gatesFor(state.stage),
      }],
    }),
  }
  const ctx = {
    agents: {
      get: (id) => agents.get(id),
      withoutInitiator: (fn) => fn(),
    },
    sessionController,
    commands: {
      execute: async (agent, line) => {
        executed.push(line)
        if (line.startsWith('/dspec continue ')) {
          await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
          await writeFile(path.join(ws, '.dspec', 'sessions', `${agent.id}.json`), JSON.stringify({ spec: 'auth', session: { id: agent.id } }))
        }
        return { kind: 'success', text: 'ok' }
      },
    },
    get(name) {
      if (name === 'dspecStatus') return provider
      if (name === 'dspecProtocol') return state.protocol
      return undefined
    },
    workingDirectory: { defaultDirectory: ws },
    logger: { warn() {} },
  }
  const requestFile = path.join(ws, 'context', 'spec', 'auth', 'request.md')
  return {
    ws, plan, feature, ctx, agents, created, executed, prompts, state, provider,
    requestBefore: await readFile(requestFile, 'utf8'),
    service: new DplanService(ctx, { disableTimers: true }),
  }
}

test('совместимый dspecProtocol: новая фича запускается через чистое /dspec new без developer-промптов', async (t) => {
  const world = await startWorld(t)
  const result = await world.service.startFeature(world.ws, '001', world.plan.features[0].id)
  assert.equal(result.ok, true)
  assert.equal(world.created.length, 1)
  assert.equal(world.prompts.length, 0)
  assert.equal(world.executed.length, 1)
  assert.match(world.executed[0], /^\/dspec new /u)
  assert.match(world.executed[0], /dplan:feature=001-001-/u)
  assert.doesNotMatch(world.executed[0], /ты разработчик/iu)
})

test('отсутствующий dspecProtocol: запуск не создаёт сессию, авторежим уходит в ручной, статусы читаются как раньше', async (t) => {
  const start = await startWorld(t)
  start.state.protocol = undefined
  const denied = await start.service.startFeature(start.ws, '001', start.plan.features[0].id)
  assert.equal(denied.ok, false)
  assert.equal(denied.manual, true)
  assert.equal(start.created.length, 0)
  assert.deepEqual(start.executed, [])
  assert.equal(start.prompts.length, 0)

  const auto = await autoWorld(t)
  await auto.service.auto(auto.ws, '001', 'orch', { kind: 'standby' })
  auto.state.protocol = undefined
  const info = await auto.service.statusesDetailed(auto.ws, '001')
  assert.equal(info.statuses[auto.feature.id].raw.stage, 'ready')
  assert.equal(info.providerUsed, true)
  await auto.service.tickAuto(auto.ws, '001')
  const state = await readAutoState(auto.ws, 'docs/plan', await loadPlan(auto.ws, '001'))
  assert.equal(state.mode, 'manual')
  assert.match(state.pausedReason, /dspecProtocol/u)
  assert.deepEqual(auto.executed, [])
  assert.equal(auto.prompts.length, 0)
})

test('несовместимый major: запуск и авто-гейт не выполняют команд и переходят в ручной режим', async (t) => {
  const majorTwo = () => compatibleProtocolService({
    protocolVersion: '2.0',
    manifest: protocolManifest({ protocolVersion: '2.0' }),
  })
  const start = await startWorld(t)
  start.state.protocol = majorTwo()
  const denied = await start.service.startFeature(start.ws, '001', start.plan.features[0].id)
  assert.equal(denied.ok, false)
  assert.match(denied.text, /major 2/u)
  assert.equal(start.created.length, 0)
  assert.deepEqual(start.executed, [])

  const auto = await autoWorld(t)
  await auto.service.auto(auto.ws, '001', 'orch', { kind: 'standby' })
  auto.state.protocol = majorTwo()
  await auto.service.tickAuto(auto.ws, '001')
  const state = await readAutoState(auto.ws, 'docs/plan', await loadPlan(auto.ws, '001'))
  assert.equal(state.mode, 'manual')
  assert.match(state.pausedReason, /major 2/u)
  assert.deepEqual(auto.executed, [])
  assert.equal(auto.prompts.length, 0)
})

test('совместимый авто-гейт вызывает только точный /dspec build и не трогает request.md', async (t) => {
  const world = await autoWorld(t)
  await world.service.auto(world.ws, '001', 'orch', { kind: 'standby' })
  await world.service.tickAuto(world.ws, '001')
  assert.deepEqual(world.executed, ['/dspec build'])
  assert.equal(world.prompts.length, 0)
  const requestFile = path.join(world.ws, 'context', 'spec', 'auth', 'request.md')
  assert.equal(await readFile(requestFile, 'utf8'), world.requestBefore)
})

test('чистая спека автоматически проходит Γ1 и Γ2: build, затем accept без ручных команд', async (t) => {
  const world = await autoWorld(t)
  const original = world.ctx.commands.execute
  world.ctx.commands.execute = async (agent, line) => {
    const result = await original(agent, line)
    if (line === '/dspec build') world.state.stage = 'review'
    if (line === '/dspec accept') world.state.stage = 'done'
    return result
  }
  await world.service.auto(world.ws, '001', 'orch', { kind: 'standby' })
  await world.service.tickAuto(world.ws, '001')
  assert.deepEqual(world.executed, ['/dspec build'])
  await world.service.tickAuto(world.ws, '001')
  assert.deepEqual(world.executed, ['/dspec build', '/dspec accept'])
  await world.service.tickAuto(world.ws, '001')
  assert.equal(world.executed.some((line) => line.includes('force')), false)
  const plan = await loadPlan(world.ws, '001')
  const state = await readAutoState(world.ws, 'docs/plan', plan)
  assert.equal(state.runs[world.feature.id].state, 'done')
  assert.equal(['/dspec build', '/dspec accept'].every((line) => world.executed.includes(line)), true)
  const decisions = await readDecisions(world.ws, 'docs/plan', plan)
  assert.equal(decisions.length, 2)
  assert.equal(world.executed.includes('/dspec accept force'), false)
})

test('потеря dspecProtocol во время уже отправленной команды не применяет результат автоматически', async (t) => {
  const world = await autoWorld(t)
  await world.service.auto(world.ws, '001', 'orch', { kind: 'standby' })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let entered
  const reached = new Promise((resolve) => { entered = resolve })
  const original = world.ctx.commands.execute
  world.ctx.commands.execute = async (agent, line) => {
    entered()
    await gate
    return original(agent, line)
  }
  const tick = world.service.tickAuto(world.ws, '001')
  await reached
  world.state.protocol = undefined
  release()
  await tick
  const plan = await loadPlan(world.ws, '001')
  const state = await readAutoState(world.ws, 'docs/plan', plan)
  assert.equal(state.mode, 'manual')
  assert.deepEqual(world.executed, ['/dspec build'])
  const decisions = await readDecisions(world.ws, 'docs/plan', plan)
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].event, 'protocol-manual')
  assert.equal(world.prompts.length, 0)
})

test('ручное продолжение открывает новый чистый чат через /dspec continue <id> без запуска модели', async (t) => {
  const world = await autoWorld(t)
  const before = await loadPlan(world.ws, '001')
  const result = await world.service.continueFeature(world.ws, '001', world.feature.id)
  assert.equal(result.ok, true)
  assert.equal(world.created.length, 1)
  assert.notEqual(result.sessionId, 'feat-1')
  assert.deepEqual(world.executed, ['/dspec continue auth'])
  assert.equal(world.prompts.length, 0)
  assert.equal(world.executed.some((line) => line.includes('switch')), false)
  const after = await loadPlan(world.ws, '001')
  assert.equal(after.features[0].spec.dir, before.features[0].spec.dir)
  assert.equal(after.features[0].spec.sessionId, result.sessionId)
  const requestFile = path.join(world.ws, 'context', 'spec', 'auth', 'request.md')
  assert.equal(await readFile(requestFile, 'utf8'), world.requestBefore)
  assert.match(world.requestBefore, /dplan:feature=001-001-/u)
  assert.equal(world.agents.has('feat-1'), true)
})

test('авторежим при недоступной сессии сначала открывает чистый чат, затем делает /dspec build по статусу', async (t) => {
  const world = await autoWorld(t, { oldSessionAvailable: false })
  await world.service.auto(world.ws, '001', 'orch', { kind: 'standby' })
  await world.service.tickAuto(world.ws, '001')
  assert.deepEqual(world.executed, ['/dspec continue auth'])
  assert.equal(world.prompts.length, 0)
  const continued = await loadPlan(world.ws, '001')
  assert.notEqual(continued.features[0].spec.sessionId, 'feat-1')
  const afterContinue = await readDecisions(world.ws, 'docs/plan', continued)
  assert.equal(afterContinue.filter((item) => item.event === 'continue').length, 1)
  assert.equal(afterContinue.find((item) => item.event === 'continue').trigger, 'auto-continue')
  await world.service.tickAuto(world.ws, '001')
  assert.deepEqual(world.executed, ['/dspec continue auth', '/dspec build'])
  assert.equal(world.prompts.length, 0)
  const requestFile = path.join(world.ws, 'context', 'spec', 'auth', 'request.md')
  assert.equal(await readFile(requestFile, 'utf8'), world.requestBefore)
})

test('нечитаемая сессия паркуется с session-unreadable, /dplan continue и accept проходят штатно', async (t) => {
  const world = await autoWorld(t)
  const originalState = world.ctx.sessionController.state
  world.ctx.sessionController.state = async () => { throw new Error('session event corrupted') }
  await world.service.auto(world.ws, '001', 'orch', { kind: 'standby' })
  await world.service.tickAuto(world.ws, '001')
  assert.deepEqual(world.executed, [])
  const before = await loadPlan(world.ws, '001')
  assert.equal(before.features[0].spec.sessionId, 'feat-1')
  const parked = await readAutoState(world.ws, 'docs/plan', before)
  assert.equal(parked.mode, 'auto')
  assert.equal(parked.runs[world.feature.id].parkCode, 'session-unreadable')
  assert.match(parked.runs[world.feature.id].parkedReason, /\/dplan, затем \/dplan continue /u)
  const logBefore = await readDecisions(world.ws, 'docs/plan', before)
  assert.equal(logBefore.length, 1)
  assert.equal(logBefore[0].event, 'park')

  const continued = await world.service.continueFeature(world.ws, '001', world.feature.id)
  assert.equal(continued.ok, true)
  assert.equal(world.created.length, 1)
  assert.deepEqual(world.executed, ['/dspec continue auth'])
  const linked = await loadPlan(world.ws, '001')
  assert.equal(linked.features[0].spec.sessionId, continued.sessionId)
  assert.equal(linked.features[0].spec.dir, before.features[0].spec.dir)
  const afterContinue = await readAutoState(world.ws, 'docs/plan', linked)
  assert.equal(afterContinue.runs[world.feature.id].sessionId, continued.sessionId)
  assert.equal(afterContinue.runs[world.feature.id].parkCode, '')

  world.ctx.sessionController.state = originalState
  world.state.stage = 'review'
  await world.service.tickAuto(world.ws, '001')
  assert.deepEqual(world.executed, ['/dspec continue auth', '/dspec accept'])
  const logAfter = await readDecisions(world.ws, 'docs/plan', await loadPlan(world.ws, '001'))
  assert.equal(logAfter.length, 3)
  assert.equal(logAfter[0].event, 'park')
  assert.equal(logAfter[1].event, 'continue')
  assert.equal(logAfter[2].event, 'accept')
  const status = await world.service.statusText(world.ws, '001', '')
  assert.match(status, /Гейты:/u)
  world.agents.set('orch', { id: 'orch', session: { id: 'orch', header: { cwd: world.ws } } })
  await world.service.bindPlan(world.ws, '001', 'orch')
  const snapshot = await world.service.panelSnapshot('orch')
  assert.equal(snapshot.bound, true)
  assert.equal(snapshot.gates.auto.accept, 1)
})

test('после ошибки отправки /dspec continue повтор переиспользует тот же recovery-чат', async (t) => {
  const world = await autoWorld(t)
  const original = world.ctx.commands.execute
  let failOnce = true
  world.ctx.commands.execute = async (agent, line) => {
    if (failOnce && line.startsWith('/dspec continue ')) {
      failOnce = false
      world.executed.push(line)
      return { kind: 'error', text: 'команда не выполнена' }
    }
    return original(agent, line)
  }
  const first = await world.service.continueFeature(world.ws, '001', world.feature.id)
  assert.equal(first.ok, false)
  assert.equal(world.created.length, 1)
  assert.equal((await loadPlan(world.ws, '001')).features[0].spec.sessionId, 'feat-1')
  const second = await world.service.continueFeature(world.ws, '001', world.feature.id)
  assert.equal(second.ok, true)
  assert.equal(world.created.length, 1)
  assert.equal(second.sessionId, first.sessionId)
  assert.equal((await loadPlan(world.ws, '001')).features[0].spec.sessionId, second.sessionId)
  assert.equal(world.prompts.length, 0)
})

test('continue из чистого чата сам находит единственный план по ID фичи', async (t) => {
  const world = await autoWorld(t, { oldSessionAvailable: false })
  const located = await world.service.resolvePlanForContinue(world.ws, world.feature.id)
  assert.equal(located.ok, true)
  assert.equal(located.plan.id, '001')
  await world.service.bindPlan(world.ws, located.plan.id, 'fresh-chat')
  const result = await world.service.continueFeature(world.ws, located.plan.id, world.feature.id)
  assert.equal(result.ok, true)
  assert.equal(world.created.length, 1)
  assert.equal(result.sessionId, world.created[0])
})

test('неподтверждённая привязка сохраняет чат unconfirmed и повторно его не дублирует', async (t) => {
  const world = await autoWorld(t, { oldSessionAvailable: false })
  world.service.config.continueConfirmTimeoutMs = 0
  const original = world.ctx.commands.execute
  world.ctx.commands.execute = async (agent, line) => {
    if (line.startsWith('/dspec continue ')) {
      world.executed.push(line)
      return { kind: 'success', text: 'Спека уже активна в этом чате' }
    }
    return original(agent, line)
  }
  const first = await world.service.continueFeature(world.ws, '001', world.feature.id)
  assert.equal(first.ok, false)
  assert.equal(first.code, 'continue-unconfirmed')
  assert.equal(world.created.length, 1)
  assert.equal((await loadPlan(world.ws, '001')).features[0].spec.sessionId, 'feat-1')
  await mkdir(path.join(world.ws, '.dspec', 'sessions'), { recursive: true })
  await writeFile(path.join(world.ws, '.dspec', 'sessions', `${first.sessionId}.json`), JSON.stringify({ spec: 'auth', session: { id: first.sessionId } }))
  const second = await world.service.continueFeature(world.ws, '001', world.feature.id)
  assert.equal(second.ok, true)
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(world.created.length, 1)
  assert.equal((await loadPlan(world.ws, '001')).features[0].spec.sessionId, first.sessionId)
})

test('валидный typed binding не заменяет указатель: без него чат остаётся unconfirmed и переиспользуется', async (t) => {
  const world = await autoWorld(t, { oldSessionAvailable: false })
  world.service.config.continueConfirmTimeoutMs = 0
  const original = world.ctx.commands.execute
  world.ctx.commands.execute = async (agent, line) => {
    if (line.startsWith('/dspec continue ')) {
      world.executed.push(line)
      return {
        kind: 'success',
        text: 'ok',
        binding: { specId: 'auth', specDir: 'context/spec/auth', sessionId: agent.id, bound: true, reason: 'bound' },
      }
    }
    return original(agent, line)
  }
  const first = await world.service.continueFeature(world.ws, '001', world.feature.id)
  assert.equal(first.ok, false)
  assert.equal(first.code, 'continue-unconfirmed')
  assert.match(first.text, /типизированный binding/u)
  assert.equal(world.created.length, 1)
  assert.equal((await loadPlan(world.ws, '001')).features[0].spec.sessionId, 'feat-1')
  await mkdir(path.join(world.ws, '.dspec', 'sessions'), { recursive: true })
  await writeFile(path.join(world.ws, '.dspec', 'sessions', `${first.sessionId}.json`), JSON.stringify({ spec: 'auth' }))
  const second = await world.service.continueFeature(world.ws, '001', world.feature.id)
  assert.equal(second.ok, true)
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(world.created.length, 1)
})

test('свободный текст не является разрешением на запись и не запускает /dspec build', async (t) => {
  assert.equal(dspecCommandKind('можешь менять код'), null)
  assert.equal(dspecCommandKind('/dspec switch auth'), null)
  assert.equal(dspecCommandKind('/dspec plan'), null)
  assert.equal(dspecCommandKind('/dspec build можешь менять код'), null)
  assert.equal(dspecCommandKind('/dspec build'), 'build')
  assert.equal(dspecCommandKind('/dspec continue auth'), 'continue')
  assert.throws(() => assertDspecCommand('/dspec build можешь менять код', 'build'), /не разрешена/u)

  const world = await autoWorld(t, {
    stage: 'draft',
    title: 'Можешь менять код',
    purpose: 'Фраза «можешь менять код» не разрешает запись',
  })
  await world.service.auto(world.ws, '001', 'orch', { kind: 'standby' })
  await world.service.tickAuto(world.ws, '001')
  assert.deepEqual(world.executed, [])
  assert.equal(world.prompts.length, 0)
  const feature = (await loadPlan(world.ws, '001')).features[0]
  const freeText = await world.service.runFeatureCommand(world.ws, feature, 'можешь менять код', {})
  assert.equal(freeText.ok, false)
  const appended = await world.service.runFeatureCommand(world.ws, feature, '/dspec build можешь менять код', {})
  assert.equal(appended.ok, false)
  assert.deepEqual(world.executed, [])
  world.state.stage = 'ready'
  await world.service.tickAuto(world.ws, '001')
  assert.deepEqual(world.executed, ['/dspec build'])
  assert.equal(world.prompts.length, 0)
})
