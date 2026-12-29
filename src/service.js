import { randomUUID } from 'node:crypto'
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
  coarseFromStage,
  composeDspecNewCommand,
  isDirectory,
  markerFeatureIds,
  readSessionPointer,
  statusesForPlan,
  specsRootOf,
} from './dspec.js'
import { Autopilot, recommendNext } from './autopilot.js'
import { ORCHESTRATION_POLICY, PLANNING_POLICY, planningGuardReason } from './planning.js'
import { nowIso, readJson, readJsonStrict, relativeInside, safePart, writeJsonAtomic } from './util.js'
import { withFileLock, withLock } from './lock.js'

function resultInfo(result) {
  const value = result?.result ?? result
  const kind = value?.kind ?? result?.kind
  const text = value?.text ?? result?.text ?? ''
  return { kind, text: String(text) }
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

export class DplanService {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = {
      planDir: config.planDir ?? 'docs/plan',
      specsDir: config.specsDir ?? 'context/spec',
      autoIntervalMs: config.autoIntervalMs ?? 10000,
      ...config,
    }
    this.planningSessions = new Map()
    this.autoTargets = new Map()
    this.timers = new Map()
    this.autoInterval = null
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
    const marker = managedMarkerPath(workspace, planDir, sessionId)
    await mkdir(path.dirname(marker), { recursive: true })
    await writeJsonAtomic(marker, { sessionId, planId: plan.id, workspace, planDir, startedAt: nowIso() })
    let topicWarning = ''
    if (topic.trim() !== '') {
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
      `Режим: ${auto.mode === 'auto' ? 'авто' : 'ручной'} · очередь: ${auto.queue.length} · ждут человека: ${Object.values(auto.runs).filter((r) => r?.state === 'waiting_human').length} · ошибок: ${Object.values(auto.runs).filter((r) => r?.state === 'error').length}${auto.pausedReason ? ` · пауза: ${auto.pausedReason}` : ''}`,
      `Прогресс: ${info.progress.done}/${info.progress.total}${info.progress.percent === null ? '' : ` (${info.progress.percent}%)`}`,
      '',
    ]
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
    if (rec.feature) lines.push(`Рекомендация: ${rec.kind === 'start' ? '/dplan start' : 'продолжить'} ${rec.feature.id} — ${rec.feature.title} (${rec.reason}).`)
    else lines.push(`Рекомендация: ${rec.reason}.`)
    const waiting = Object.entries(auto.runs).filter(([, run]) => run?.state === 'waiting_human' || run?.state === 'error')
    if (waiting.length > 0) {
      lines.push('', 'Ожидают человека или требуют внимания:')
      for (const [id, run] of waiting) lines.push(`- ${id} [${run.state}]: ${run.parkedReason || 'нужно решение'}`)
    }
    if (auto.queue.length > 0) lines.push('', `Очередь новых запусков: ${auto.queue.join(', ')}`)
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
      return { ok: true, already: true, sessionId: feature.spec.sessionId, specDir: feature.spec.dir, featureId: feature.id, text: `Фича ${feature.id} уже привязана к спеке ${feature.spec.dir}.` }
    }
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
    if (!launch?.sessionId) {
      launch = { sessionId: `session-${randomUUID()}`, state: 'created', createdAt: nowIso() }
      launches[feature.id] = launch
      await writeJsonAtomic(launchesFile, launches)
    }
    const sessionId = launch.sessionId
    let pointer = await readSessionPointer(workspace, sessionId)
    let agent = ctx.agents.get?.(sessionId)
    let commandErrorText = ''

    if (!pointer?.spec) {
      const run = async () => {
        if (!agent) {
          const controller = ctx.sessionController
          const request = { sessionId }
          const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
          const ws = typeof registry?.list === 'function'
            ? registry.list().find((item) => path.resolve(item.path) === path.resolve(workspace))
            : undefined
          if (ws) request.workspaceId = ws.id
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
        const result = await ctx.commands.execute(
          agent,
          composeDspecNewCommand(plan, feature),
          [],
          options.signal ?? new AbortController().signal,
        )
        const info = resultInfo(result)
        if (info.kind === 'error') commandErrorText = info.text || 'команда /dspec new вернула ошибку'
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
          text: commandErrorText || 'Сессия создана, но dspec не записал активную спеку. Повторите запуск; сессия будет использована повторно.',
          sessionId,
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
    if (['command/done', 'turn/end', 'tool/result'].includes(event?.type)) {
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

  async featureSessionState(workspace, feature, options = {}) {
    const sid = feature.spec?.sessionId
    if (!sid) return null
    const controller = this.ctx?.get?.('sessionController') ?? this.ctx?.sessionController
    if (controller?.state) {
      try {
        let state = await controller.state({ sessionId: sid }, new AbortController().signal)
        if (state && state.active === false && controller.resolveAgent) {
          const resolved = await controller.resolveAgent(sid).catch(() => null)
          if (resolved?.error) return null
          state = await controller.state({ sessionId: sid }, new AbortController().signal)
        }
        return state ?? null
      } catch {
        // fall through to live agent status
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
    const sid = feature.spec?.sessionId
    const agent = this.ctx?.agents?.get?.(sid)
    if (!agent) return { ok: false, text: 'сессия фичи не активна в Host' }
    try {
      const result = await this.ctx.commands.execute(agent, line, [], options.signal ?? new AbortController().signal)
      const info = resultInfo(result)
      return { ok: info.kind !== 'error', text: info.text || (info.kind === 'error' ? 'ошибка команды' : '') }
    } catch (error) {
      return { ok: false, text: error.message ?? String(error) }
    }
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
        pausedReason: auto.pausedReason ?? '',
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
    const action = input?.action
    if (!action || action === 'get') {
      return JSON.stringify({ plan: this.planSummary(plan), valid: true })
    }
    if (action === 'validate') {
      validatePlan(plan)
      return JSON.stringify({ valid: true, revision: plan.revision, readiness: planReadiness(plan) })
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
    const changed = action === 'upsert_feature'
      ? result.features.find((feature) => feature.id === input.id)?.id ?? result.features.at(-1)?.id
      : action === 'upsert_stage'
        ? input.id ?? result.stages.at(-1)?.id
        : input.featureId ?? input.id ?? null
    return JSON.stringify({
      ok: true,
      revision: result.revision,
      changed: { action, id: changed },
      readiness: planReadiness(result),
    })
  }

  planSummary(plan) {
    return {
      id: plan.id,
      slug: plan.slug,
      title: plan.title,
      summary: plan.summary,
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
        purpose: feature.purpose,
        scope: feature.scope,
        outOfScope: feature.outOfScope,
        dependencies: feature.dependencies,
        doneWhen: feature.doneWhen,
        openQuestions: feature.openQuestions ?? [],
        clarificationsReviewedAt: feature.clarificationsReviewedAt ?? null,
        spec: feature.spec,
      })),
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
