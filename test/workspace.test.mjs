import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
import { discoverAutoTargets } from '../index.js'
import { DplanService, workspaceDirectory } from '../src/service.js'
import { compatibleProtocolService } from './protocol-fixture.mjs'

async function temp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dplan-workspace-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function harness(ws, registry) {
  const agents = new Map()
  const created = []
  const executed = []
  const protocol = compatibleProtocolService()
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
    workspaceRegistry: registry,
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
      state: async ({ sessionId }) => agents.has(sessionId) ? { active: true, running: false, pendingInput: [] } : null,
    },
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
      if (name === 'workspaceRegistry') return registry
      if (name === 'dspecProtocol') return protocol
      if (name === 'dspecStatus') return provider
      return undefined
    },
    workingDirectory: { defaultDirectory: ws },
    logger: { warn() {} },
  }
  return { ctx, created, executed, protocol, agents, provider }
}

async function approvedPlan(ws, options = {}) {
  await createPlan(ws, { title: 'MVP' })
  let plan = await upsertFeature(ws, '001', {
    title: 'Вход',
    purpose: 'Войти в систему',
    scope: ['форма входа'],
    outOfScope: ['регистрация'],
    doneWhen: ['вход выполнен'],
  })
  const feature = plan.features[0]
  if (options.linked) {
    await mkdir(path.join(ws, 'context', 'spec', 'auth'), { recursive: true })
    await linkFeatureSpec(ws, '001', feature.id, { dir: 'context/spec/auth', sessionId: 'feat-1' }, { bump: false })
  }
  await markClarificationsReviewed(ws, '001')
  plan = await setApprovedRevision(ws, '001', (await loadPlan(ws, '001')).revision)
  return { plan, feature }
}

test('workspaceDirectory понимает оба формата записи реестра', () => {
  const registry = {
    environments: {
      mainDirectory: (id) => id === 'env-1' ? 'C:/work/env-1' : '',
    },
  }
  assert.equal(workspaceDirectory(registry, { path: 'C:/work/path' }), 'C:/work/path')
  assert.equal(workspaceDirectory(registry, { id: 'ws-1', defaultEnvironmentId: 'env-1' }), 'C:/work/env-1')
  assert.equal(workspaceDirectory(registry, { id: 'ws-2', defaultEnvironmentId: 'missing' }), '')
  assert.equal(workspaceDirectory(undefined, { path: 'C:/work/path' }), 'C:/work/path')
})

test('startFeature находит workspace без workspace.path и передаёт workspaceId', async (t) => {
  const ws = await temp(t)
  const registry = {
    list: () => [{ id: 'ws-1', defaultEnvironmentId: 'env-1' }],
    environments: { mainDirectory: (id) => id === 'env-1' ? ws : '' },
  }
  const { ctx, created, executed } = harness(ws, registry)
  const { plan } = await approvedPlan(ws)
  const service = new DplanService(ctx, { disableTimers: true })
  const result = await service.startFeature(ws, '001', plan.features[0].id)
  assert.equal(result.ok, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].workspaceId, 'ws-1')
  assert.equal(created[0].cwd, undefined)
  assert.match(executed[0], /^\/dspec new /u)
})

test('discoverAuto поднимает auto-план по workspace без path после рестарта сервера', async (t) => {
  const ws = await temp(t)
  const registry = {
    list: () => [{ id: 'ws-1', defaultEnvironmentId: 'env-1' }],
    environments: { mainDirectory: (id) => id === 'env-1' ? ws : '' },
  }
  const { ctx, executed, agents } = harness(ws, registry)
  const { feature } = await approvedPlan(ws, { linked: true })
  const agent = { id: 'feat-1', status: 'idle', session: { id: 'feat-1', header: { cwd: ws } } }
  agents.set('feat-1', agent)
  const service = new DplanService(ctx, { disableTimers: true })
  await service.auto(ws, '001', 'orch', { kind: 'standby' })
  assert.equal((await readAutoState(ws, 'docs/plan', await loadPlan(ws, '001'))).mode, 'auto')

  // «Рестарт»: новый экземпляр сервиса не помнит очередь тиков.
  const restarted = new DplanService(ctx, { disableTimers: true })
  const kicked = []
  const discoveryTarget = {
    config: restarted.config,
    kickAuto: (workspace, planId) => kicked.push({ workspace, planId }),
  }
  const found = await discoverAutoTargets(registry, discoveryTarget)
  assert.deepEqual(found, [{ workspace: ws, planId: '001' }])
  assert.deepEqual(kicked, [{ workspace: ws, planId: '001' }])

  // Тик после discovery продолжает работу без /dplan auto.
  await restarted.tickAuto(ws, '001')
  assert.deepEqual(executed, ['/dspec build'])
  const state = await readAutoState(ws, 'docs/plan', await loadPlan(ws, '001'))
  assert.equal(state.mode, 'auto')
  assert.equal(state.runs[feature.id].state, 'implementing')
  assert.equal((await readDecisions(ws, 'docs/plan', await loadPlan(ws, '001'))).length, 1)
})

test('auto-старт проходит preflight, создаёт одну сессию и не дублируется повторным тиком', async (t) => {
  const ws = await temp(t)
  const registry = {
    list: () => [{ path: ws }],
    environments: { mainDirectory: () => '' },
  }
  const { ctx, created, executed } = harness(ws, registry)
  const { feature } = await approvedPlan(ws)
  const service = new DplanService(ctx, { disableTimers: true })
  await service.auto(ws, '001', 'orch', { kind: 'count', count: 1 })
  await service.tickAuto(ws, '001')
  assert.equal(created.length, 1)
  assert.equal(executed.filter((line) => line.startsWith('/dspec new ')).length, 1)
  assert.match(executed[0], /^\/dspec new /u)
  await service.tickAuto(ws, '001')
  assert.equal(created.length, 1)
  assert.equal(executed.filter((line) => line.startsWith('/dspec new ')).length, 1)
  const plan = await loadPlan(ws, '001')
  const state = await readAutoState(ws, 'docs/plan', plan)
  assert.equal(state.pendingAction, null)
  assert.equal(state.runs[feature.id].state, 'implementing')
  assert.deepEqual(state.queue, [])
})
