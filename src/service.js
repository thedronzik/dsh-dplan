import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import {
  approvalIsCurrent,
  bindSessionToPlan,
  clearSessionBinding,
  createPlan,
  loadPlan,
  listPlans,
  linkFeatureSpec,
  mutatePlan,
  planDirOf,
  planRootOf,
  readAutoState,
  writeAutoState,
  readDecisions,
  readEditorLock,
  readSessionBinding,
  releaseEditor,
  acquireEditor,
  resolveFeature,
  setApprovedRevision,
  syncViews,
  upsertFeature,
  upsertStage,
  updatePlanMeta,
  removeFeature,
  markEditorInactiveForSession,
  markClarificationsReviewed,
  planReadiness,
  recordDecision,
  setOpenQuestions,
  appendDecision,
  validatePlan,
} from './roadmap.js'
import { countStatuses, progressOf, statusLabel } from './status.js'
import {
  assertDspecCommand,
  coarseFromStage,
  composeDspecContinueCommand,
  composeDspecNewCommand,
  DSPEC_ACCEPT_COMMAND,
  DSPEC_BUILD_COMMAND,
  dspecCommandKind,
  hasDspecSessionPointer,
  isDirectory,
  markerFeatureIds,
  normalizeDspecStage,
  readSessionPointer,
  specIdFromDir,
  statusesForPlan,
  specsRootOf,
} from './dspec.js'
import { inspectDspecProtocol } from './dspec-protocol.js'
import { Autopilot, evaluateGate, recommendNext } from './autopilot.js'
import { ORCHESTRATION_POLICY, PLANNING_POLICY, planningGuardReason } from './planning.js'
import { PLAN_REVISION_BUDGET, planBudget } from './plan-budget.js'
import { operatorActionFor, operatorActionForStop, parkKindOf } from './gate-policy.js'
import { isTransportRetry, parseDspecGateCommand } from './auto-telemetry.js'
import { projectRefreshState, refreshKeyOf } from './project-refresh.js'
export { operatorActionFor, parkKindOf }
import { nowIso, readJson, readJsonStrict, relativeInside, safePart, writeJsonAtomic } from './util.js'
import { withFileLock, withLock } from './lock.js'

function resultInfo(result) {
  const value = result?.result ?? result
  const kind = value?.kind ?? result?.kind
  const text = value?.text ?? result?.text ?? ''
  return { kind, text: String(text), binding: value?.binding ?? result?.binding ?? null }
}

function planDigest(plan) {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex')
}

function protocolManualText(protocol) {
  return `${protocol.reason}. Автоматические действия dplan остановлены; работайте вручную в dspec.`
}

function sessionIdOf(agent) {
  return String(agent?.id ?? agent?.session?.id ?? agent?.session?.header?.id ?? '')
}

function managedMarkerPath(workspace, planDir, sessionId) {
  return path.join(planRootOf(workspace, planDir), '.dplan', 'managed', `${safePart(sessionId)}.json`)
}

function hasSessionBindingSync(workspace, planDir, sessionId) {
  if (!sessionId) return false
  const file = path.join(planRootOf(workspace, planDir), '.dplan', 'sessions', `${safePart(sessionId)}.json`)
  try {
    return Boolean(JSON.parse(readFileSync(file, 'utf8'))?.planId)
  } catch {
    return false
  }
}

function readManagedMarkerSync(workspace, planDir, sessionId) {
  if (!sessionId) return null
  try {
    return JSON.parse(readFileSync(managedMarkerPath(workspace, planDir, sessionId), 'utf8'))
  } catch {
    return null
  }
}

export function workspaceDirectory(registry, workspace) {
  if (typeof workspace?.path === 'string' && workspace.path !== '') return workspace.path
  const environmentId = workspace?.defaultEnvironmentId
  if (environmentId !== undefined && environmentId !== null && typeof registry?.environments?.mainDirectory === 'function') {
    try {
      const directory = registry.environments.mainDirectory(environmentId)
      if (typeof directory === 'string' && directory !== '') return directory
    } catch {
      // fall through to "unknown directory"
    }
  }
  return ''
}

function workspaceIdForDirectory(registry, directory) {
  if (typeof registry?.list !== 'function') return undefined
  const target = path.resolve(directory)
  for (const item of registry.list()) {
    const candidate = workspaceDirectory(registry, item)
    if (candidate !== '' && path.resolve(candidate) === target) return item.id
  }
  return undefined
}

export class DplanService {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = {
      planDir: config.planDir ?? 'docs/plan',
      specsDir: config.specsDir ?? 'context/spec',
      autoIntervalMs: config.autoIntervalMs ?? 30000,
      maxParallelFeatures: config.maxParallelFeatures === 2 ? 2 : 1,
      transportRetryThreshold: Math.max(1, Number(config.transportRetryThreshold) || 5),
      transportRetryWindowMs: Math.max(1000, Number(config.transportRetryWindowMs) || 120000),
      stageParkGraceMs: config.stageParkGraceMs === undefined ? 60000 : Math.max(0, Number(config.stageParkGraceMs) || 0),
      continueConfirmTimeoutMs: config.continueConfirmTimeoutMs ?? 2000,
      continueConfirmIntervalMs: config.continueConfirmIntervalMs ?? 100,
      ...config,
    }
    this.planningSessions = new Map()
    this.planningProgress = new Map()
    this.autoTargets = new Map()
    this.timers = new Map()
    this.autoInterval = null
    this.autoCommandInFlight = new Map()
    this.commandOrigins = new Map()
    this.manualCommandsCounted = new Set()
    this.autopilot = new Autopilot(this, this.config)
  }

  dispose() {
    if (this.autoInterval) clearInterval(this.autoInterval)
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  workspaceOf(agent) {
    const session = agent?.session
    const cwd = session?.header?.cwd ?? session?.header?.workspace ?? session?.header?.directory
    if (typeof cwd === 'string' && cwd !== '') return cwd
    try {
      if (session && this.ctx?.workingDirectory?.get) return this.ctx.workingDirectory.get(session)
    } catch {
      // fall through to default directory
    }
    return this.ctx?.workingDirectory?.defaultDirectory ?? process.cwd()
  }

  options() {
    return { planDir: this.config.planDir }
  }

  dspecProtocolState() {
    return inspectDspecProtocol(this.ctx)
  }

  isDspecSession(agent) {
    const sessionId = sessionIdOf(agent)
    if (!sessionId) return false
    return hasDspecSessionPointer(this.workspaceOf(agent), sessionId)
  }

  planningPrompt(agent) {
    if (this.isDspecSession(agent)) return ''
    return this.isManagedPlanning(agent) ? PLANNING_POLICY : ''
  }

  async runDspecCommand(agent, line, expectedKind, signal) {
    assertDspecCommand(line, expectedKind)
    if (!this.ctx?.commands || typeof this.ctx.commands.execute !== 'function') {
      return { ok: false, text: 'commands.execute недоступен' }
    }
    const key = this.commandKey(sessionIdOf(agent), line)
    this.autoCommandInFlight.set(key, (this.autoCommandInFlight.get(key) ?? 0) + 1)
    try {
      const result = await this.ctx.commands.execute(
        agent,
        line,
        [],
        signal ?? new AbortController().signal,
      )
      const info = resultInfo(result)
      return { ok: info.kind !== 'error', text: info.text || (info.kind === 'error' ? 'ошибка команды' : ''), binding: info.binding }
    } catch (error) {
      return { ok: false, text: error?.message ?? String(error) }
    } finally {
      const left = (this.autoCommandInFlight.get(key) ?? 1) - 1
      if (left > 0) this.autoCommandInFlight.set(key, left)
      else this.autoCommandInFlight.delete(key)
    }
  }

  commandKey(sessionId, line) {
    return `${sessionId}\u0000dspec\u0000${String(line ?? '').replace(/^\/dspec\s+/u, '').trim()}`
  }

  async readBoundPlan(workspace, sessionId, options = {}) {
    const binding = await readSessionBinding(workspace, sessionId, { planDir: options.planDir ?? this.config.planDir })
    if (!binding) return null
    return loadPlan(workspace, binding.planId, { planDir: options.planDir ?? this.config.planDir })
  }

  async bindPlan(workspace, planId, sessionId, options = {}) {
    return bindSessionToPlan(workspace, planId, sessionId, { planDir: options.planDir ?? this.config.planDir })
  }

  async startPlanning(agent, workspace, plan, topic = '', options = {}) {
    const sessionId = sessionIdOf(agent)
    const planDir = options.planDir ?? this.config.planDir
    let acquired
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await readEditorLock(workspace, planDir, plan)
      if (current?.active === true && current.sessionId && current.sessionId !== sessionId) {
        const live = this.ctx?.agents?.get?.(current.sessionId)
        const state = live ? this.ctx?.get?.('planMode')?.get?.(live) : undefined
        const active = state?.active === true || state?.pending === true
        if (active) throw new Error(`план уже редактируется в сессии ${current.sessionId}`)
      }
      acquired = await acquireEditor(workspace, planDir, plan, sessionId, {
        force: true,
        expectedGeneration: current?.generation ?? 0,
      })
      if (acquired.ok || !acquired.retry) break
    }
    if (!acquired?.ok) {
      throw new Error(acquired?.current?.sessionId
        ? `план уже редактируется в сессии ${acquired.current.sessionId}`
        : 'не удалось захватить редакторство плана; повторите команду')
    }
    await bindSessionToPlan(workspace, plan.id, sessionId, { planDir })
    const planMode = this.ctx?.get?.('planMode') ?? this.ctx?.planMode
    try {
      if (planMode?.set) planMode.set(agent, true)
    } catch (error) {
      await releaseEditor(workspace, planDir, plan, sessionId)
      throw error
    }
    this.planningSessions.set(sessionId, { workspace, planId: plan.id, planDir })
    this.planningProgress.set(sessionId, {
      mutationsSinceRequirement: 0,
      contentEdits: 0,
      lastValidatedRevision: null,
      lastValidatedDigest: '',
    })
    const marker = managedMarkerPath(workspace, planDir, sessionId)
    await mkdir(path.dirname(marker), { recursive: true })
    await writeJsonAtomic(marker, { sessionId, planId: plan.id, workspace, planDir, startedAt: nowIso() })
    let topicWarning = ''
    if (topic.trim() !== '') {
      if (this.isDspecSession(agent)) {
        topicWarning = ' Тема не отправлена автоматически в dspec-сессию; откройте новый чат для планирования dplan.'
      } else {
        try {
          const controller = this.ctx?.get?.('sessionController') ?? this.ctx?.sessionController
          if (!controller?.prompt) throw new Error('sessionController.prompt недоступен')
          await controller.prompt({
            requestId: `dplan-${randomUUID()}`,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: topic.trim() }],
          }, new AbortController().signal)
        } catch (error) {
          topicWarning = ` Тема не отправлена автоматически (${error.message}); напишите её следующим сообщением.`
        }
      }
    }
    return { ok: true, text: `Планирование dsh-dplan включено для плана ${plan.id}-${plan.slug}.${topicWarning}` }
  }

  async leavePlanning(agent, workspace, planId, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    const sessionId = sessionIdOf(agent)
    const planMode = this.ctx?.get?.('planMode') ?? this.ctx?.planMode
    try {
      if (planMode?.set) planMode.set(agent, false)
    } catch {
      // mode service may be gone during teardown
    }
    this.planningSessions.delete(sessionId)
    this.planningProgress.delete(sessionId)
    await rm(managedMarkerPath(workspace, planDir, sessionId), { force: true }).catch(() => {})
    if (planId) {
      try {
        const plan = await loadPlan(workspace, planId, { planDir })
        await releaseEditor(workspace, planDir, plan, sessionId)
      } catch {
        // plan may no longer exist
      }
    }
    return { ok: true, text: 'Планирование dsh-dplan выключено. План не одобрен.' }
  }

  async handlePlanModeInactive(sessionId, workspace, options = {}) {
    const record = this.planningSessions.get(sessionId)
    this.planningSessions.delete(sessionId)
    this.planningProgress.delete(sessionId)
    const planDir = record?.planDir ?? options.planDir ?? this.config.planDir
    if (workspace) {
      await rm(managedMarkerPath(workspace, planDir, sessionId), { force: true }).catch(() => {})
    }
    if (record) {
      try {
        const plan = await loadPlan(record.workspace, record.planId, { planDir: record.planDir })
        await releaseEditor(record.workspace, record.planDir, plan, sessionId)
      } catch {
        // best effort cleanup
      }
    } else if (workspace) {
      await markEditorInactiveForSession(workspace, planDir, sessionId)
    }
  }

  isManagedPlanning(agent) {
    const sessionId = sessionIdOf(agent)
    const record = this.planningSessions.get(sessionId)
    const workspace = this.workspaceOf(agent)
    const marker = record ?? readManagedMarkerSync(workspace, this.config.planDir, sessionId)
    if (!marker) return false
    const planMode = this.ctx?.get?.('planMode') ?? this.ctx?.planMode
    let active = true
    try {
      const state = planMode?.get?.(agent)
      if (state && typeof state === 'object') active = state.active === true || state.pending === true
    } catch {
      active = false
    }
    if (!active) {
      this.planningSessions.delete(sessionId)
      const planDir = record?.planDir ?? this.config.planDir
      rm(managedMarkerPath(workspace, planDir, sessionId), { force: true }).catch(() => {})
      return false
    }
    return true
  }

  managedRecordOf(agent) {
    const sessionId = sessionIdOf(agent)
    const record = this.planningSessions.get(sessionId)
    if (record) return record
    if (!agent) return null
    const workspace = this.workspaceOf(agent)
    const marker = readManagedMarkerSync(workspace, this.config.planDir, sessionId)
    if (!marker?.planId) return null
    return {
      workspace,
      planId: String(marker.planId),
      planDir: typeof marker.planDir === 'string' ? marker.planDir : this.config.planDir,
    }
  }

  guardTool(exec) {
    const agent = exec?.agent
    if (!agent || !this.isManagedPlanning(agent)) return undefined
    const name = exec?.name ?? exec?.definition?.name ?? ''
    if (name === 'exit_plan_mode') {
      const readiness = this.planReadinessSync(agent)
      if (!readiness.ok) return `dsh-dplan: план не готов к Approve — ${readiness.error}`
    }
    return planningGuardReason(name)
  }

  planReadinessSync(agent) {
    const record = this.managedRecordOf(agent)
    if (!record) return { ok: false, error: 'не найдено активное редакторство плана' }
    try {
      const root = planRootOf(record.workspace, record.planDir)
      const registry = JSON.parse(readFileSync(path.join(root, 'plans.json'), 'utf8'))
      const entry = registry.plans?.find((item) => item.id === record.planId)
      if (!entry) return { ok: false, error: `план ${record.planId} не найден в реестре` }
      const plan = JSON.parse(readFileSync(path.join(root, entry.dir, 'plan.json'), 'utf8'))
      validatePlan(plan)
      const readiness = planReadiness(plan)
      if (readiness.ok) return { ok: true }
      return { ok: false, error: readiness.errors.slice(0, 4).map((item) => item.message).join('; ') }
    } catch (error) {
      return { ok: false, error: `не удалось проверить готовность плана: ${error.message ?? String(error)}` }
    }
  }

  orchestrationPrompt(agent) {
    if (!agent || this.isManagedPlanning(agent)) return ''
    if (this.isDspecSession(agent)) return ''
    const sessionId = sessionIdOf(agent)
    if (!sessionId) return ''
    const workspace = this.workspaceOf(agent)
    const planDir = this.config.planDir
    try {
      if (!hasSessionBindingSync(workspace, planDir, sessionId)) return ''
      return this.promptHints?.get(sessionId) ?? ORCHESTRATION_POLICY
    } catch {
      return ''
    }
  }

  async onToolResult(exec, result) {
    const agent = exec?.agent
    if (!agent) return
    const sessionId = sessionIdOf(agent)
    const record = this.managedRecordOf(agent)
    if (!record) return
    const name = exec?.name ?? exec?.definition?.name ?? ''
    if (name !== 'exit_plan_mode') return
    const value = result?.value ?? result?.canonicalValue ?? result?.result?.value
    const text = Array.isArray(result?.content)
      ? result.content.map((item) => item?.text ?? '').join(' ')
      : String(result?.text ?? '')
    const approved = value?.approved === true || /plan approved/iu.test(text)
    if (!approved) return
    try {
      const plan = await loadPlan(record.workspace, record.planId, { planDir: record.planDir })
      if (plan.revision > 0) await setApprovedRevision(record.workspace, record.planId, plan.revision, { planDir: record.planDir })
    } catch (error) {
      // The review window may have shown Approve, so make the refusal visible.
      this.ctx?.logger?.warn?.('dsh-dplan: Approve не записан: %s', error?.message ?? String(error))
    }
  }

  async applyLinkCorrections(workspace, plan, links, options = {}) {
    if (!links || links.length === 0) return plan
    const planDir = options.planDir ?? this.config.planDir
    const byId = new Map(links.map((link) => [link.featureId, link.dir]))
    await mutatePlan(workspace, plan.id, (current) => {
      for (const feature of current.features) {
        if (byId.has(feature.id) && feature.spec) feature.spec.dir = byId.get(feature.id)
      }
      return current
    }, { planDir, bump: false })
    return loadPlan(workspace, plan.id, { planDir })
  }

  async statusesDetailed(workspace, planId, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    let plan = await loadPlan(workspace, planId, { planDir })
    let provider = null
    try {
      provider = this.ctx?.get?.('dspecStatus') ?? null
    } catch {
      provider = null
    }
    let raw = await statusesForPlan(workspace, plan, {
      specsDir: this.config.specsDir,
      provider,
    })
    if (raw.links.length > 0) {
      plan = await this.applyLinkCorrections(workspace, plan, raw.links, { planDir })
      raw = await statusesForPlan(workspace, plan, { specsDir: this.config.specsDir, provider })
    }
    const counts = countStatuses(plan, raw.statuses)
    return {
      plan,
      statuses: raw.statuses,
      links: raw.links,
      progress: progressOf(plan, raw.statuses),
      counts,
      provider,
      providerUsed: raw.providerUsed,
      planDir,
    }
  }

  async statuses(workspace, planId, options = {}) {
    return (await this.statusesDetailed(workspace, planId, options)).statuses
  }

  async sync(workspace, planId, options = {}) {
    const info = await this.statusesDetailed(workspace, planId, options)
    const decisions = await readDecisions(workspace, info.planDir, info.plan)
    const result = await syncViews(workspace, info.plan, info.statuses, decisions, {
      planDir: info.planDir,
      force: options.force === true,
    })
    return { ...result, info }
  }

  async assertSpecAvailable(workspace, planId, rel, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    const plans = await listPlans(workspace, { planDir })
    for (const entry of plans) {
      if (entry.id === planId || !entry.plan) continue
      for (const feature of entry.plan.features) {
        if (feature.spec?.dir?.replaceAll('\\', '/') === rel) {
          throw new Error(`спека ${rel} уже привязана к ${feature.id} в плане ${entry.id}`)
        }
      }
    }
  }

  async createPlanForSession(agent, workspace, title, options = {}) {
    const sessionId = sessionIdOf(agent)
    const plan = await createPlan(workspace, {
      planDir: options.planDir ?? this.config.planDir,
      title: title || 'Новый план',
      summary: '',
      sessionId,
    })
    return plan
  }

  async entryForSession(agent, workspace, args = '', options = {}) {
    const sessionId = sessionIdOf(agent)
    const planDir = options.planDir ?? this.config.planDir
    const topic = args.trim()
    if (topic.toLowerCase() === 'off') {
      const bound = await this.readBoundPlan(workspace, sessionId, { planDir })
      return this.leavePlanning(agent, workspace, bound?.id, { planDir })
    }
    let plan = await this.readBoundPlan(workspace, sessionId, { planDir })
    if (!plan) {
      const plans = await listPlans(workspace, { planDir })
      if (plans.length === 0) {
        plan = await this.createPlanForSession(agent, workspace, topic || 'Новый план', { planDir })
      } else if (plans.length === 1) {
        plan = await loadPlan(workspace, plans[0].id, { planDir })
        await bindSessionToPlan(workspace, plan.id, sessionId, { planDir })
      } else {
        return {
          ok: false,
          text: `В workspace несколько планов: ${plans.map((p) => `${p.id}-${p.slug}`).join(', ')}. Сначала /dplan switch <PPP|slug> или /dplan new.`,
        }
      }
    }
    const result = await this.startPlanning(agent, workspace, plan, topic, { planDir })
    this.promptHints?.set(sessionId, ORCHESTRATION_POLICY)
    return result
  }

  async switchPlan(agent, workspace, ref, options = {}) {
    const sessionId = sessionIdOf(agent)
    const planDir = options.planDir ?? this.config.planDir
    const current = await this.readBoundPlan(workspace, sessionId, { planDir })
    if (current) {
      if (this.isManagedPlanning(agent)) return { ok: false, text: 'Сначала выйдите из планирования: /dplan off' }
      const auto = await readAutoState(workspace, planDir, current)
      if (auto.mode === 'auto') return { ok: false, text: 'Сначала выключите авторежим: /dplan manual' }
    }
    const plan = await loadPlan(workspace, ref, { planDir })
    await bindSessionToPlan(workspace, plan.id, sessionId, { planDir })
    return { ok: true, text: `Сессия переключена на план ${plan.id}-${plan.slug} — ${plan.title}.` }
  }

  async detachPlan(agent, workspace, options = {}) {
    const sessionId = sessionIdOf(agent)
    const planDir = options.planDir ?? this.config.planDir
    const current = await this.readBoundPlan(workspace, sessionId, { planDir })
    if (current) {
      if (this.isManagedPlanning(agent)) return { ok: false, text: 'Сначала выйдите из планирования: /dplan off' }
      const auto = await readAutoState(workspace, planDir, current)
      if (auto.mode === 'auto') return { ok: false, text: 'Сначала выключите авторежим: /dplan manual' }
    }
    await clearSessionBinding(workspace, sessionId, { planDir })
    this.promptHints?.delete(sessionId)
    return { ok: true, text: 'Сессия отвязана от плана; чип dsh-dplan скрыт.' }
  }

  async listPlansText(workspace, sessionId, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    const plans = await listPlans(workspace, { planDir })
    if (plans.length === 0) return 'Планов пока нет. Создайте: /dplan new <тема>.'
    const binding = await readSessionBinding(workspace, sessionId, { planDir })
    const lines = ['Планы workspace:']
    for (const entry of plans) {
      if (entry.error) {
        lines.push(`- ${entry.id}-${entry.slug}: ошибка чтения (${entry.error})`)
        continue
      }
      const info = await this.statusesDetailed(workspace, entry.id, { planDir })
      const auto = await readAutoState(workspace, planDir, info.plan)
      const mark = binding?.planId === entry.id ? ' ← текущий' : ''
      lines.push(`- ${info.plan.id}-${info.plan.slug} — ${info.plan.title} · ${info.progress.done}/${info.progress.total} (${info.progress.percent ?? '—'}%) · ${auto.mode === 'auto' ? 'авто' : 'ручно'}${mark}`)
    }
    return lines.join('\n')
  }

  async statusText(workspace, planId, sessionId, options = {}) {
    const info = await this.statusesDetailed(workspace, planId, options)
    const auto = await readAutoState(workspace, info.planDir, info.plan)
    const lines = [
      `План ${info.plan.id}-${info.plan.slug} — ${info.plan.title}`,
      `Одобрение: ${approvalIsCurrent(info.plan) ? `ревизия ${info.plan.approvedRevision}` : 'не одобрено или устарело'} (текущая ревизия ${info.plan.revision})`,
      `Режим: ${auto.mode === 'auto' ? 'авто' : 'ручной'} · очередь: ${auto.queue.length} · ждут человека: ${Object.values(auto.runs).filter((r) => r?.state === 'waiting_human').length} · ошибок: ${Object.values(auto.runs).filter((r) => r?.state === 'error').length}${auto.stopReason ? ` · остановка: ${auto.stopReason}` : ''}${auto.pausedReason ? ` · причина: ${auto.pausedReason}` : ''}`,
      `Гейты: авто — build ${auto.gates?.auto?.build ?? 0}, accept ${auto.gates?.auto?.accept ?? 0}`,
      `Ручные команды: Γ1 ${auto.gates?.manual?.g1 ?? 0}, Γ2 ${auto.gates?.manual?.g2 ?? 0}`,
      `Парковки: всего ${auto.parks?.total ?? 0}; Γ1 ${auto.gates?.parks?.g1 ?? 0}, Γ2 ${auto.gates?.parks?.g2 ?? 0}${Object.keys(auto.parks?.byKind ?? {}).length > 0 ? `; по видам: ${Object.entries(auto.parks.byKind).map(([kind, count]) => `${kind} ${count}`).join(', ')}` : ''}`,
      `DSH TRANSPORT-ретраи: ${auto.transport?.total ?? 0} (это не plugin-retry dspec)`,
      `Параллельность: ${this.config.maxParallelFeatures} (${this.config.maxParallelFeatures === 2 ? 'speed-first' : 'cost-first'})`,
      `Прогресс: ${info.progress.done}/${info.progress.total}${info.progress.percent === null ? '' : ` (${info.progress.percent}%)`}`,
      '',
    ]
    const advisories = []
    for (const feature of info.plan.features) {
      const raw = info.statuses[feature.id]?.raw
      if (!raw) continue
      const exact = raw
      const key = refreshKeyOf(exact)
      const handled = key ? (await projectRefreshState(workspace, info.planDir, key))?.state === 'ok' : false
      for (const item of evaluateGate(exact, normalizeDspecStage(exact.stage)).advisories) {
        advisories.push(`- ${feature.id}: ${item.message}${item.code ? ` [${item.code}]` : ''} — не блокирует${handled ? '; refresh уже выполнен для этой версии проекта' : `; при необходимости: ${item.action || '/dspec project refresh'}`}`)
      }
    }
    if (advisories.length > 0) lines.push('', 'Advisory-предупреждения (не требуют остановки auto):', ...advisories)
    for (const stage of [...info.plan.stages].sort((a, b) => a.order - b.order)) {
      lines.push(`## ${stage.title}`)
      const features = info.plan.features.filter((f) => f.stageId === stage.id).sort((a, b) => a.order - b.order)
      if (features.length === 0) lines.push('  (нет фич)')
      for (const feature of features) {
        const status = info.statuses[feature.id]
        const suffix = feature.spec ? ` → ${feature.spec.dir}${feature.spec.sessionId ? ` [${feature.spec.sessionId}]` : ''}` : ''
        lines.push(`- [${statusLabel(status?.key ?? 'new')}] ${feature.id} — ${feature.title}${suffix}${status?.reason ? ` (${status.reason})` : ''}`)
      }
      lines.push('')
    }
    const rec = recommendNext(info.plan, info.statuses)
    if (rec.feature) {
      const action = rec.feature.spec
        ? `/dplan continue ${rec.feature.id}`
        : `/dplan start ${rec.feature.id}`
      lines.push(`Рекомендация: ${action} — ${rec.feature.title} (${rec.reason}).`)
    }
    else lines.push(`Рекомендация: ${rec.reason}.`)
    const waiting = Object.entries(auto.runs).filter(([, run]) => run?.state === 'waiting_human' || run?.state === 'error')
    if (waiting.length > 0) {
      lines.push('', 'Ожидают человека или требуют внимания:')
      for (const [id, run] of waiting) {
        lines.push(`- ${id} [${run.state}${run.parkCode ? `/${run.parkCode}` : ''}${parkKindOf(run) ? `, ${parkKindOf(run)}` : ''}]: ${run.parkedReason || 'нужно решение'}`)
        lines.push(`  Требуется: ${operatorActionFor(run, id)}`)
      }
    }
    if (auto.queue.length > 0) lines.push('', `Очередь новых запусков: ${auto.queue.join(', ')}`)
    if (auto.stopReason) {
      const action = operatorActionForStop(auto.stopReason)
      if (action) lines.push('', `Остановка: ${auto.stopReason}${auto.pausedReason ? ` — ${auto.pausedReason}` : ''}`, `Требуется: ${action}`)
    }
    return lines.join('\n')
  }

  async reportText(workspace, planId, options = {}) {
    const info = await this.statusesDetailed(workspace, planId, options)
    const decisions = await readDecisions(workspace, info.planDir, info.plan)
    const status = await this.statusText(workspace, planId, '', options)
    const counts = info.counts
    const lines = [status, '', '## Сводка', '']
    for (const key of ['new', 'planned', 'in_progress', 'done', 'unknown']) {
      if (counts[key] > 0) lines.push(`- ${statusLabel(key)}: ${counts[key]}`)
    }
    lines.push('', '## Последние решения', '')
    if (decisions.length === 0) lines.push('_Решений пока нет._')
    else for (const item of decisions.slice(-10)) lines.push(`- ${item.time} · ${item.featureId ?? 'план'} · ${item.decision ?? '—'}${item.rationale ? ` — ${item.rationale}` : ''}`)
    return lines.join('\n')
  }

  async enterPlanModeFromInvocation(agent, args = '', options = {}) {
    const workspace = this.workspaceOf(agent)
    return this.entryForSession(agent, workspace, args, options)
  }

  async resolvePlanForSession(workspace, sessionId, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    return this.readBoundPlan(workspace, sessionId, { planDir })
  }

  async resolvePlanForContinue(workspace, featureRef, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    const plans = await listPlans(workspace, { planDir })
    const matches = []
    for (const entry of plans) {
      if (entry.error) continue
      try {
        const plan = await loadPlan(workspace, entry.id, { planDir })
        matches.push({ plan, feature: resolveFeature(plan, featureRef) })
      } catch {
        // Another plan may still contain this feature ID.
      }
    }
    if (matches.length === 0) return { ok: false, text: `Фича ${featureRef} не найдена ни в одном плане workspace.` }
    if (matches.length > 1) {
      return {
        ok: false,
        text: `Фича ${featureRef} неоднозначна: ${matches.map((item) => `${item.plan.id}-${item.plan.slug}`).join(', ')}. Сначала /dplan switch <PPP|slug>.`,
      }
    }
    const plan = matches[0].plan
    return { ok: true, plan }
  }

  async startNext(workspace, planId, options = {}) {
    const info = await this.statusesDetailed(workspace, planId, options)
    if (!approvalIsCurrent(info.plan)) return { ok: false, text: 'План не одобрен в текущей ревизии — Approve через /dplan.' }
    for (const feature of [...info.plan.features].sort((a, b) => a.order - b.order)) {
      const status = info.statuses[feature.id]?.key ?? 'new'
      if (status === 'done' || feature.spec) continue
      const depsDone = feature.dependencies.every((dep) => info.statuses[dep]?.key === 'done')
      if (!depsDone) continue
      return this.startFeature(workspace, planId, feature.id, options)
    }
    return { ok: false, text: 'Нет допустимой незапущенной фичи: все завершены, уже запущены или зависят от незавершённых.' }
  }

  async launchFeatureLocked(workspace, planId, featureRef, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    let plan = await loadPlan(workspace, planId, { planDir })
    const feature = resolveFeature(plan, featureRef)
    if (!approvalIsCurrent(plan)) return { ok: false, text: 'План не одобрен в текущей ревизии — сначала Approve через /dplan.' }
    if (feature.spec) {
      return { ok: true, already: true, sessionId: feature.spec.sessionId, specDir: feature.spec.dir, featureId: feature.id, text: `Фича ${feature.id} уже привязана к спеке ${feature.spec.dir}. Продолжить её в новом чистом чате: /dplan continue ${feature.id}.` }
    }
    const protocol = inspectDspecProtocol(this.ctx)
    if (!protocol.ok) return { ok: false, manual: true, text: protocolManualText(protocol) }
    const info = await this.statusesDetailed(workspace, plan.id, { planDir })
    const missing = feature.dependencies.filter((dep) => info.statuses[dep]?.key !== 'done')
    if (missing.length > 0) return { ok: false, text: `Нельзя запустить ${feature.id}: не завершены зависимости ${missing.join(', ')}.` }
    const ctx = this.ctx
    if (!ctx?.sessionController || !ctx?.commands || !ctx?.agents) {
      return { ok: false, text: 'Запуск недоступен: в Host не найдены sessionController/commands/agents.' }
    }
    const launchesFile = path.join(planDirOf(workspace, planDir, plan), '.dplan', 'launches.json')
    const launches = await readJsonStrict(launchesFile, {})
    let launch = launches[feature.id]
    const reusableLaunch = launch?.sessionId && launch.kind !== 'continue' && launch.state !== 'linked'
    if (!reusableLaunch) {
      launch = { sessionId: `session-${randomUUID()}`, kind: 'new', state: 'created', createdAt: nowIso() }
      launches[feature.id] = launch
      await writeJsonAtomic(launchesFile, launches)
    }
    const sessionId = launch.sessionId
    let pointer = await readSessionPointer(workspace, sessionId)
    let agent = ctx.agents.get?.(sessionId)
    let commandErrorText = ''
    let protocolFailure = null

    if (!pointer?.spec) {
      const run = async () => {
        const live = inspectDspecProtocol(this.ctx)
        if (!live.ok) {
          protocolFailure = live
          commandErrorText = protocolManualText(live)
          return
        }
        if (!agent) {
          const controller = ctx.sessionController
          const request = { sessionId }
          const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
          const workspaceId = workspaceIdForDirectory(registry, workspace)
          if (workspaceId !== undefined) request.workspaceId = workspaceId
          else request.cwd = workspace
          try {
            await controller.create(request)
          } catch (error) {
            const resolved = await controller.resolveAgent(sessionId).catch(() => null)
            if (!resolved || resolved.error) throw error
          }
          const resolved = await controller.resolveAgent(sessionId)
          if (resolved?.error) throw new Error(resolved.error.message ?? String(resolved.error))
          agent = resolved.agent
        }
        try {
          await ctx.sessionController.rename?.({ sessionId, title: `${feature.id} — ${feature.title}` })
        } catch {
          // renaming is cosmetic
        }
        pointer = await readSessionPointer(workspace, sessionId)
        if (pointer?.spec) return
        const liveBeforeCommand = inspectDspecProtocol(this.ctx)
        if (!liveBeforeCommand.ok) {
          protocolFailure = liveBeforeCommand
          commandErrorText = protocolManualText(liveBeforeCommand)
          return
        }
        const result = await this.runDspecCommand(
          agent,
          composeDspecNewCommand(plan, feature),
          'new',
          options.signal ?? new AbortController().signal,
        )
        if (!result.ok) commandErrorText = result.text || 'команда /dspec new вернула ошибку'
      }
      try {
        if (typeof ctx.agents.withoutInitiator === 'function') await ctx.agents.withoutInitiator(run)
        else await run()
      } catch (error) {
        return { ok: false, text: `Не удалось создать сессию/выполнить /dspec new: ${error.message}`, sessionId }
      }
      pointer = await readSessionPointer(workspace, sessionId)
      if (!pointer?.spec) {
        return {
          ok: false,
          manual: Boolean(protocolFailure),
          text: commandErrorText || 'Сессия создана, но dspec не записал активную спеку. Повторите запуск; сессия будет использована повторно.',
          ...(protocolFailure ? {} : { sessionId }),
        }
      }
    }

    try {
      const specRoot = specsRootOf(workspace, this.config.specsDir)
      const specPath = path.resolve(specRoot, pointer.spec)
      const rel = relativeInside(specRoot, specPath)
      if (!rel) throw new Error('dspec вернул путь спеки вне каталога спек')
      const workspaceRel = relativeInside(workspace, specPath)
      if (!workspaceRel) throw new Error('не удалось вычислить путь спеки относительно workspace')
      await this.assertSpecAvailable(workspace, plan.id, workspaceRel, { planDir })
      plan = await mutatePlan(workspace, plan.id, (current) => {
        const item = current.features.find((candidate) => candidate.id === feature.id)
        if (!item) throw new Error('фича исчезла из плана во время запуска')
        if (item.spec) return current
        for (const other of current.features) {
          if (other.id !== item.id && other.spec?.dir === workspaceRel) throw new Error(`спека ${workspaceRel} уже привязана к ${other.id}`)
        }
        item.spec = { dir: workspaceRel, sessionId, linkedAt: nowIso() }
        return current
      }, { planDir, bump: false })
      launch.state = 'linked'
      launch.specDir = workspaceRel
      launch.linkedAt = nowIso()
      launches[feature.id] = launch
      await writeJsonAtomic(launchesFile, launches)
      await this.sync(workspace, plan.id, { planDir }).catch(() => {})
      return {
        ok: true,
        already: false,
        sessionId,
        specDir: workspaceRel,
        featureId: feature.id,
        text: `Фича ${feature.id} запущена в независимой сессии ${sessionId}; спека ${workspaceRel}.`,
      }
    } catch (error) {
      return { ok: false, text: `Спека создана, но привязка не сохранена: ${error.message}`, sessionId }
    }
  }

  async startFeature(workspace, planId, featureRef, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    const plan = await loadPlan(workspace, planId, { planDir })
    const canonicalId = resolveFeature(plan, featureRef).id
    const planDirAbs = planDirOf(workspace, planDir, plan)
    return withLock(`launch:${path.resolve(workspace)}:${planDir}:${planId}`, () =>
      withFileLock(path.join(planDirAbs, '.dplan', 'locks', 'launch'), () =>
        this.launchFeatureLocked(workspace, planId, canonicalId, options)))
  }

  pointerTargetsSpec(workspace, pointer, specDir) {
    if (!pointer?.spec) return false
    const root = specsRootOf(workspace, this.config.specsDir)
    return path.resolve(root, String(pointer.spec)) === path.resolve(workspace, specDir)
  }

  async waitForSessionSpec(workspace, sessionId, specDir) {
    const timeout = Math.max(0, Number(this.config.continueConfirmTimeoutMs) || 0)
    const interval = Math.max(10, Number(this.config.continueConfirmIntervalMs) || 100)
    const deadline = Date.now() + timeout
    while (true) {
      const pointer = await readSessionPointer(workspace, sessionId)
      if (this.pointerTargetsSpec(workspace, pointer, specDir)) return pointer
      if (Date.now() >= deadline) return pointer
      await new Promise((resolve) => setTimeout(resolve, Math.min(interval, Math.max(1, deadline - Date.now()))))
    }
  }

  async ensureDspecAgent(workspace, sessionId) {
    const ctx = this.ctx
    if (!ctx?.sessionController || !ctx?.commands || !ctx?.agents) {
      throw new Error('в Host не найдены sessionController/commands/agents')
    }
    let agent = ctx.agents.get?.(sessionId)
    if (agent) return agent
    const controller = ctx.sessionController
    const request = { sessionId }
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
    const workspaceId = workspaceIdForDirectory(registry, workspace)
    if (workspaceId !== undefined) request.workspaceId = workspaceId
    else request.cwd = workspace
    try {
      await controller.create(request)
    } catch (error) {
      const resolved = await controller.resolveAgent(sessionId).catch(() => null)
      if (!resolved || resolved.error) throw error
    }
    const resolved = await controller.resolveAgent(sessionId)
    if (resolved?.error) throw new Error(resolved.error.message ?? String(resolved.error))
    agent = resolved.agent
    if (!agent) throw new Error('Host не вернул сессию после создания')
    return agent
  }

  async continueFeature(workspace, planId, featureRef, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    const plan = await loadPlan(workspace, planId, { planDir })
    const canonicalId = resolveFeature(plan, featureRef).id
    const planDirAbs = planDirOf(workspace, planDir, plan)
    return withLock(`launch:${path.resolve(workspace)}:${planDir}:${planId}`, () =>
      withFileLock(path.join(planDirAbs, '.dplan', 'locks', 'launch'), () =>
        this.continueFeatureLocked(workspace, planId, canonicalId, options)))
  }

  async continueFeatureLocked(workspace, planId, featureRef, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    let plan = await loadPlan(workspace, planId, { planDir })
    let feature = resolveFeature(plan, featureRef)
    if (!feature.spec?.dir) {
      return { ok: false, text: `Фича ${feature.id} ещё не привязана к спеке; новую работу запускайте через /dplan start ${feature.id}.` }
    }
    const protocol = inspectDspecProtocol(this.ctx)
    if (!protocol.ok) return { ok: false, manual: true, text: protocolManualText(protocol) }
    if (!approvalIsCurrent(plan)) {
      return { ok: false, text: 'План не одобрен в текущей ревизии — сначала Approve через /dplan.' }
    }
    const info = await this.statusesDetailed(workspace, plan.id, { planDir })
    if (info.statuses[feature.id]?.key === 'done') {
      return { ok: false, text: `Спека ${feature.id} уже завершена; новая работа начинается через /dspec new в новом чате.` }
    }
    if (!options.auto) {
      let auto
      try {
        auto = await readAutoState(workspace, planDir, plan)
      } catch (error) {
        return { ok: false, text: `Не удалось проверить режим плана: ${error.message}` }
      }
      const currentSession = await this.featureSessionState(workspace, feature, { planDir })
      if (auto.mode === 'auto' && !currentSession?.unreadable) {
        return { ok: false, text: 'Сначала выключите авторежим: /dplan manual. Продолжение откроет новый чистый чат.' }
      }
      if (currentSession?.running) {
        return { ok: false, text: 'Текущая сессия фичи ещё выполняет ход; дождитесь завершения перед продолжением в новом чате.' }
      }
    }
    const specRoot = specsRootOf(workspace, this.config.specsDir)
    const specPath = path.resolve(workspace, feature.spec.dir)
    if (!relativeInside(specRoot, specPath) || !await isDirectory(specPath)) {
      return { ok: false, text: `Каталог спеки не найден внутри ${this.config.specsDir}: ${feature.spec.dir}` }
    }
    const specId = specIdFromDir(feature.spec.dir)
    const line = composeDspecContinueCommand(specId)
    const oldSessionId = feature.spec.sessionId ?? ''
    const launchesFile = path.join(planDirOf(workspace, planDir, plan), '.dplan', 'launches.json')
    const launches = await readJsonStrict(launchesFile, {})
    let launch = launches[feature.id]
    const sameOperation = launch?.kind === 'continue'
      && ['created', 'dispatching', 'unconfirmed', 'failed'].includes(launch.state)
      && launch.specDir === feature.spec.dir
      && launch.specId === specId
      && launch.fromSessionId === feature.spec.sessionId
    let reuse = Boolean(sameOperation)
    if (reuse) {
      const pendingPointer = await readSessionPointer(workspace, launch.sessionId)
      if (this.pointerTargetsSpec(workspace, pendingPointer, feature.spec.dir)) {
        try {
          await mutatePlan(workspace, plan.id, (current) => {
            const item = current.features.find((candidate) => candidate.id === feature.id)
            if (!item?.spec || item.spec.dir !== feature.spec.dir) throw new Error('привязка фичи изменилась во время продолжения')
            item.spec = { ...item.spec, sessionId: launch.sessionId }
            return current
          }, { planDir, bump: false })
          launch.state = 'linked'
          launch.linkedAt = nowIso()
          launches[feature.id] = launch
          await writeJsonAtomic(launchesFile, launches)
          await this.autopilot.reconcileManualContinue(workspace, plan.id, feature.id, oldSessionId, launch.sessionId, { planDir, auto: options.auto === true })
          return {
            ok: true,
            already: true,
            sessionId: launch.sessionId,
            specDir: feature.spec.dir,
            featureId: feature.id,
            text: `Фича ${feature.id} уже продолжена в чистом чате ${launch.sessionId}; следующий шаг — по статусу dspec.`,
          }
        } catch (error) {
          return { ok: false, text: `Не удалось завершить продолжение: ${error.message}`, sessionId: launch.sessionId }
        }
      }
      if (launch.state === 'dispatching' || pendingPointer?.spec) reuse = false
    }
    if (!reuse) {
      launch = {
        sessionId: `session-${randomUUID()}`,
        kind: 'continue',
        state: 'created',
        specId,
        specDir: feature.spec.dir,
        fromSessionId: feature.spec.sessionId ?? '',
        createdAt: nowIso(),
      }
      launches[feature.id] = launch
      await writeJsonAtomic(launchesFile, launches)
    }
    const sessionId = launch.sessionId
    let pointer = await readSessionPointer(workspace, sessionId)
    let commandError = ''
    let protocolFailure = null
    let dirtySession = false
    let confirmationMissing = false
    let bindingConfirmed = false
    if (!this.pointerTargetsSpec(workspace, pointer, feature.spec.dir)) {
      if (pointer?.spec) {
        return { ok: false, text: `Сессия ${sessionId} уже привязана к другой спеке; новый чат не создан.` }
      }
      const run = async () => {
        let agent = await this.ensureDspecAgent(workspace, sessionId)
        try {
          await this.ctx.sessionController.rename?.({ sessionId, title: `${feature.id} — ${feature.title}` })
        } catch {
          // renaming is cosmetic
        }
        pointer = await readSessionPointer(workspace, sessionId)
        if (pointer?.spec) {
          if (!this.pointerTargetsSpec(workspace, pointer, feature.spec.dir)) dirtySession = true
          return
        }
        const live = inspectDspecProtocol(this.ctx)
        if (!live.ok) {
          protocolFailure = live
          return
        }
        launch.state = 'dispatching'
        launch.dispatchedAt = nowIso()
        launches[feature.id] = launch
        await writeJsonAtomic(launchesFile, launches)
        const result = await this.runDspecCommand(
          agent,
          line,
          'continue',
          options.signal ?? new AbortController().signal,
        )
        if (!result.ok) commandError = result.text || 'команда /dspec continue вернула ошибку'
        else {
          const binding = result.binding
          bindingConfirmed = Boolean(binding
            && binding.bound === true
            && binding.sessionId === sessionId
            && (binding.specId === feature.spec.dir
              || binding.specDir === feature.spec.dir
              || binding.specId === specId))
          pointer = await this.waitForSessionSpec(workspace, sessionId, feature.spec.dir)
          if (!this.pointerTargetsSpec(workspace, pointer, feature.spec.dir)) confirmationMissing = true
        }
      }
      try {
        if (typeof this.ctx.agents.withoutInitiator === 'function') await this.ctx.agents.withoutInitiator(run)
        else await run()
      } catch (error) {
        launch.state = 'failed'
        launch.error = error.message
        launch.failedAt = nowIso()
        launches[feature.id] = launch
        await writeJsonAtomic(launchesFile, launches).catch(() => {})
        return { ok: false, text: `Не удалось открыть новый чат для продолжения: ${error.message}`, sessionId }
      }
      pointer = await readSessionPointer(workspace, sessionId)
    }
    if (this.pointerTargetsSpec(workspace, pointer, feature.spec.dir)) {
      try {
        plan = await mutatePlan(workspace, plan.id, (current) => {
          const item = current.features.find((candidate) => candidate.id === feature.id)
          if (!item?.spec || item.spec.dir !== feature.spec.dir) throw new Error('привязка фичи изменилась во время продолжения')
          item.spec = { ...item.spec, sessionId }
          return current
        }, { planDir, bump: false })
        launch.state = 'linked'
        launch.linkedAt = nowIso()
        delete launch.error
        launches[feature.id] = launch
        await writeJsonAtomic(launchesFile, launches)
        feature = plan.features.find((item) => item.id === feature.id) ?? feature
        await this.autopilot.reconcileManualContinue(workspace, plan.id, feature.id, oldSessionId, sessionId, { planDir, auto: options.auto === true })
        return {
          ok: true,
          already: false,
          sessionId,
          specDir: feature.spec.dir,
          featureId: feature.id,
          text: `Фича ${feature.id} продолжена в новом чистом чате ${sessionId} без запуска модели; дальнейшая команда — по статусу dspec.`,
        }
      } catch (error) {
        return { ok: false, text: `Спека привязана к новому чату, но ссылка в плане не обновлена: ${error.message}`, sessionId }
      }
    }
    if (protocolFailure) {
      return { ok: false, manual: true, text: protocolManualText(protocolFailure), sessionId }
    }
    if (dirtySession) {
      launch.state = 'failed'
      launch.error = 'сессия не является чистым чатом'
      launch.failedAt = nowIso()
      launches[feature.id] = launch
      await writeJsonAtomic(launchesFile, launches).catch(() => {})
      return { ok: false, text: 'Новый чат оказался уже использован; продолжение не отправлено.', sessionId }
    }
    launch.state = confirmationMissing || !commandError ? 'unconfirmed' : 'failed'
    launch.error = commandError || 'dspec не подтвердил привязку спеки в новом чате'
    if (launch.state === 'unconfirmed') launch.unconfirmedAt = nowIso()
    else launch.failedAt = nowIso()
    launches[feature.id] = launch
    await writeJsonAtomic(launchesFile, launches).catch(() => {})
    return {
      ok: false,
      code: launch.state === 'unconfirmed' ? 'continue-unconfirmed' : 'continue-failed',
      text: commandError
        || (bindingConfirmed
          ? 'dspec вернул типизированный binding, но указатель .dspec/sessions не подтвердил привязку; состояние auto не изменено, повтор использует этот же чат.'
          : 'Новый чат создан, но dspec не подтвердил привязку спеки типизированным specId/sessionId или указателем; состояние auto не изменено, повтор использует этот же чат.'),
      sessionId,
    }
  }

  async linkExisting(workspace, planId, featureRef, specDir, options = {}) {
    const planDir = options.planDir ?? this.config.planDir
    const plan = await loadPlan(workspace, planId, { planDir })
    const feature = resolveFeature(plan, featureRef)
    const root = specsRootOf(workspace, this.config.specsDir)
    const absolute = path.resolve(workspace, specDir)
    const insideRoot = relativeInside(root, absolute)
    const rel = relativeInside(workspace, absolute)
    if (!rel || !insideRoot || !await isDirectory(absolute)) throw new Error(`каталог спеки не найден внутри ${this.config.specsDir}: ${specDir}`)
    try {
      const requestText = await readFile(path.join(absolute, 'request.md'), 'utf8')
      const markers = [...new Set(markerFeatureIds(requestText))]
      const foreign = markers.filter((id) => id !== feature.id)
      if (foreign.length > 0) {
        throw new Error(`спека ${rel} помечена для других фич: ${foreign.join(', ')}`)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    await this.assertSpecAvailable(workspace, plan.id, rel, { planDir })
    let sessionId = ''
    const sessionsDir = path.resolve(workspace, '.dspec', 'sessions')
    try {
      const { readdir } = await import('node:fs/promises')
      for (const name of await readdir(sessionsDir)) {
        if (!name.endsWith('.json')) continue
        const value = await readJson(path.join(sessionsDir, name), null)
        if (value?.spec === insideRoot) {
          sessionId = value.session?.id ?? name.replace(/\.json$/u, '')
          break
        }
      }
    } catch {
      // no sessions directory
    }
    await linkFeatureSpec(workspace, planId, feature.id, { dir: rel, sessionId, linkedAt: nowIso() }, { planDir, bump: false })
    return { ok: true, text: `Спека ${rel} привязана к ${feature.id}.` }
  }

  async syncForSession(workspace, planId, options = {}) {
    const result = await this.sync(workspace, planId, options)
    if (result.conflicts.length > 0) {
      return {
        ok: false,
        text: `Не перезаписываю изменённые вручную файлы: ${result.conflicts.map((c) => c.path).join(', ')}. Если правки не нужны — /dplan sync force.`,
      }
    }
    return { ok: true, text: `План синхронизирован. Обновлено файлов: ${result.written.length}.` }
  }

  async auto(workspace, planId, sessionId, request, options = {}) {
    const result = await this.autopilot.setMode(workspace, planId, sessionId, request, options)
    const state = result.state
    let text
    if (request.kind === 'manual') text = 'Авторежим выключен: новые подтверждения и запуски приостановлены.'
    else if (request.kind === 'standby') text = `Авторежим включён без новых запусков (очередь: ${state.queue.length}).`
    else text = `Авторежим включён; добавлено новых запусков: ${result.selected.length}${result.selected.length ? ` (${result.selected.join(', ')})` : ''}. Очередь: ${state.queue.length}.`
    return { ok: true, text, selected: result.selected, state }
  }

  async tickAuto(workspace, planId, options = {}) {
    try {
      return await this.autopilot.tick(workspace, planId, options)
    } catch (error) {
      this.ctx?.logger?.warn?.('dsh-dplan auto tick failed: %s', error?.message ?? String(error))
      return { changed: false, error: String(error) }
    }
  }

  kickAuto(workspace, planId) {
    if (!this.ctx || this.config.disableTimers === true) return
    const key = `${path.resolve(workspace)}:${planId}`
    this.autoTargets.set(key, { workspace, planId })
    if (this.timers.has(key)) return
    const timer = setTimeout(() => {
      this.timers.delete(key)
      this.tickAuto(workspace, planId).catch(() => {})
    }, 200)
    timer.unref?.()
    this.timers.set(key, timer)
  }

  startAutoLoop() {
    if (this.autoInterval || this.config.disableTimers === true || !this.ctx) return
    this.autoInterval = setInterval(() => {
      for (const { workspace, planId } of this.autoTargets.values()) {
        this.tickAuto(workspace, planId).catch(() => {})
      }
    }, this.config.autoIntervalMs)
    this.autoInterval.unref?.()
  }

  async onSessionEvent(session, event) {
    const workspace = this.workspaceOf({ session })
    const sessionId = String(session?.id ?? session?.header?.id ?? '')
    if (event?.type === 'plan/mode' && event?.data?.active === false) {
      await this.handlePlanModeInactive(sessionId, workspace)
    }
    if (event?.type === 'command/run') {
      const name = String(event?.data?.name ?? '').replace(/^\//u, '')
      const args = String(event?.data?.args ?? '').trim()
      const gate = parseDspecGateCommand(name, args)
      const origin = this.autoCommandInFlight.get(`${sessionId}\u0000${name}\u0000${args}`) > 0 ? 'auto' : 'manual'
      if (event?.data?.commandId) {
        this.commandOrigins.set(String(event.data.commandId), { origin, gate, at: Date.now() })
        if (this.commandOrigins.size > 200) {
          const oldest = [...this.commandOrigins.entries()].sort((a, b) => a[1].at - b[1].at)[0]
          if (oldest) this.commandOrigins.delete(oldest[0])
        }
      }
      return
    }
    if (event?.type === 'command/done') {
      const commandId = String(event?.data?.commandId ?? '')
      const seen = commandId ? this.commandOrigins.get(commandId) : null
      if (commandId) this.commandOrigins.delete(commandId)
      if (seen?.origin === 'manual' && seen.gate && event?.data?.kind === 'success' && !this.manualCommandsCounted.has(commandId)) {
        this.manualCommandsCounted.add(commandId)
        if (this.manualCommandsCounted.size > 500) {
          const first = this.manualCommandsCounted.values().next().value
          if (first) this.manualCommandsCounted.delete(first)
        }
        await this.recordManualGate(workspace, sessionId, seen.gate)
      }
    }
    if (isTransportRetry(event)) {
      await this.recordTransportRetry(workspace, sessionId, event)
      return
    }
    if (['command/done', 'turn/end'].includes(event?.type)) {
      try {
        const plans = await listPlans(workspace, { planDir: this.config.planDir })
        for (const entry of plans) {
          if (entry.error) continue
          const auto = await readAutoState(workspace, this.config.planDir, entry.plan)
          if (auto.mode === 'auto') this.kickAuto(workspace, entry.id)
        }
      } catch {
        // status sync is best-effort
      }
    }
  }

  async recordManualGate(workspace, sessionId, gate) {
    let plans
    try { plans = await listPlans(workspace, { planDir: this.config.planDir }) } catch { return false }
    for (const entry of plans) {
      if (entry.error) continue
      const plan = await loadPlan(workspace, entry.id, { planDir: this.config.planDir }).catch(() => null)
      if (!plan || !plan.features.some((feature) => feature.spec?.sessionId === sessionId)) continue
      return this.autopilot.withControl(workspace, plan.id, this.config.planDir, async () => {
        const current = await loadPlan(workspace, plan.id, { planDir: this.config.planDir })
        const state = await readAutoState(workspace, this.config.planDir, current)
        state.gates.manual[gate] = (Number(state.gates.manual[gate]) || 0) + 1
        await writeAutoState(workspace, this.config.planDir, current, state)
        return true
      })
    }
    return false
  }

  async recordTransportRetry(workspace, sessionId, event) {
    let plans
    try { plans = await listPlans(workspace, { planDir: this.config.planDir }) } catch { return false }
    for (const entry of plans) {
      if (entry.error) continue
      const plan = await loadPlan(workspace, entry.id, { planDir: this.config.planDir }).catch(() => null)
      const feature = plan?.features.find((item) => item.spec?.sessionId === sessionId)
      if (!plan || !feature) continue
      await this.autopilot.recordTransportRetry(workspace, plan.id, feature.id, sessionId, {
        planDir: this.config.planDir,
        at: Number.isFinite(Number(event?.time)) ? Number(event.time) : Date.now(),
      })
      return true
    }
    return false
  }

  async featureSessionState(workspace, feature, options = {}) {
    const sid = feature.spec?.sessionId
    if (!sid) return null
    const controller = this.ctx?.get?.('sessionController') ?? this.ctx?.sessionController
    if (controller?.state) {
      try {
        let state = await controller.state({ sessionId: sid }, new AbortController().signal)
        if (state && state.active === false && controller.resolveAgent) {
          const resolved = await controller.resolveAgent(sid).catch(() => null)
          if (resolved?.error) {
            return { unreadable: true, reason: resolved.error.message ?? String(resolved.error), sessionId: sid }
          }
          state = await controller.state({ sessionId: sid }, new AbortController().signal)
        }
        return state ?? null
      } catch (error) {
        return { unreadable: true, reason: error?.message ?? String(error), sessionId: sid }
      }
    }
    const agent = this.ctx?.agents?.get?.(sid)
    if (!agent) return null
    return { running: agent.status === 'running', active: Boolean(agent.status), pendingInput: [] }
  }

  async exactDspecStatus(workspace, feature, resolved) {
    const raw = resolved?.statuses?.[feature.id]?.raw
    if (raw && typeof raw === 'object' && typeof raw.stage === 'string') return raw
    return null
  }

  async runFeatureCommand(workspace, feature, line, options = {}) {
    const kind = dspecCommandKind(line)
    if (kind !== 'build' && kind !== 'accept') {
      return { ok: false, text: 'в dspec-сессию разрешены только точные команды /dspec build и /dspec accept' }
    }
    const protocol = inspectDspecProtocol(this.ctx)
    if (!protocol.ok) return { ok: false, manual: true, text: protocolManualText(protocol) }
    const sid = feature.spec?.sessionId
    const agent = this.ctx?.agents?.get?.(sid)
    if (!agent) return { ok: false, text: 'сессия фичи не активна в Host' }
    const command = line === DSPEC_ACCEPT_COMMAND ? DSPEC_ACCEPT_COMMAND : DSPEC_BUILD_COMMAND
    return await this.runDspecCommand(agent, command, kind, options.signal)
  }

  async runSafeAutoAction(workspace, feature, autoAction, options = {}) {
    if (autoAction?.id !== 'project-refresh'
      || autoAction?.command !== '/dspec project refresh'
      || autoAction.safe !== true) {
      return { ok: false, text: 'разрешено только безопасное действие project-refresh: /dspec project refresh' }
    }
    const protocol = inspectDspecProtocol(this.ctx)
    if (!protocol.ok) return { ok: false, manual: true, text: protocolManualText(protocol) }
    const sid = feature.spec?.sessionId
    const agent = this.ctx?.agents?.get?.(sid)
    if (!agent) return { ok: false, text: 'сессия фичи не активна в Host' }
    return await this.runDspecCommand(agent, '/dspec project refresh', 'project-refresh', options.signal)
  }

  async panelSnapshot(sessionId, options = {}) {
    const agent = this.ctx?.agents?.get?.(sessionId)
    if (!agent) return { bound: false }
    const workspace = this.workspaceOf(agent)
    const planDir = options.planDir ?? this.config.planDir
    const plan = await this.readBoundPlan(workspace, sessionId, { planDir })
    if (!plan) return { bound: false }
    try {
      const info = await this.statusesDetailed(workspace, plan.id, { planDir })
      const auto = await readAutoState(workspace, planDir, plan)
      const advisories = []
      for (const feature of info.plan.features) {
        const raw = info.statuses[feature.id]?.raw
        if (!raw) continue
        const key = refreshKeyOf(raw)
        const handled = key ? (await projectRefreshState(workspace, planDir, key))?.state === 'ok' : false
        for (const item of evaluateGate(raw, normalizeDspecStage(raw.stage)).advisories) {
          advisories.push({ featureId: feature.id, ...item, handled })
        }
      }
      const attentive = Object.entries(auto.runs)
        .filter(([, run]) => run && (run.state === 'waiting_human' || run.state === 'error'))
        .map(([featureId, run]) => ({
          featureId,
          state: run.state,
          parkCode: run.parkCode ?? '',
          parkKind: parkKindOf(run),
          parkKinds: run.parkKinds ?? [],
          reason: run.parkedReason ?? '',
          action: operatorActionFor(run, featureId),
          parkedAt: run.parkedAt ?? '',
        }))
      return {
        bound: true,
        planId: info.plan.id,
        planSlug: info.plan.slug,
        title: info.plan.title,
        approved: approvalIsCurrent(info.plan),
        mode: auto.mode === 'auto' ? 'auto' : 'manual',
        autoState: auto.mode,
        progress: info.progress,
        counts: info.counts,
        queue: auto.queue.length,
        waitingHuman: Object.values(auto.runs).filter((run) => run?.state === 'waiting_human').length,
        errors: Object.values(auto.runs).filter((run) => run?.state === 'error').length,
        gates: auto.gates,
        parks: auto.gates?.parks ?? { g1: 0, g2: 0 },
        parkSummary: auto.parks ?? { total: 0, byKind: {}, byCode: {} },
        advisories,
        activeParks: attentive.filter((item) => item.state === 'waiting_human'),
        requiresHuman: attentive,
        transport: auto.transport ?? { total: 0, byFeature: {}, bySession: {}, recent: [] },
        parallelism: {
          maxParallelFeatures: this.config.maxParallelFeatures,
          profile: this.config.maxParallelFeatures === 2 ? 'speed-first' : 'cost-first',
        },
        stopReason: auto.stopReason ?? '',
        pausedReason: auto.pausedReason ?? '',
        stopAction: operatorActionForStop(auto.stopReason),
        supervisor: auto.controllerSessionId ?? null,
      }
    } catch (error) {
      return { bound: true, planId: plan.id, error: error.message }
    }
  }

  async planTool(agent, input) {
    const workspace = this.workspaceOf(agent)
    if (!this.isManagedPlanning(agent)) throw new Error('dplan_plan доступен только активному редактору в /dplan-планировании')
    const record = this.managedRecordOf(agent)
    if (!record) throw new Error('dplan_plan: не найдено активное редакторство плана')
    const plan = await loadPlan(workspace, record.planId, { planDir: record.planDir })
    const sessionId = sessionIdOf(agent)
    const progress = this.planningProgress.get(sessionId) ?? {
      mutationsSinceRequirement: 0,
      contentEdits: 0,
      lastValidatedRevision: null,
      lastValidatedDigest: '',
    }
    progress.contentEdits ??= progress.mutationsSinceRequirement ?? 0
    this.planningProgress.set(sessionId, progress)
    const action = input?.action
    if (!action || action === 'get') {
      if (input?.featureId) {
        const feature = resolveFeature(plan, input.featureId)
        return JSON.stringify({ plan: this.planSummary(plan), feature: this.featureSummary(feature), valid: true })
      }
      return JSON.stringify({ plan: this.planSummary(plan), valid: true })
    }
    if (action === 'validate') {
      const scope = input?.featureId ? [resolveFeature(plan, input.featureId).id] : []
      const scopeKey = scope.join(',')
      const digest = planDigest(plan)
      if (progress.lastValidatedRevision === plan.revision
        && progress.lastValidatedDigest === digest
        && progress.lastValidatedScope === scopeKey) {
        return JSON.stringify({ valid: true, unchanged: true, revision: plan.revision, budget: planBudget(plan) })
      }
      validatePlan(plan)
      progress.lastValidatedRevision = plan.revision
      progress.lastValidatedDigest = digest
      progress.lastValidatedScope = scopeKey
      return JSON.stringify({ valid: true, revision: plan.revision, readiness: this.scopedReadiness(planReadiness(plan), scope), budget: planBudget(plan) })
    }
    const contentActions = new Set(['set_meta', 'upsert_stage', 'upsert_feature', 'remove_feature'])
    if (contentActions.has(action) && progress.contentEdits >= PLAN_REVISION_BUDGET) {
      throw new Error(`бюджет правок плана исчерпан (${PLAN_REVISION_BUDGET}); представьте текущий план на Approve, а новое требование зафиксируйте через record_decision`)
    }
    const options = { planDir: record.planDir }
    let result
    if (action === 'set_meta') result = await updatePlanMeta(workspace, plan.id, input, options)
    else if (action === 'upsert_stage') result = await upsertStage(workspace, plan.id, input, options)
    else if (action === 'upsert_feature') result = await upsertFeature(workspace, plan.id, input, options)
    else if (action === 'remove_feature') result = await removeFeature(workspace, plan.id, input.featureId ?? input.id, options)
    else if (action === 'record_decision') result = await recordDecision(workspace, plan.id, input, options)
    else if (action === 'set_open_questions') result = await setOpenQuestions(workspace, plan.id, input.featureId, input.openQuestions, options)
    else if (action === 'mark_clarified') result = await markClarificationsReviewed(workspace, plan.id, input.featureId, options)
    else if (action === 'link_spec') {
      throw new Error('link_spec недоступен во время планирования: спека dspec создаётся отдельно')
    } else throw new Error(`неизвестное действие dplan_plan: ${action}`)
    await this.sync(workspace, result.id, options).catch(() => {})
    const requirementActions = new Set(['record_decision', 'set_open_questions', 'mark_clarified'])
    const revised = result.revision !== plan.revision
    if (requirementActions.has(action)) progress.contentEdits = 0
    else if (contentActions.has(action) && revised) progress.contentEdits += 1
    progress.mutationsSinceRequirement = progress.contentEdits
    progress.lastValidatedRevision = null
    progress.lastValidatedDigest = ''
    const changed = action === 'upsert_feature'
      ? result.features.find((feature) => feature.id === input.id)?.id ?? result.features.at(-1)?.id
      : action === 'upsert_stage'
        ? input.id ?? result.stages.at(-1)?.id
        : input.featureId ?? input.id ?? null
    const readiness = this.scopedReadiness(planReadiness(result), changed ? [changed] : [])
    const response = {
      ok: true,
      revision: result.revision,
      changed: { action, id: changed },
      readiness,
      budget: readiness.budget,
    }
    if (progress.contentEdits >= 3) response.approveRecommended = true
    return JSON.stringify(response)
  }

  scopedReadiness(readiness, featureIds) {
    if (!Array.isArray(featureIds) || featureIds.length === 0) return readiness
    const inScope = (item) => !item.featureId || featureIds.includes(item.featureId)
    const errors = readiness.errors.filter(inScope)
    const warnings = readiness.warnings.filter(inScope)
    return { ok: errors.length === 0, errors, warnings, budget: readiness.budget }
  }

  featureSummary(feature) {
    return {
      id: feature.id,
      title: feature.title,
      stageId: feature.stageId,
      order: feature.order,
      purpose: feature.purpose,
      scope: feature.scope,
      outOfScope: feature.outOfScope,
      dependencies: feature.dependencies,
      doneWhen: feature.doneWhen,
      doneWhenCount: feature.doneWhen.length,
      openQuestions: feature.openQuestions ?? [],
      clarificationsReviewedAt: feature.clarificationsReviewedAt ?? null,
      spec: feature.spec,
    }
  }

  planSummary(plan) {
    return {
      id: plan.id,
      slug: plan.slug,
      title: plan.title,
      summary: plan.summary,
      size: plan.size ?? 'auto',
      revision: plan.revision,
      approvedRevision: plan.approvedRevision,
      schemaVersion: plan.schemaVersion,
      decisions: plan.decisions ?? [],
      stages: plan.stages,
      features: plan.features.map((feature) => ({
        id: feature.id,
        title: feature.title,
        stageId: feature.stageId,
        order: feature.order,
        dependencies: feature.dependencies,
        hasSpec: Boolean(feature.spec),
        doneWhenCount: feature.doneWhen.length,
      })),
      budget: planBudget(plan),
    }
  }

  async findAutoFeatureSession(agent) {
    const sessionId = sessionIdOf(agent)
    if (!sessionId) return null
    const workspace = this.workspaceOf(agent)
    const planDir = this.config.planDir
    let plans
    try {
      plans = await listPlans(workspace, { planDir })
    } catch {
      return null
    }
    for (const entry of plans) {
      if (entry.error || !entry.plan) continue
      const feature = entry.plan.features.find((item) => item.spec?.sessionId === sessionId)
      if (!feature) continue
      let auto
      try { auto = await readAutoState(workspace, planDir, entry.plan) } catch { continue }
      if (auto.mode !== 'auto' || !approvalIsCurrent(entry.plan) || !planReadiness(entry.plan).ok) continue
      return { workspace, planDir, plan: entry.plan, feature, auto }
    }
    return null
  }

  normalizeQuestionAnswer(questions, rawAnswers) {
    if (!Array.isArray(rawAnswers) || rawAnswers.length !== questions.length) return null
    const byId = new Map()
    for (const item of rawAnswers) {
      if (!item || typeof item.id !== 'string' || byId.has(item.id)) return null
      byId.set(item.id, item)
    }
    const answers = []
    for (const question of questions) {
      const item = byId.get(question.id)
      if (!item) return null
      const selected = Array.isArray(item.selected) ? item.selected.map(String) : []
      const custom = typeof item.custom === 'string' && item.custom.trim() !== '' ? item.custom.trim() : undefined
      if (selected.length === 0 && custom === undefined) return null
      const options = Array.isArray(question.options) ? question.options.map((option) => String(option.label)) : []
      if (options.length > 0 && selected.some((value) => !options.includes(value))) return null
      if (options.length === 0 && selected.length > 0) return null
      answers.push({ id: question.id, selected, ...(custom === undefined ? {} : { custom }) })
    }
    return { answers }
  }

  async handleUserQuestion(request, next) {
    try {
      const agent = request?.agent ?? request?.request?.agent ?? request?.scope?.agent
      const questions = Array.isArray(request?.questions) ? request.questions : []
      if (!agent || questions.length === 0) return await next()
      const context = await this.findAutoFeatureSession(agent)
      if (!context) return await next()
      const advisor = this.ctx?.get?.('dplanAdvisor')
      if (!advisor || typeof advisor.consult !== 'function') return await next()
      if (!inspectDspecProtocol(this.ctx).ok) return await next()
      const generation = context.auto.generation ?? 0
      const evidence = {
        plan: { id: context.plan.id, title: context.plan.title, summary: context.plan.summary },
        feature: {
          id: context.feature.id,
          title: context.feature.title,
          purpose: context.feature.purpose,
          scope: context.feature.scope,
          outOfScope: context.feature.outOfScope,
          doneWhen: context.feature.doneWhen,
          dependencies: context.feature.dependencies,
        },
        decisions: (context.plan.decisions ?? []).filter((decision) =>
          (decision.featureIds ?? []).length === 0 || decision.featureIds.includes(context.feature.id)),
        questions: questions.map((question) => ({
          id: question.id,
          header: question.header,
          question: question.question,
          options: Array.isArray(question.options)
            ? question.options.map((option) => ({ label: option.label, description: option.description }))
            : [],
        })),
      }
      let verdict
      try {
        verdict = await advisor.consult({
          role: 'question-arbiter',
          agent,
          workspace: context.workspace,
          featureId: context.feature.id,
          planId: context.plan.id,
          question: JSON.stringify({
            task: 'Ответь на вопросы dspec только если ответ однозначно следует из утверждённого плана. Не меняй объём и не придумывай требований. Верни только JSON: {"decision":"answer"|"escalate","answers":[{"id":"...","selected":["..."],"custom":"..."}],"basis":"..."}',
            ...evidence,
          }),
        })
      } catch {
        return await next()
      }
      if (typeof verdict === 'string') {
        try { verdict = JSON.parse(verdict) } catch { return await next() }
      }
      if (!verdict || verdict.decision !== 'answer' || typeof verdict.basis !== 'string' || verdict.basis.trim() === '') {
        return await next()
      }
      const answer = this.normalizeQuestionAnswer(questions, verdict.answers)
      if (!answer) return await next()
      // The user may have switched the plan to manual while the advisor was working.
      const accepted = await this.autopilot.withControl(context.workspace, context.plan.id, context.planDir, async () => {
        let current
        try { current = await readAutoState(context.workspace, context.planDir, context.plan) } catch { return false }
        const plan = await loadPlan(context.workspace, context.plan.id, { planDir: context.planDir })
        if (!inspectDspecProtocol(this.ctx).ok) return false
        if (current.mode !== 'auto' || (current.generation ?? 0) !== generation || !approvalIsCurrent(plan) || !planReadiness(plan).ok) {
          return false
        }
        await appendDecision(context.workspace, context.planDir, plan, {
          featureId: context.feature.id,
          trigger: 'question',
          decision: `авто-ответ: ${answer.answers.map((item) => `${item.id}=${[...item.selected, item.custom].filter(Boolean).join(' / ')}`).join('; ')}`,
          rationale: verdict.basis.trim(),
          source: 'dplanAdvisor',
          actor: 'dsh-dplan:auto',
        })
        return true
      })
      return accepted ? answer : await next()
    } catch (error) {
      this.ctx?.logger?.warn?.('dsh-dplan question arbiter: %s', error?.message ?? String(error))
      return await next()
    }
  }

  async consult(agent, role, question) {
    const advisor = this.ctx?.get?.('dplanAdvisor')
    if (!advisor || typeof advisor.consult !== 'function') {
      return JSON.stringify({
        available: false,
        role,
        message: 'Безопасный консультант недоступен в этом профиле. Продолжайте диалог без него; при неясности спросите человека.',
      })
    }
    try {
      const answer = await advisor.consult({ role, question, agent, workspace: this.workspaceOf(agent) })
      return JSON.stringify({ available: true, role, answer })
    } catch (error) {
      return JSON.stringify({ available: false, role, message: `Консультант недоступен: ${error.message}`, })
    }
  }

  syncOrchestrationHint(sessionId) {
    if (!this.promptHints) this.promptHints = new Map()
    return this.promptHints.get(sessionId) ?? ORCHESTRATION_POLICY
  }
}
