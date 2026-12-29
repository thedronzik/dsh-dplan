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
import { nowIso } from './util.js'
import { withFileLock, withLock } from './lock.js'

const REQUIRED_CAPABILITIES = ['structured-blockers', 'structured-questions', 'report-freshness']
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

function pauseState(state, reason) {
  state.mode = 'manual'
  state.controllerSessionId = null
  state.generation = (state.generation ?? 0) + 1
  state.pausedReason = reason
  return state
}

function exactGateProblem(exact, stage) {
  if (!exact || typeof exact !== 'object') return 'точная стадия dspec недоступна; без неё авторешение небезопасно'
  if (!Number.isInteger(exact.contractVersion) || exact.contractVersion < 1) {
    return 'сервис статуса dspec не сообщил версию контракта'
  }
  const capabilities = Array.isArray(exact.capabilities) ? exact.capabilities : []
  const missingCapabilities = REQUIRED_CAPABILITIES.filter((item) => !capabilities.includes(item))
  if (missingCapabilities.length > 0) {
    return `сервис статуса dspec не поддерживает: ${missingCapabilities.join(', ')}`
  }
  if (!Array.isArray(exact.blockers) || !Array.isArray(exact.warnings) || !Array.isArray(exact.openQuestions)) {
    return 'статус dspec не содержит структурированных blockers, warnings и openQuestions'
  }
  const open = exact.openQuestions.filter((question) => question && question.blocking !== false && question.resolved !== true)
  if (open.length > 0) return `открытые вопросы dspec: ${open.slice(0, 2).map((item) => item.text ?? item.question ?? item.id).join('; ')}`
  if (exact.blockers.length > 0) {
    return `блокеры dspec: ${exact.blockers.slice(0, 2).map((item) => item.message ?? item.code ?? String(item)).join('; ')}`
  }
  if (exact.warnings.length > 0) {
    return `предупреждения dspec требуют решения: ${exact.warnings.slice(0, 2).map((item) => item.message ?? item.code ?? String(item)).join('; ')}`
  }
  if (stage === 'review' && exact.gates?.g2?.reportFresh !== true) {
    return 'отчёт проверки отсутствует или устарел'
  }
  return null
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

    if (state.pendingAction) {
      const pending = state.pendingAction
      const started = Date.parse(pending.startedAt ?? '')
      const age = Number.isFinite(started) ? nowMs - started : PENDING_TIMEOUT_MS
      if (age < PENDING_TIMEOUT_MS) return { changed: false, reason: 'action-in-flight', state }
      if (pending.kind === 'start') {
        // Starting is idempotent: safe to retry the same feature/session.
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
      if (!session) {
        if (parkRun(run, 'сессия фичи недоступна', 'no-session')) { run.updatedAt = nowIso(); changed = true }
        continue
      }
      if (session.running) {
        runnable = true
        const nextState = statusKey === 'in_progress' ? 'implementing' : 'planning'
        if (run.state === 'waiting_human' || run.state === 'planning') {
          if (clearPark(run, nextState)) changed = true
        }
        continue
      }
      if (Array.isArray(session.pendingInput) && session.pendingInput.length > 0) {
        const reason = session.pendingInput.includes('question')
          ? 'сессия задала вопрос — ответ за человеком или авто-арбитром'
          : `сессия ждёт подтверждения: ${session.pendingInput.join(', ')}`
        if (parkRun(run, reason, 'pending-input')) changed = true
        continue
      }

      const exact = await this.service.exactDspecStatus(workspace, feature, resolved)
      if (!exact) {
        if (parkRun(run, 'точная стадия dspec недоступна; без неё авторешение небезопасно', 'no-exact-status')) changed = true
        continue
      }
      const stage = normalizeDspecStage(exact.stage)
      const completedAge = run.actionCompletedAt ? nowMs - Date.parse(run.actionCompletedAt) : Infinity

      if (stage === 'ready') {
        if (run.state === 'implementing' && run.actionCompletedAt && completedAge < PENDING_TIMEOUT_MS) {
          runnable = true
          continue
        }
        if (run.state === 'implementing' && run.actionCompletedAt && completedAge >= PENDING_TIMEOUT_MS) {
          failRun(run, '/dspec build завершился, но стадия не изменилась; нужен человек и повторный /dplan auto', 'stalled-build')
          changed = true
          continue
        }
        const problem = exactGateProblem(exact, 'ready')
        if (problem) {
          if (parkRun(run, `Г1 требует решения человека: ${problem}`, 'gate-g1')) changed = true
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
          continue
        }
        const problem = exactGateProblem(exact, 'review')
        if (problem) {
          if (parkRun(run, `Г2 требует решения человека: ${problem}`, 'gate-g2')) changed = true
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
        if (parkRun(run, reason, `stage-${stage}`)) changed = true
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
      if (state.autoReturn && !activeRuns && !runnable) {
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
    const stillValid = await this.withControl(workspace, planId, planDir, async () => {
      const current = await loadPlan(workspace, planId, { planDir })
      const state = await readAutoState(workspace, planDir, current)
      return state.mode === 'auto'
        && state.pendingAction?.id === action.id
        && approvalIsCurrent(current)
        && current.revision === action.revision
    })
    if (!stillValid) {
      await this.withControl(workspace, planId, planDir, async () => {
        const current = await loadPlan(workspace, planId, { planDir })
        const state = await readAutoState(workspace, planDir, current)
        if (state.pendingAction?.id === action.id) {
          state.pendingAction = null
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
        if (result.ok) {
          const index = state.queue.indexOf(action.featureId)
          if (index !== -1) { state.queue.splice(index, 1); changed = true }
          state.runs[action.featureId] = {
            ...emptyRun(),
            state: 'planning',
            sessionId: result.sessionId ?? feature?.spec?.sessionId ?? '',
            actionCompletedAt: '',
            updatedAt: nowIso(),
          }
          changed = true
        } else {
          const run = state.runs[action.featureId] ?? { ...emptyRun(), state: 'planning', sessionId: feature?.spec?.sessionId ?? '' }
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
        clearPark(run, action.runStateAfter)
        run.actionCompletedAt = nowIso()
        run.updatedAt = nowIso()
        await appendDecision(workspace, planDir, current, {
          featureId: action.featureId,
          trigger: action.fromStage === 'ready' ? 'Г1' : 'Г2',
          decision: action.command === '/dspec build' ? 'запущен /dspec build' : 'выполнен /dspec accept',
          rationale: 'структурированный статус dspec чист, блокировок и вопросов нет',
          source: 'dspecStatus',
          actor: 'dsh-dplan:auto',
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
