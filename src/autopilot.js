import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  appendDecision,
  approvalIsCurrent,
  loadPlan,
  planReadiness,
  planRootOf,
  readAutoState,
  resolveFeature,
  writeAutoState,
} from './roadmap.js'
import { normalizeDspecStage } from './dspec.js'
import { inspectDspecProtocol } from './dspec-protocol.js'
import { nowIso } from './util.js'
import { withFileLock, withLock } from './lock.js'

const REQUIRED_CAPABILITIES = ['structured-blockers', 'structured-questions', 'report-freshness']
const STRUCTURED_GATES_CAPABILITY = 'structured-gates'
const PENDING_TIMEOUT_MS = 60000

export function emptyRun() {
  return {
    state: 'queued',
    sessionId: '',
    pendingAction: null,
    parkedReason: '',
    parkCode: '',
    parkedAt: '',
    actionCompletedAt: '',
    attempts: 0,
    updatedAt: nowIso(),
  }
}

function orderedFeatures(plan) {
  return [...plan.features].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

function isDone(featureId, statuses) {
  return statuses[featureId]?.key === 'done'
}

function isStarted(feature) {
  return Boolean(feature.spec)
}

function dependencyCovered(dep, plan, statuses, queued, selected, active) {
  if (isDone(dep, statuses) || queued.has(dep) || selected.has(dep) || active.has(dep)) return true
  const feature = plan.features.find((item) => item.id === dep)
  return Boolean(feature?.spec)
}

function isActiveRun(run) {
  return Boolean(run) && !['waiting_human', 'error', 'done'].includes(run.state)
}

function parkRun(run, reason, code = '') {
  if (run.state === 'waiting_human' && run.parkedReason === reason && run.parkCode === code) return false
  run.state = 'waiting_human'
  run.parkedReason = reason
  run.parkCode = code
  run.parkedAt = run.parkedAt || nowIso()
  run.updatedAt = nowIso()
  return true
}

function failRun(run, reason, code = '') {
  run.state = 'error'
  run.parkedReason = reason
  run.parkCode = code
  run.updatedAt = nowIso()
  return true
}

function clearPark(run, state) {
  let changed = false
  if (run.state !== state) {
    run.state = state
    changed = true
  }
  if (run.parkedReason || run.parkedAt || run.parkCode) {
    run.parkedReason = ''
    run.parkedAt = ''
    run.parkCode = ''
    changed = true
  }
  if (changed) run.updatedAt = nowIso()
  return changed
}

function bumpGate(state, group, key) {
  state.gates ??= { auto: { build: 0, accept: 0 }, manual: { g1: 0, g2: 0 } }
  state.gates[group] ??= group === 'auto' ? { build: 0, accept: 0 } : { g1: 0, g2: 0 }
  state.gates[group][key] = (Number(state.gates[group][key]) || 0) + 1
}

async function logAuto(workspace, planDir, plan, entry) {
  await appendDecision(workspace, planDir, plan, {
    source: 'autopilot',
    actor: 'dsh-dplan:auto',
    ...entry,
  })
}

function pauseState(state, reason) {
  state.mode = 'manual'
  state.controllerSessionId = null
  state.generation = (state.generation ?? 0) + 1
  state.pausedReason = reason
  return state
}

function gateFail(code, reason) {
  return { ok: false, code, reason }
}

function itemText(item) {
  return item?.message ?? item?.code ?? item?.text ?? item?.question ?? String(item)
}

function exactGateProblem(exact, stage) {
  if (!exact || typeof exact !== 'object') return gateFail('no-exact-status', 'точная стадия dspec недоступна; без неё авторешение небезопасно')
  if (!Number.isInteger(exact.contractVersion) || exact.contractVersion < 1) {
    return gateFail('gate-protocol', 'сервис статуса dspec не сообщил версию контракта')
  }
  const capabilities = Array.isArray(exact.capabilities) ? exact.capabilities : []
  const missingCapabilities = REQUIRED_CAPABILITIES.filter((item) => !capabilities.includes(item))
  if (missingCapabilities.length > 0) {
    return gateFail('gate-protocol', `сервис статуса dspec не поддерживает: ${missingCapabilities.join(', ')}`)
  }
  if (!Array.isArray(exact.blockers) || !Array.isArray(exact.warnings) || !Array.isArray(exact.openQuestions)) {
    return gateFail('gate-protocol', 'статус dspec не содержит структурированных blockers, warnings и openQuestions')
  }
  if (!capabilities.includes(STRUCTURED_GATES_CAPABILITY) || !exact.gates || typeof exact.gates !== 'object') {
    return gateFail('gate-capability', 'сервис статуса dspec не публикует structured-gates; штатный гейт недоступен, нужен человек')
  }
  const open = exact.openQuestions.filter((question) => question && question.blocking !== false && question.resolved !== true)
  if (open.length > 0) return gateFail(stage === 'review' ? 'gate-g2' : 'gate-g1', `открытые вопросы dspec: ${open.slice(0, 2).map(itemText).join('; ')}`)
  if (exact.blockers.length > 0) {
    return gateFail(stage === 'review' ? 'gate-g2' : 'gate-g1', `блокеры dspec: ${exact.blockers.slice(0, 2).map(itemText).join('; ')}`)
  }
  if (stage === 'ready') {
    if (exact.warnings.length > 0) {
      return gateFail('gate-g1', `предупреждения dspec требуют решения: ${exact.warnings.slice(0, 2).map(itemText).join('; ')}`)
    }
    const g1 = exact.gates.g1
    const g1Blockers = Array.isArray(g1?.blockers) ? g1.blockers.filter((item) => item !== null && item !== undefined && item !== '') : []
    if (g1Blockers.length > 0) return gateFail('gate-g1', `штатный гейт Γ1 не готов: ${g1Blockers.slice(0, 2).map(itemText).join('; ')}`)
    if (!g1 || typeof g1 !== 'object' || g1.ready !== true) {
      return gateFail('gate-g1', 'штатный гейт Γ1 не подтвердил готовность к /dspec build')
    }
    return { ok: true, code: '', reason: '' }
  }
  if (stage === 'review') {
    const g2 = exact.gates.g2
    const g2Blockers = Array.isArray(g2?.blockers) ? g2.blockers.filter((item) => item !== null && item !== undefined && item !== '') : []
    if (g2Blockers.length > 0) return gateFail('gate-g2', `штатный гейт Γ2 не готов: ${g2Blockers.slice(0, 2).map(itemText).join('; ')}`)
    if (!g2 || typeof g2 !== 'object' || g2.ready !== true) {
      return gateFail('gate-g2', 'штатный гейт Γ2 не подтвердил готовность к /dspec accept')
    }
    if (g2.reportFresh !== true) return gateFail('gate-g2', 'отчёт проверки отсутствует или устарел')
    if (g2.allPass !== true) return gateFail('gate-g2', 'не все критерии приёмки имеют статус PASS (есть FAIL или NOT TESTED)')
    return { ok: true, code: '', reason: '' }
  }
  return { ok: true, code: '', reason: '' }
}

/**
 * Resolve an auto request into concrete feature IDs without mutating state.
 * Throws on ambiguous input, unknown features, insufficient runnable features or unmet dependencies.
 */
export function planAutoTargets(plan, statuses, state, request) {
  const features = orderedFeatures(plan)
  const queued = new Set(state.queue ?? [])
  const active = new Set(features.filter((f) => f.spec).map((f) => f.id))
  const selected = new Set()
  const kind = request?.kind ?? 'standby'
  const add = (feature) => {
    if (!feature || selected.has(feature.id) || queued.has(feature.id) || active.has(feature.id) || isDone(feature.id, statuses)) return
    selected.add(feature.id)
  }
  const checkDependencies = (feature) => {
    const missing = feature.dependencies.filter((dep) => !dependencyCovered(dep, plan, statuses, queued, selected, active))
    if (missing.length > 0) {
      throw new Error(`фича ${feature.id} зависит от незавершённых фич вне очереди: ${missing.join(', ')}`)
    }
  }

  if (kind === 'standby') return []
  if (kind === 'manual') return []
  if (kind === 'until') {
    if (!request.featureId) throw new Error('не указана целевая фича для auto until')
    const target = resolveFeature(plan, request.featureId)
    for (const feature of features) {
      if (feature.order > target.order) break
      if (isDone(feature.id, statuses) || active.has(feature.id) || queued.has(feature.id)) continue
      selected.add(feature.id)
      checkDependencies(feature)
    }
    return [...selected]
  }
  if (kind === 'only') {
    if (!Array.isArray(request.featureIds) || request.featureIds.length === 0) {
      throw new Error('не указаны фичи для auto only')
    }
    const targets = request.featureIds.map((id) => resolveFeature(plan, id))
    for (const feature of features) {
      if (!targets.some((target) => target.id === feature.id)) continue
      add(feature)
    }
    for (const feature of features) {
      if (selected.has(feature.id)) checkDependencies(feature)
    }
    return [...selected]
  }
  if (kind === 'count') {
    const count = Number(request.count)
    if (!Number.isInteger(count) || count < 1) throw new Error('auto N: N должно быть целым положительным числом')
    for (const feature of features) {
      if (selected.size >= count) break
      if (isDone(feature.id, statuses) || active.has(feature.id) || queued.has(feature.id)) continue
      const missing = feature.dependencies.filter((dep) => !dependencyCovered(dep, plan, statuses, queued, selected, active))
      if (missing.length > 0) continue
      selected.add(feature.id)
    }
    if (selected.size < count) {
      throw new Error(`auto ${count}: найдено только ${selected.size} допустимых незапущенных фич`)
    }
    return [...selected]
  }
  throw new Error(`неизвестный вид авто-очереди: ${kind}`)
}

export function autoApplyRequest(state, request, sessionId, selected) {
  const next = {
    schemaVersion: 2,
    mode: state.mode ?? 'manual',
    controllerSessionId: state.controllerSessionId ?? null,
    autoReturn: state.autoReturn === true,
    generation: Number.isInteger(state.generation) ? state.generation : 0,
    pendingAction: state.pendingAction ?? null,
    pausedReason: state.pausedReason ?? '',
    queue: [...(state.queue ?? [])],
    runs: { ...(state.runs ?? {}) },
    gates: {
      auto: { build: state.gates?.auto?.build ?? 0, accept: state.gates?.auto?.accept ?? 0 },
      manual: { g1: state.gates?.manual?.g1 ?? 0, g2: state.gates?.manual?.g2 ?? 0 },
    },
  }
  if (request?.kind === 'manual') {
    next.mode = 'manual'
    next.controllerSessionId = null
    next.generation += 1
    next.pausedReason = request.reason ?? 'ручной режим'
    return next
  }
  if (next.mode === 'auto' && next.controllerSessionId && next.controllerSessionId !== sessionId) {
    throw new Error(`авторежим уже ведёт сессия ${next.controllerSessionId}`)
  }
  const changing = next.mode !== 'auto' || next.controllerSessionId !== sessionId
  if (changing) next.generation += 1
  for (const [featureId, run] of Object.entries(next.runs)) {
    if (run?.state === 'error') {
      next.runs[featureId] = { ...emptyRun(), state: 'planning', sessionId: run.sessionId ?? '', updatedAt: nowIso() }
    }
  }
  next.mode = 'auto'
  next.controllerSessionId = sessionId
  next.pausedReason = ''
  if (Array.isArray(selected) && selected.length > 0) {
    for (const id of selected) if (!next.queue.includes(id)) next.queue.push(id)
  }
  if (request?.kind === 'standby') {
    if (next.queue.length === 0) next.autoReturn = false
  } else {
    next.autoReturn = true
  }
  return next
}

export function recommendNext(plan, statuses) {
  const features = orderedFeatures(plan)
  const inProgress = features.filter((feature) => {
    const key = statuses[feature.id]?.key
    return key === 'in_progress' || key === 'planned'
  })
  if (inProgress.length > 0) {
    return { kind: 'continue', feature: inProgress[0], reason: 'фича уже запущена — продолжите её в связанной сессии' }
  }
  for (const feature of features) {
    if (statuses[feature.id]?.key === 'done') continue
    const depsDone = feature.dependencies.every((dep) => statuses[dep]?.key === 'done')
    if (depsDone) return { kind: 'start', feature, reason: 'все зависимости завершены' }
  }
  return { kind: 'none', feature: null, reason: 'все фичи завершены' }
}

/**
 * Durable auto worker. A tick only prepares an action under the control lock,
 * executes the DSH command outside it, and applies the outcome only if the
 * generation and approved plan still match.
 */
export class Autopilot {
  constructor(service, config = {}) {
    this.service = service
    this.config = config
    this.activeTicks = new Set()
  }

  planDir(options = {}) {
    return options.planDir ?? this.service.config.planDir
  }

  withControl(workspace, planId, planDir, fn) {
    const key = `auto:${path.resolve(workspace)}:${planDir}:${planId}`
    const lockDir = path.join(planRootOf(workspace, planDir), '.dplan', 'locks', `auto-${planId}`)
    return withLock(key, () => withFileLock(lockDir, fn))
  }

  async setMode(workspace, planId, sessionId, request, options = {}) {
    const planDir = this.planDir(options)
    return this.withControl(workspace, planId, planDir, async () => {
      const plan = await loadPlan(workspace, planId, { planDir })
      let state
      try {
        state = await readAutoState(workspace, planDir, plan)
      } catch (error) {
        if (request.kind !== 'manual') throw error
        state = {
          schemaVersion: 2, mode: 'auto', controllerSessionId: null, autoReturn: false,
          generation: 0, pendingAction: null, queue: [], runs: {},
        }
      }
      if (request.kind !== 'manual') {
        const protocol = inspectDspecProtocol(this.service.ctx)
        if (!protocol.ok) {
          if (state.mode === 'auto') {
            pauseState(state, `dspecProtocol: ${protocol.reason}; автоматические действия остановлены`)
            state.pendingAction = null
            await writeAutoState(workspace, planDir, plan, state)
          }
          throw new Error(`авторежим недоступен: ${protocol.reason}`)
        }
        if (!approvalIsCurrent(plan)) throw new Error('план не одобрен в текущей ревизии — сначала Approve через /dplan')
        if (plan.features.length === 0) throw new Error('в плане нет фич')
        const readiness = planReadiness(plan)
        if (!readiness.ok) {
          throw new Error(`план не готов к авторежиму: ${readiness.errors.slice(0, 4).map((item) => item.message).join('; ')}`)
        }
      }
      const statuses = request.kind === 'manual' ? {} : await this.service.statuses(workspace, planId, { planDir })
      const selected = planAutoTargets(plan, statuses, state, request)
      const next = autoApplyRequest(state, request, sessionId, selected)
      await writeAutoState(workspace, planDir, plan, next)
      this.service.kickAuto(workspace, planId, { planDir })
      return { state: next, selected, plan }
    })
  }

  async tick(workspace, planId, options = {}) {
    const planDir = this.planDir(options)
    const key = `${path.resolve(workspace)}:${planDir}:${planId}`
    if (this.activeTicks.has(key)) return { changed: false, reason: 'already-running' }
    this.activeTicks.add(key)
    try {
      const prepared = await this.withControl(workspace, planId, planDir, () =>
        this.prepareTick(workspace, planId, planDir, options))
      if (!prepared.action) return prepared
      return await this.executeAction(workspace, planId, planDir, prepared)
    } finally {
      this.activeTicks.delete(key)
    }
  }

  async prepareTick(workspace, planId, planDir, options) {
    let plan = await loadPlan(workspace, planId, { planDir })
    let state = await readAutoState(workspace, planDir, plan)
    if (state.mode !== 'auto') return { changed: false, reason: 'manual', state }
    let changed = false
    const nowMs = Date.now()
    const park = async (featureId, run, reason, code) => {
      if (!parkRun(run, reason, code)) return false
      run.updatedAt = nowIso()
      changed = true
      if (code === 'gate-g1') bumpGate(state, 'manual', 'g1')
      else if (code === 'gate-g2') bumpGate(state, 'manual', 'g2')
      await logAuto(workspace, planDir, plan, {
        featureId,
        event: 'park',
        trigger: code,
        decision: `фича ${featureId} припаркована (${code})`,
        rationale: reason,
      })
      return true
    }

    const protocol = inspectDspecProtocol(this.service.ctx)
    if (!protocol.ok) {
      const reason = `dspecProtocol: ${protocol.reason}; автоматические действия остановлены`
      pauseState(state, reason)
      state.pendingAction = null
      await logAuto(workspace, planDir, plan, {
        event: 'protocol-manual',
        trigger: 'dspecProtocol',
        decision: 'авторежим переведён в ручной',
        rationale: reason,
      })
      await writeAutoState(workspace, planDir, plan, state)
      return { changed: true, state, reason: 'protocol-manual', action: null }
    }

    if (state.pendingAction) {
      const pending = state.pendingAction
      const started = Date.parse(pending.startedAt ?? '')
      const age = Number.isFinite(started) ? nowMs - started : PENDING_TIMEOUT_MS
      if (age < PENDING_TIMEOUT_MS) return { changed: false, reason: 'action-in-flight', state }
      if (pending.kind === 'start' || pending.kind === 'continue') {
        // Starting and attaching a clean chat are idempotent: recompute safely.
        state.pendingAction = null
        await writeAutoState(workspace, planDir, plan, state)
        changed = true
      } else {
        const resolved = await this.service.statusesDetailed(workspace, planId, { planDir })
        const feature = plan.features.find((item) => item.id === pending.featureId)
        const raw = feature ? resolved.statuses?.[feature.id]?.raw : undefined
        const stage = normalizeDspecStage(raw?.stage)
        const completed = pending.command === '/dspec accept'
          ? stage === 'done'
          : ['working', 'review', 'done'].includes(stage)
        const run = state.runs[pending.featureId] ?? { ...emptyRun(), state: 'planning', sessionId: feature?.spec?.sessionId ?? '' }
        state.pendingAction = null
        if (completed) {
          run.state = stage === 'done' ? 'done' : (pending.runStateAfter ?? 'implementing')
          clearPark(run, run.state)
          run.updatedAt = nowIso()
        } else {
          failRun(run, 'не удалось подтвердить результат незавершённой команды после сбоя; проверьте спеку и повторите /dplan auto', 'pending-unknown')
          await logAuto(workspace, planDir, plan, {
            featureId: pending.featureId,
            event: 'no-progress',
            trigger: 'pending-unknown',
            decision: 'результат незавершённой команды не подтверждён',
            rationale: run.parkedReason,
          })
        }
        state.runs[pending.featureId] = run
        changed = true
        await writeAutoState(workspace, planDir, plan, state)
        return { changed: true, state, reason: 'pending-reconciled', action: null }
      }
    }

    if (!approvalIsCurrent(plan) || !planReadiness(plan).ok) {
      const readiness = planReadiness(plan)
      const reason = !approvalIsCurrent(plan)
        ? 'одобрение плана устарело после редактирования'
        : `план не готов к авторежиму: ${readiness.errors.slice(0, 3).map((item) => item.message).join('; ')}`
      pauseState(state, reason)
      state.pendingAction = null
      await writeAutoState(workspace, planDir, plan, state)
      return { changed: true, state, reason: 'paused', action: null }
    }

    const resolved = await this.service.statusesDetailed(workspace, planId, { planDir })
    plan = resolved.plan
    const statuses = resolved.statuses
    let runnable = false
    let action = null

    for (const feature of orderedFeatures(plan)) {
      const statusKey = statuses[feature.id]?.key ?? 'new'
      if (!feature.spec || statusKey === 'done') {
        const run = state.runs[feature.id]
        if (statusKey === 'done' && run && run.state !== 'done') {
          run.state = 'done'
          run.parkedReason = ''
          run.updatedAt = nowIso()
          changed = true
        }
        continue
      }
      if (!state.runs[feature.id]) {
        state.runs[feature.id] = { ...emptyRun(), state: 'planning', sessionId: feature.spec.sessionId, updatedAt: nowIso() }
        changed = true
      }
      const run = state.runs[feature.id]
      if (feature.spec.sessionId && run.sessionId !== feature.spec.sessionId) {
        run.sessionId = feature.spec.sessionId
        changed = true
      }
      if (run.state === 'error') continue

      const session = await this.service.featureSessionState(workspace, feature, { planDir })
      if (session?.unreadable) {
        await park(
          feature.id,
          run,
          `сессия фичи нечитаема: ${session.reason}; ссылка ${feature.spec.sessionId || '—'} сохранена; продолжить в новом чистом чате: /dplan continue ${feature.id}`,
          'session-unreadable',
        )
        continue
      }
      if (session?.running) {
        runnable = true
        const nextState = statusKey === 'in_progress' ? 'implementing' : 'planning'
        if (run.state === 'waiting_human' || run.state === 'planning') {
          if (clearPark(run, nextState)) changed = true
        }
        continue
      }
      if (Array.isArray(session?.pendingInput) && session.pendingInput.length > 0) {
        const reason = session.pendingInput.includes('question')
          ? 'сессия задала вопрос — ответ за человеком или авто-арбитром'
          : `сессия ждёт подтверждения: ${session.pendingInput.join(', ')}`
        await park(feature.id, run, reason, 'pending-input')
        continue
      }

      const exact = await this.service.exactDspecStatus(workspace, feature, resolved)
      if (!exact) {
        await park(feature.id, run, 'точная стадия dspec недоступна; без неё авторешение небезопасно', 'no-exact-status')
        continue
      }
      const stage = normalizeDspecStage(exact.stage)
      if (!session) {
        if (stage === 'ready' || stage === 'review') {
          action = {
            id: randomUUID(),
            kind: 'continue',
            featureId: feature.id,
            generation: state.generation ?? 0,
            revision: plan.revision,
            startedAt: nowIso(),
          }
          break
        }
        await park(feature.id, run, `сессия фичи недоступна; для продолжения в новом чистом чате нужен человек: /dplan continue ${feature.id}`, 'no-session')
        continue
      }
      const completedAge = run.actionCompletedAt ? nowMs - Date.parse(run.actionCompletedAt) : Infinity

      if (stage === 'ready') {
        if (run.state === 'implementing' && run.actionCompletedAt && completedAge < PENDING_TIMEOUT_MS) {
          runnable = true
          continue
        }
        if (run.state === 'implementing' && run.actionCompletedAt && completedAge >= PENDING_TIMEOUT_MS) {
          failRun(run, '/dspec build завершился, но стадия не изменилась; нужен человек и повторный /dplan auto', 'stalled-build')
          changed = true
          await logAuto(workspace, planDir, plan, {
            featureId: feature.id,
            event: 'no-progress',
            trigger: 'stalled-build',
            decision: '/dspec build не изменил стадию',
            rationale: run.parkedReason,
          })
          continue
        }
        const problem = exactGateProblem(exact, 'ready')
        if (!problem.ok) {
          await park(feature.id, run, `Г1 требует решения человека: ${problem.reason}`, problem.code)
          continue
        }
        action = {
          id: randomUUID(),
          kind: 'command',
          featureId: feature.id,
          command: '/dspec build',
          fromStage: 'ready',
          runStateAfter: 'implementing',
          generation: state.generation ?? 0,
          revision: plan.revision,
          startedAt: nowIso(),
        }
        break
      }

      if (stage === 'review') {
        if (run.state === 'reviewing_g2' && run.actionCompletedAt && completedAge < PENDING_TIMEOUT_MS) {
          runnable = true
          continue
        }
        if (run.state === 'reviewing_g2' && run.actionCompletedAt && completedAge >= PENDING_TIMEOUT_MS) {
          failRun(run, '/dspec accept завершился, но стадия не изменилась; нужен человек и повторный /dplan auto', 'stalled-accept')
          changed = true
          await logAuto(workspace, planDir, plan, {
            featureId: feature.id,
            event: 'no-progress',
            trigger: 'stalled-accept',
            decision: '/dspec accept не изменил стадию',
            rationale: run.parkedReason,
          })
          continue
        }
        const problem = exactGateProblem(exact, 'review')
        if (!problem.ok) {
          await park(feature.id, run, `Г2 требует решения человека: ${problem.reason}`, problem.code)
          continue
        }
        action = {
          id: randomUUID(),
          kind: 'command',
          featureId: feature.id,
          command: '/dspec accept',
          fromStage: 'review',
          runStateAfter: 'reviewing_g2',
          generation: state.generation ?? 0,
          revision: plan.revision,
          startedAt: nowIso(),
        }
        break
      }

      if (run.state !== 'waiting_human') {
        const reason = stage === 'draft'
          ? 'планирование dspec не готово к Г1 — нужен человек или продолжение планирования'
          : `стадия ${stage} требует ручного решения`
        await park(feature.id, run, reason, `stage-${stage}`)
      }
    }

    if (!action) {
      const activeRuns = Object.values(state.runs).some(isActiveRun)
      if (!activeRuns && !runnable && state.queue.length > 0) {
        for (let index = 0; index < state.queue.length; index += 1) {
          const featureId = state.queue[index]
          const feature = plan.features.find((item) => item.id === featureId)
          if (!feature || statuses[featureId]?.key === 'done' || feature.spec) {
            state.queue.splice(index, 1)
            index -= 1
            changed = true
            continue
          }
          const depsDone = feature.dependencies.every((dep) => statuses[dep]?.key === 'done')
          if (!depsDone) continue
          if (state.runs[featureId]?.state === 'error') continue
          action = {
            id: randomUUID(),
            kind: 'start',
            featureId,
            generation: state.generation ?? 0,
            revision: plan.revision,
            startedAt: nowIso(),
          }
          break
        }
      }
    }

    if (action) {
      state.pendingAction = action
      changed = true
    } else {
      const activeRuns = Object.values(state.runs).some(isActiveRun)
      const allDone = plan.features.length > 0 && plan.features.every((feature) => statuses[feature.id]?.key === 'done')
      if (state.autoReturn && state.queue.length === 0 && allDone && !activeRuns && !runnable) {
        state.mode = 'manual'
        state.controllerSessionId = null
        state.autoReturn = false
        state.generation = (state.generation ?? 0) + 1
        state.pausedReason = ''
        changed = true
      }
    }

    if (changed) await writeAutoState(workspace, planDir, plan, state)
    return { changed, state, statuses, action, plan }
  }

  async executeAction(workspace, planId, planDir, prepared) {
    const { action, plan } = prepared
    const preflight = await this.withControl(workspace, planId, planDir, async () => {
      const current = await loadPlan(workspace, planId, { planDir })
      const state = await readAutoState(workspace, planDir, current)
      const protocol = inspectDspecProtocol(this.service.ctx)
      if (!protocol.ok) {
        if (state.mode === 'auto') {
          pauseState(state, `dspecProtocol: ${protocol.reason}; автоматические действия остановлены`)
        }
        state.pendingAction = null
        const run = state.runs[action.featureId]
          ?? { ...emptyRun(), state: 'planning', sessionId: current.features.find((item) => item.id === action.featureId)?.spec?.sessionId ?? '' }
        parkRun(run, `dspecProtocol: ${protocol.reason}; команда не отправлена`, 'protocol-manual')
        run.updatedAt = nowIso()
        state.runs[action.featureId] = run
        await logAuto(workspace, planDir, current, {
          featureId: action.featureId,
          event: 'protocol-manual',
          trigger: action.kind,
          decision: 'команда не отправлена: dspecProtocol недоступен',
          rationale: `dspecProtocol: ${protocol.reason}`,
        })
        await writeAutoState(workspace, planDir, current, state)
        return 'manual'
      }
      const valid = state.mode === 'auto'
        && state.pendingAction?.id === action.id
        && approvalIsCurrent(current)
        && current.revision === action.revision
      return valid ? 'valid' : 'invalid'
    })
    if (preflight === 'manual') {
      return { changed: true, reason: 'protocol-manual', action: null }
    }
    if (preflight !== 'valid') {
      await this.withControl(workspace, planId, planDir, async () => {
        const current = await loadPlan(workspace, planId, { planDir })
        const state = await readAutoState(workspace, planDir, current)
        if (state.pendingAction?.id === action.id) {
          state.pendingAction = null
          const protocol = inspectDspecProtocol(this.service.ctx)
          if (!protocol.ok && state.mode === 'auto') {
            pauseState(state, `dspecProtocol: ${protocol.reason}; автоматические действия остановлены`)
            const run = state.runs[action.featureId]
              ?? { ...emptyRun(), state: 'planning', sessionId: current.features.find((item) => item.id === action.featureId)?.spec?.sessionId ?? '' }
            parkRun(run, `dspecProtocol: ${protocol.reason}; команда не отправлена`, 'protocol-manual')
            run.updatedAt = nowIso()
            state.runs[action.featureId] = run
            await logAuto(workspace, planDir, current, {
              featureId: action.featureId,
              event: 'protocol-manual',
              trigger: action.kind,
              decision: 'команда отменена до отправки: dspecProtocol недоступен',
              rationale: `dspecProtocol: ${protocol.reason}`,
            })
          }
          await writeAutoState(workspace, planDir, current, state)
        }
      })
      return { changed: true, reason: 'cancelled-before-dispatch', action: null }
    }

    if (action.kind === 'start') {
      const result = await this.service.startFeature(workspace, planId, action.featureId, { planDir, auto: true })
      return this.withControl(workspace, planId, planDir, async () => {
        const current = await loadPlan(workspace, planId, { planDir })
        const state = await readAutoState(workspace, planDir, current)
        let changed = false
        if (state.pendingAction?.id === action.id) {
          state.pendingAction = null
          changed = true
        }
        const feature = current.features.find((item) => item.id === action.featureId)
        const run = state.runs[action.featureId]
          ?? { ...emptyRun(), state: 'planning', sessionId: feature?.spec?.sessionId ?? '' }
        state.runs[action.featureId] = run
        const protocol = inspectDspecProtocol(this.service.ctx)
        if (state.mode === 'auto' && !protocol.ok) {
          pauseState(state, `dspecProtocol: ${protocol.reason}; результат команды не применён автоматически`)
          parkRun(run, `dspecProtocol: ${protocol.reason}; проверьте результат запуска`, 'protocol-manual')
          run.updatedAt = nowIso()
          await logAuto(workspace, planDir, current, {
            featureId: action.featureId,
            event: 'protocol-manual',
            trigger: 'start',
            decision: 'результат запуска не применён автоматически',
            rationale: `dspecProtocol: ${protocol.reason}`,
          })
        } else if (result.ok) {
          const index = state.queue.indexOf(action.featureId)
          if (index !== -1) { state.queue.splice(index, 1); changed = true }
          state.runs[action.featureId] = {
            ...emptyRun(),
            state: 'planning',
            sessionId: result.sessionId ?? feature?.spec?.sessionId ?? '',
            actionCompletedAt: '',
            updatedAt: nowIso(),
          }
          await logAuto(workspace, planDir, current, {
            featureId: action.featureId,
            event: 'start',
            trigger: 'auto-start',
            decision: `запущена фича ${action.featureId} в сессии ${result.sessionId ?? feature?.spec?.sessionId ?? '—'}`,
            rationale: 'очередь auto, зависимости и одобрение плана подтверждены',
          })
          changed = true
        } else {
          run.state = 'error'
          run.parkedReason = result.text ?? 'ошибка запуска'
          run.parkCode = 'start-failed'
          run.attempts = (run.attempts ?? 0) + 1
          run.updatedAt = nowIso()
          state.runs[action.featureId] = run
          changed = true
        }
        if (changed) await writeAutoState(workspace, planDir, current, state)
        return { ok: result.ok, changed, state, result }
      })
    }

    if (action.kind === 'continue') {
      const result = await this.service.continueFeature(workspace, planId, action.featureId, { planDir, auto: true })
      return this.withControl(workspace, planId, planDir, async () => {
        const current = await loadPlan(workspace, planId, { planDir })
        const state = await readAutoState(workspace, planDir, current)
        if (state.pendingAction?.id !== action.id) return { changed: false, state, reason: 'pending-action-replaced' }
        state.pendingAction = null
        let changed = true
        const feature = current.features.find((item) => item.id === action.featureId)
        const run = state.runs[action.featureId]
          ?? { ...emptyRun(), state: 'planning', sessionId: feature?.spec?.sessionId ?? '' }
        state.runs[action.featureId] = run
        const protocol = inspectDspecProtocol(this.service.ctx)
        if (state.mode === 'auto' && !protocol.ok) {
          pauseState(state, `dspecProtocol: ${protocol.reason}; результат продолжения не применён автоматически`)
          parkRun(run, `dspecProtocol: ${protocol.reason}; проверьте привязку чата`, 'protocol-manual')
          run.updatedAt = nowIso()
          await logAuto(workspace, planDir, current, {
            featureId: action.featureId,
            event: 'protocol-manual',
            trigger: 'continue',
            decision: 'результат продолжения не применён автоматически',
            rationale: `dspecProtocol: ${protocol.reason}`,
          })
          await writeAutoState(workspace, planDir, current, state)
          return { changed, state, result, reason: 'protocol-manual' }
        }
        const sameGeneration = state.mode === 'auto' && state.generation === action.generation
        const currentApproval = approvalIsCurrent(current) && planReadiness(current).ok && current.revision === action.revision
        if (!sameGeneration) {
          run.parkedReason = 'продолжение завершилось после смены режима; результат не применяется автоматически'
          run.parkCode = 'mode-changed'
          run.updatedAt = nowIso()
        } else if (!currentApproval) {
          pauseState(state, 'одобрение плана устарело во время продолжения')
          parkRun(run, 'одобрение плана изменилось во время авто-действия; проверьте результат', 'approval-changed')
          run.updatedAt = nowIso()
        } else if (result.ok) {
          run.sessionId = result.sessionId ?? feature?.spec?.sessionId ?? run.sessionId
          clearPark(run, 'planning')
          run.actionCompletedAt = ''
          run.updatedAt = nowIso()
        } else {
          failRun(run, `не удалось продолжить спеку в новом чате: ${result.text}`, 'continue-failed')
          run.updatedAt = nowIso()
        }
        await writeAutoState(workspace, planDir, current, state)
        return { changed, state, result, reason: result.ok ? 'ok' : 'continue-failed' }
      })
    }

    const feature = plan.features.find((item) => item.id === action.featureId)
    const result = feature
      ? await this.service.runFeatureCommand(workspace, feature, action.command, { signal: new AbortController().signal })
      : { ok: false, text: 'фича исчезла из плана до выполнения команды' }
    return this.withControl(workspace, planId, planDir, async () => {
      const current = await loadPlan(workspace, planId, { planDir })
      const state = await readAutoState(workspace, planDir, current)
      if (state.pendingAction?.id !== action.id) return { changed: false, state, reason: 'pending-action-replaced' }
      state.pendingAction = null
      let changed = true
      const run = state.runs[action.featureId] ?? { ...emptyRun(), state: 'planning', sessionId: feature?.spec?.sessionId ?? '' }
      state.runs[action.featureId] = run
      const protocol = inspectDspecProtocol(this.service.ctx)
      if (state.mode === 'auto' && !protocol.ok) {
        pauseState(state, `dspecProtocol: ${protocol.reason}; результат команды не применён автоматически`)
        parkRun(run, `dspecProtocol: ${protocol.reason}; проверьте результат команды`, 'protocol-manual')
        run.updatedAt = nowIso()
        await logAuto(workspace, planDir, current, {
          featureId: action.featureId,
          event: 'protocol-manual',
          trigger: action.command,
          decision: 'результат команды не применён автоматически',
          rationale: `dspecProtocol: ${protocol.reason}`,
        })
        await writeAutoState(workspace, planDir, current, state)
        return { changed, state, result, reason: 'protocol-manual' }
      }
      const sameGeneration = state.mode === 'auto' && state.generation === action.generation
      const currentApproval = approvalIsCurrent(current) && planReadiness(current).ok && current.revision === action.revision
      if (!sameGeneration) {
        run.parkedReason = 'команда завершилась после смены режима; результат не применяется автоматически'
        run.parkCode = 'mode-changed'
        run.updatedAt = nowIso()
      } else if (!currentApproval) {
        pauseState(state, 'одобрение плана устарело во время выполнения команды')
        parkRun(run, 'одобрение плана изменилось во время авто-действия; проверьте результат', 'approval-changed')
        run.updatedAt = nowIso()
      } else if (result.ok) {
        const event = action.command === '/dspec build' ? 'build' : 'accept'
        clearPark(run, action.runStateAfter)
        run.actionCompletedAt = nowIso()
        run.updatedAt = nowIso()
        bumpGate(state, 'auto', event)
        await logAuto(workspace, planDir, current, {
          featureId: action.featureId,
          event,
          trigger: action.fromStage === 'ready' ? 'Г1' : 'Г2',
          decision: action.command === '/dspec build' ? 'запущен /dspec build' : 'выполнен /dspec accept',
          rationale: 'структурированный статус dspec чист, блокировок и вопросов нет',
        })
      } else {
        failRun(run, `не удалось выполнить ${action.command}: ${result.text}`, 'command-failed')
        run.updatedAt = nowIso()
      }
      await writeAutoState(workspace, planDir, current, state)
      return { changed, state, result, reason: result.ok ? 'ok' : 'command-failed' }
    })
  }
}
