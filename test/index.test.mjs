import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { loadPlan } from '../src/roadmap.js'

async function workspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dplan-index-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('apply регистрирует /dplan, инструменты, секции промпта и guard', async (t) => {
  const ws = await workspace(t)
  const tools = new Map()
  const sections = []
  let command
  let guard
  const planMode = { active: false, set(_agent, active) { this.active = active }, get() { return { active: this.active } } }
  const agent = { id: 'sess-1', session: { id: 'sess-1', header: { cwd: ws } } }
  const ctx = {
    commands: { register(def) { command = def; return () => {} } },
    tools: {
      register(tool) { tools.set(tool.name, tool); return () => {} },
      guard(fn) { guard = fn; return () => {} },
    },
    systemPrompt: { section(def) { sections.push(def); return () => {} } },
    effect(fn) { fn(); },
    inject() {},
    on() {},
    get(name) {
      if (name === 'planMode') return planMode
      if (name === 'workspaceRegistry') return { list: () => [] }
      return undefined
    },
    planMode,
    agents: { get: (id) => id === 'sess-1' ? agent : undefined },
    sessionController: {
      prompt: async () => ({ accepted: true }),
      list: async () => ({ items: [], nextCursor: null }),
    },
    commandsService: null,
    workingDirectory: { defaultDirectory: ws },
    logger: { warn() {} },
  }
  apply(ctx, { disableTimers: true, planDir: 'docs/plan', specsDir: 'context/spec' })
  assert.equal(command.name, 'dplan')
  assert.equal(tools.size, 5)
  for (const name of ['dplan_roadmap', 'dplan_plan', 'dplan_start', 'dplan_auto', 'dplan_consult']) {
    assert.ok(tools.has(name), `нет инструмента ${name}`)
  }
  assert.equal(guard({ agent, name: 'write' }), undefined)
  const created = await command.handler({ agent, rawInput: ' new MVP', signal: new AbortController().signal })
  assert.equal(created.kind, 'success', created.text)
  assert.equal(planMode.active, true)
  assert.match(guard({ agent, name: 'write' }), /запрещён/u)
  assert.equal(guard({ agent, name: 'read' }), undefined)
  const planned = await loadPlan(ws, '001')
  assert.equal(planned.title, 'MVP')
  assert.ok(sections.some((section) => section.name === 'dsh-dplan:planning'))
  const planTool = tools.get('dplan_plan')
  const added = await planTool.execute({
    action: 'upsert_feature',
    title: 'Вход в систему',
    purpose: 'Пользователь входит по паролю',
    scope: ['форма входа'],
    doneWhen: ['успешный вход'],
  }, { agent, signal: new AbortController().signal })
  assert.match(added, /001-001-/u)
  const denied = await tools.get('dplan_start').execute({ featureId: '001-001' }, { agent })
  assert.match(denied, /не одобрен|не найдена/u)
})
