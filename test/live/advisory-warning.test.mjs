import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createPlan,
  linkFeatureSpec,
  loadPlan,
  markClarificationsReviewed,
  setApprovedRevision,
  upsertFeature,
} from '../../src/roadmap.js'
import { DplanService } from '../../src/service.js'
import { compatibleProtocolService } from '../protocol-fixture.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const dspecRoot = process.env.DSPEC_ROOT || path.resolve(here, '..', '..', '..', 'dspec')
const statusModule = await import(pathToFileURL(path.join(dspecRoot, 'lib', 'status-service.js')).href)
const status = statusModule.createStatusService({})

const specText = [
  '# Functional Specification: Демо', '',
  '- **Topic:** Расходы',
  '- **Status:** Draft', '',
  '### FR-001 — Требование',
  '- [ ] AC-001 — When пользователь открывает отчёт, then виден итог.', '',
].join('\n')
const tasksText = [
  '- [ ] **Slice 1: отчёт [FR-001]**',
  '  - [ ] T-001 — проверить итог [Agent: reviewer]', '',
].join('\n')

test('live: реальный dspec project-warning проходит Γ1 через безопасный refresh', async (t) => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dplan-live-advisory-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const project = path.join(ws, 'PROJECT.md')
  const manifest = path.join(ws, 'package.json')
  await writeFile(project, '# PROJECT\n', 'utf8')
  await writeFile(manifest, '{"name":"demo"}\n', 'utf8')
  const old = new Date(Date.now() - 60000)
  await utimes(project, old, old)

  await createPlan(ws, { title: 'Spend', size: 'medium' })
  let plan = await upsertFeature(ws, '001', {
    title: 'Отчёт',
    purpose: 'Пользователь видит итог расходов',
    scope: ['итог'],
    outOfScope: ['экспорт'],
    doneWhen: ['итог виден'],
  })
  const feature = plan.features[0]
  const specDir = path.join(ws, 'context', 'spec', '001-auth')
  await mkdir(specDir, { recursive: true })
  await writeFile(path.join(specDir, 'functional-spec.md'), specText, 'utf8')
  await writeFile(path.join(specDir, 'tasks.md'), tasksText, 'utf8')
  await writeFile(path.join(specDir, 'technical-considerations.md'), '# tech\n', 'utf8')
  await linkFeatureSpec(ws, '001', feature.id, { dir: 'context/spec/001-auth', sessionId: 'feat-1' }, { bump: false })
  await markClarificationsReviewed(ws, '001')
  plan = await setApprovedRevision(ws, '001', (await loadPlan(ws, '001')).revision)

  const executed = []
  const agent = { id: 'feat-1', status: 'idle', session: { id: 'feat-1', header: { cwd: ws } } }
  const ctx = {
    agents: { get: (id) => id === 'feat-1' ? agent : undefined },
    sessionController: { state: async () => ({ active: true, running: false, pendingInput: [] }) },
    commands: {
      execute: async (_agent, line) => {
        executed.push(line)
        if (line === '/dspec project refresh') {
          const now = new Date()
          await writeFile(project, '# PROJECT\n\nСтек: Node.js\n', 'utf8')
          await utimes(project, now, now)
        }
        return { kind: 'success', text: 'ok' }
      },
    },
    get(name) {
      if (name === 'dspecStatus') return status
      if (name === 'dspecProtocol') return compatibleProtocolService()
      return undefined
    },
    workingDirectory: { defaultDirectory: ws },
    logger: { warn() {} },
  }
  const service = new DplanService(ctx, { disableTimers: true })
  const before = (await status.list(ws)).items[0]
  assert.equal(before.warnings.some((item) => item.code === 'project-behind' && item.blocking === false), true)
  assert.equal(before.gates.g1.ready, true)

  await service.auto(ws, '001', 'orch', { kind: 'standby' })
  await service.tickAuto(ws, '001')
  await service.tickAuto(ws, '001')
  assert.deepEqual(executed, ['/dspec project refresh', '/dspec build'])
  assert.equal((await status.list(ws)).items[0].warnings.some((item) => item.code === 'project-behind'), false)
})
