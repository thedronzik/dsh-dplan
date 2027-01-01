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
import { evaluateGate } from './gate-policy.js'
export { evaluateGate }
import { recentTransportCount, recordTransportRetry } from './auto-telemetry.js'
import { claimProjectRefresh, clearFailedProjectRefresh, finishProjectRefresh, refreshKeyOf, releaseProjectRefreshClaim } from './project-refresh.js'

const PENDING_TIMEOUT_MS = 60000

export function emptyRun() {
  return {
    state: 'queued',
    sessionId: '',
    pendingAction: null,
    parkedReason: '',
    parkCode: '',
    parkKey: '',
    parkKind: '',
    parkKinds: [],
    parkStage: '',
    parkedAt: '',
    stageStableSince: '',
    stageStableKey: '',
    stageStableTicks: 0,
    actionCompletedAt: '',
    actionCounts: { refresh: 0, build: 0, accept: 0 },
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

function actionKindOf(action) {
  if (action?.kind === 'refresh') return 'refresh'
  if (action?.kind === 'command' && action.command === '/dspec build') return 'build'
  if (action?.kind === 'command' && action.command === '/dspec accept') return 'accept'
  return ''
}

function actionCount(run, kind) {
  return Number(run?.actionCounts?.[kind]) || 0
}

function ensureRunCollections(run) {
  run.actionCounts ??= { refresh: 0, build: 0, accept: 0 }
  for (const kind of ['refresh', 'build', 'accept']) run.actionCounts[kind] = actionCount(run, kind)
  run.autoActions = Array.isArray(run.autoActions) ? run.autoActions : []
  run.parkKinds = Array.isArray(run.parkKinds) ? run.parkKinds : []
}

function parkRun(run, reason, code = '', key = '', park = {}) {
  const parkKey = key || code || reason
  if (run.state === 'waiting_human' && run.parkKey === parkKey) return false
  run.state = 'waiting_human'
  run.parkedReason = reason
  run.parkCode = code
  run.parkKey = parkKey
  run.parkKind = park.kind || ''
  run.parkKinds = Array.isArray(park.kinds) && park.kinds.length > 0 ? park.kinds : (park.kind ? [park.kind] : [])
  run.parkStage = park.stage || ''
  run.parkedAt = nowIso()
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
  if (run.parkedReason || run.parkedAt || run.parkCode || run.parkKey) {
    run.parkedReason = ''
    run.parkedAt = ''
    run.parkCode = ''
    run.parkKey = ''
    run.parkKind = ''
    run.parkKinds = []
    run.parkStage = ''
    changed = true
  }
  if (changed) run.updatedAt = nowIso()
  return changed
}

function bumpGate(state, group, key) {
  state.gates ??= { auto: { build: 0, accept: 0 }, manual: { g1: 0, g2: 0 }, parks: { g1: 0, g2: 0 } }
  state.gates[group] ??= group === 'auto' ? { build: 0, accept: 0 } : group === 'parks' ? { g1: 0, g2: 0 } : { g1: 0, g2: 0 }
  state.gates[group][key] = (Number(state.gates[group][key]) || 0) + 1
}

function bumpPark(state, code, kind) {
  state.parks ??= { total: 0, byKind: {}, byCode: {} }
  state.parks.total = (Number(state.parks.total) || 0) + 1
  state.parks.byKind ??= {}
  state.parks.byCode ??= {}
  const label = kind || 'error'
  state.parks.byKind[label] = (Number(state.parks.byKind[label]) || 0) + 1
  state.parks.byCode[code || 'unknown'] = (Number(state.parks.byCode[code || 'unknown']) || 0) + 1
  if (code === 'gate-g1') bumpGate(state, 'parks', 'g1')
  else if (code === 'gate-g2') bumpGate(state, 'parks', 'g2')
}

function parkWithMetrics(state, run, reason, code, key = code, park = {}) {
  const changed = parkRun(run, reason, code, key, park)
  if (changed) bumpPark(state, code, park.kind || 'error')
  return changed
}

async function logAuto(workspace, planDir, plan, entry) {
  await appendDecision(workspace, planDir, plan, {
    source: 'autopilot',
    actor: 'dsh-dplan:auto',
    ...entry,
  })
}

function pauseState(state, reason, stopReason = '') {
  state.mode = 'manual'
  state.controllerSessionId = null
  state.generation = (state.generation ?? 0) + 1
  state.pausedReason = reason
  state.stopReason = stopReason
  return state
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
    stopReason: state.stopReason ?? '',
    queue: [...(state.queue ?? [])],
    runs: { ...(state.runs ?? {}) },
    gates: {
      auto: { build: state.gates?.auto?.build ?? 0, accept: state.gates?.auto?.accept ?? 0 },
      manual: { g1: state.gates?.manual?.g1 ?? 0, g2: state.gates?.manual?.g2 ?? 0 },
      parks: { g1: state.gates?.parks?.g1 ?? 0, g2: state.gates?.parks?.g2 ?? 0 },
    },
    parks: {
      total: Number(state.parks?.total) || 0,
      byKind: { ...(state.parks?.byKind ?? {}) },
      byCode: { ...(state.parks?.byCode ?? {}) },
    },
    transport: {
      total: Number(state.transport?.total) || 0,
      byFeature: { ...(state.transport?.byFeature ?? {}) },
      bySession: { ...(state.transport?.bySession ?? {}) },
      recent: [],
    },
  }
  if (request?.kind === 'manual') {
    next.mode = 'manual'
    next.controllerSessionId = null
    next.generation += 1
    next.pausedReason = request.reason ?? 'ручной режим'
    next.stopReason = 'operator-manual'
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
  next.stopReason = ''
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
            pauseState(state, `dspecProtocol: ${protocol.reason}; автоматические действия остановлены`, 'protocol-incompatible')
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
      if (request.kind !== 'manual') await clearFailedProjectRefresh(workspace, planDir)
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

  async reconcileManualContinue(workspace, planId, featureId, oldSessionId, newSessionId, options = {}) {
    if (!newSessionId) return false
    const planDir = this.planDir(options)
    return this.withControl(workspace, planId, planDir, async () => {
      const plan = await loadPlan(workspace, planId, { planDir })
      const state = await readAutoState(workspace, planDir, plan)
      const run = state.runs[featureId]
      if (!run || state.mode !== 'auto') return false
      if (run.sessionId !== oldSessionId && !['session-unreadable', 'no-session'].includes(run.parkCode)) return false
      const changed = run.sessionId !== newSessionId || run.state !== 'planning' || Boolean(run.parkCode || run.parkKey)
      if (!changed) return false
      run.sessionId = newSessionId
      clearPark(run, 'planning')
      run.updatedAt = nowIso()
      if (options.auto !== true) {
        await logAuto(workspace, planDir, plan, {
          featureId,
          event: 'continue',
          trigger: 'manual-continue',
          decision: `фича ${featureId} продолжена в новом чате ${newSessionId}`,
          rationale: 'привязка сессии к спеке подтверждена dspec; ручная команда оператора',
        })
      }
      await writeAutoState(workspace, planDir, plan, state)
      return true
    })
  }

  async recordTransportRetry(workspace, planId, featureId, sessionId, options = {}) {
    const planDir = this.planDir(options)
    const at = Number.isFinite(options.at) ? options.at : Date.now()
    return this.withControl(workspace, planId, planDir, async () => {
      const plan = await loadPlan(workspace, planId, { planDir })
      const state = await readAutoState(workspace, planDir, plan)
      const windowMs = Number(this.config.transportRetryWindowMs) || 120000
      const threshold = Math.max(1, Number(this.config.transportRetryThreshold) || 5)
      const recorded = recordTransportRetry(state.transport, { featureId, sessionId, at })
      recorded.transport.recent = recorded.transport.recent.filter((stamp) => stamp >= at - windowMs)
      state.transport = recorded.transport
      const inWindow = recentTransportCount(state.transport, { now: at, windowMs })
      let paused = false
      if (state.mode === 'auto' && inWindow >= threshold) {
        const reason = `устойчивые DSH TRANSPORT-ретраи: ${inWindow} за ${Math.round(windowMs / 1000)} с (порог ${threshold}); новые сессии не запускаются`
        pauseState(state, reason, 'transport-unstable')
        state.pendingAction = null
        paused = true
        await logAuto(workspace, planDir, plan, {
          featureId,
          event: 'transport-unstable',
          trigger: 'llm/retry',
          decision: 'авторежим приостановлен из-за TRANSPORT-ретраев DSH',
          rationale: reason,
          sessionId,
          transportInWindow: inWindow,
        })
      }
      await writeAutoState(workspace, planDir, plan, state)
      return { changed: true, paused, inWindow, transport: state.transport }
    })
  }

  async prepareTick(workspace, planId, planDir, options) {
    let plan = await loadPlan(workspace, planId, { planDir })
    let state = await readAutoState(workspace, planDir, plan)
    if (state.mode !== 'auto') return { changed: false, reason: 'manual', state }
    let changed = false
    const nowMs = Date.now()
    const park = async (featureId, run, reason, code, key = code, info = {}) => {
      if (!parkRun(run, reason, code, key, info)) return false
      run.updatedAt = nowIso()
      changed = true
      bumpPark(state, code, info.kind || 'error')
      await logAuto(workspace, planDir, plan, {
        featureId,
        event: 'park',
        trigger: code,
        kind: info.kind || '',
        kinds: info.kinds ?? [],
        decision: `фича ${featureId} припаркована (${code})`,
        rationale: reason,
      })
      return true
    }

    const protocol = inspectDspecProtocol(this.service.ctx)
    if (!protocol.ok) {
      const reason = `dspecProtocol: ${protocol.reason}; автоматические действия остановлены`
      pauseState(state, reason, 'protocol-incompatible')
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
          if (pending.refreshKey) {
            await finishProjectRefresh(workspace, planDir, pending.refreshKey, 'failed', {
              featureId: pending.featureId,
              actionId: pending.id,
              error: 'pending-unknown',
            })
          }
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
      pauseState(state, reason, 'approval-stale')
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
      ensureRunCollections(run)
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
          `сессия фичи нечитаема: ${session.reason}; ссылка ${feature.spec.sessionId || '—'} сохранена; в новом чате: /dplan, затем /dplan continue ${feature.id}`,
          'session-unreadable',
          `session-unreadable:${feature.spec.sessionId || ''}`,
          { kind: 'session', stage: run.parkStage },
        )
        continue
      }
      if (session?.running) {
        runnable = true
        const nextState = statusKey === 'in_progress' ? 'implementing' : 'planning'
        if (run.state === 'waiting_human' && run.parkStage) {
          const runningExact = await this.service.exactDspecStatus(workspace, feature, resolved)
          if (runningExact && normalizeDspecStage(runningExact.stage) !== run.parkStage) {
            if (clearPark(run, nextState)) changed = true
          }
        }
        if (run.state === 'planning' || (run.state === 'waiting_human' && run.parkCode.startsWith('stage-'))) {
          if (clearPark(run, nextState)) changed = true
        }
        if (run.stageStableSince || run.stageStableKey || run.stageStableTicks) {
          run.stageStableSince = ''
          run.stageStableKey = ''
          run.stageStableTicks = 0
          changed = true
        }
        continue
      }
      if (Array.isArray(session?.pendingInput) && session.pendingInput.length > 0) {
        const reason = session.pendingInput.includes('question')
          ? 'сессия задала вопрос — ответ за человеком или авто-арбитром'
          : `сессия ждёт подтверждения: ${session.pendingInput.join(', ')}`
        await park(feature.id, run, reason, 'pending-input', 'pending-input', { kind: 'question' })
        continue
      }

      const exact = await this.service.exactDspecStatus(workspace, feature, resolved)
      if (!exact) {
        await park(feature.id, run, 'точная стадия dspec недоступна; без неё авторешение небезопасно', 'no-exact-status', 'no-exact-status', { kind: 'protocol' })
        continue
      }
      const stage = normalizeDspecStage(exact.stage)
      if (run.state === 'waiting_human' && run.parkStage && run.parkStage !== stage) {
        if (clearPark(run, statusKey === 'in_progress' ? 'implementing' : 'planning')) changed = true
      }
      if (stage === 'ready' || stage === 'review') {
        if (run.stageStableSince || run.stageStableKey || run.stageStableTicks) {
          run.stageStableSince = ''
          run.stageStableKey = ''
          run.stageStableTicks = 0
          changed = true
        }
      }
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
        await park(feature.id, run, `сессия фичи недоступна; в новом чате: /dplan, затем /dplan continue ${feature.id}`, 'no-session', 'no-session', { kind: 'session' })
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
        const problem = evaluateGate(exact, 'ready')
        if (!problem.ok) {
          await park(feature.id, run, `Г1 требует решения человека: ${problem.reason}`, problem.code, problem.causeKey, {
            kind: problem.kind, kinds: problem.kinds, stage,
          })
          continue
        }
        const doneActions = Array.isArray(run.autoActions) ? run.autoActions : []
        const refreshUsed = actionCount(run, 'refresh') >= 1
        let safeAction = problem.advisories
          .map((item) => item.autoAction)
          .find((item) => item && !refreshUsed && !doneActions.includes(item.id))
        if (safeAction) {
          const refreshKey = refreshKeyOf(exact)
          const actionId = randomUUID()
          if (refreshKey) {
            const claim = await claimProjectRefresh(workspace, planDir, refreshKey, actionId)
            if (!claim.allowed) {
              if (claim.state === 'ok') {
                safeAction = null
              } else {
                const stopReason = claim.state === 'failed' ? 'refresh-failed' : 'refresh-unknown'
                const reason = stopReason === 'refresh-failed'
                  ? 'предыдущий /dspec project refresh для этой версии проекта завершился ошибкой; автоматический повтор запрещён'
                  : 'есть незавершённый /dspec project refresh для этой версии проекта; результат неизвестен, автоматический повтор запрещён'
                pauseState(state, reason, stopReason)
                state.pendingAction = null
                await logAuto(workspace, planDir, plan, {
                  featureId: feature.id,
                  event: stopReason,
                  trigger: 'project-refresh',
                  decision: 'авторежим приостановлен из-за состояния project refresh',
                  rationale: reason,
                })
                await writeAutoState(workspace, planDir, plan, state)
                return { changed: true, state, reason: stopReason, action: null }
              }
            }
            if (safeAction) {
              action = {
                id: actionId,
                kind: 'refresh',
                featureId: feature.id,
                command: safeAction.command,
                autoActionId: safeAction.id,
                safe: safeAction.safe,
                refreshKey,
                fromStage: 'ready',
                runStateAfter: 'refreshing',
                generation: state.generation ?? 0,
                revision: plan.revision,
                startedAt: nowIso(),
              }
              break
            }
          } else {
          action = {
            id: actionId,
            kind: 'refresh',
            featureId: feature.id,
            command: safeAction.command,
            autoActionId: safeAction.id,
            safe: safeAction.safe,
            fromStage: 'ready',
            runStateAfter: 'refreshing',
            generation: state.generation ?? 0,
            revision: plan.revision,
            startedAt: nowIso(),
          }
          break
          }
        }
        if (actionCount(run, 'build') >= 1) {
          failRun(run, 'лимит auto-действий исчерпан: /dspec build уже отправлялся для этой фичи; проверьте спеку и повторите /dplan auto', 'action-limit')
          changed = true
          await logAuto(workspace, planDir, plan, {
            featureId: feature.id,
            event: 'action-limit',
            trigger: 'build',
            decision: 'повторный /dspec build не отправлен',
            rationale: 'на одну активацию auto разрешён один build',
          })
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
        const problem = evaluateGate(exact, 'review')
        if (!problem.ok) {
          await park(feature.id, run, `Г2 требует решения человека: ${problem.reason}`, problem.code, problem.causeKey, {
            kind: problem.kind, kinds: problem.kinds, stage,
          })
          continue
        }
        if (actionCount(run, 'accept') >= 1) {
          failRun(run, 'лимит auto-действий исчерпан: /dspec accept уже отправлялся для этой фичи; проверьте спеку и повторите /dplan auto', 'action-limit')
          changed = true
          await logAuto(workspace, planDir, plan, {
            featureId: feature.id,
            event: 'action-limit',
            trigger: 'accept',
            decision: 'повторный /dspec accept не отправлен',
            rationale: 'на одну активацию auto разрешён один accept',
          })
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

      if (stage === 'draft' || stage === 'working') {
        if (run.stageStableKey !== stage) {
          run.stageStableKey = stage
          run.stageStableSince = nowIso()
          run.stageStableTicks = 1
          changed = true
          runnable = true
          continue
        }
        const stableAge = nowMs - Date.parse(run.stageStableSince)
        if ((run.stageStableTicks ?? 0) < 2) {
          run.stageStableTicks = 2
          changed = true
          runnable = true
          continue
        }
        if (!Number.isFinite(stableAge) || stableAge < (this.config.stageParkGraceMs ?? PENDING_TIMEOUT_MS)) {
          runnable = true
          continue
        }
        if (run.state !== 'waiting_human') {
          const reason = stage === 'draft'
            ? 'планирование dspec не готово к Г1 после стабильного ожидания — нужен человек или продолжение планирования'
            : `стадия ${stage} стабильно требует ручного решения`
          await park(feature.id, run, reason, `stage-${stage}`, `stage-${stage}`, { kind: 'stage', stage })
        }
        runnable = true
        continue
      }

      if (run.state !== 'waiting_human') {
        await park(feature.id, run, `стадия ${stage} требует ручного решения`, `stage-${stage}`, `stage-${stage}`, { kind: 'stage', stage })
      }
    }

    if (!action) {
      const activeRuns = Object.values(state.runs).filter(isActiveRun).length
      const limit = this.config.maxParallelFeatures === 2 ? 2 : 1
      if (activeRuns < limit && state.queue.length > 0) {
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
        state.stopReason = 'all-dspec-features-done'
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
          pauseState(state, `dspecProtocol: ${protocol.reason}; автоматические действия остановлены`, 'protocol-incompatible')
        }
        state.pendingAction = null
        const run = state.runs[action.featureId]
          ?? { ...emptyRun(), state: 'planning', sessionId: current.features.find((item) => item.id === action.featureId)?.spec?.sessionId ?? '' }
        parkWithMetrics(state, run, `dspecProtocol: ${protocol.reason}; команда не отправлена`, 'protocol-manual', 'protocol-manual', { kind: 'protocol' })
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
      if (!valid) return 'invalid'
      const kind = actionKindOf(action)
      if (kind) {
        const feature = current.features.find((item) => item.id === action.featureId)
        const run = state.runs[action.featureId]
          ?? { ...emptyRun(), state: 'planning', sessionId: feature?.spec?.sessionId ?? '' }
        ensureRunCollections(run)
        if (actionCount(run, kind) >= 1) return 'limit'
        run.actionCounts[kind] = 1
        state.runs[action.featureId] = run
        await writeAutoState(workspace, planDir, current, state)
      }
      return 'valid'
    })
    if (preflight === 'manual') {
      if (action.refreshKey) await releaseProjectRefreshClaim(workspace, planDir, action.refreshKey, action.id)
      return { changed: true, reason: 'protocol-manual', action: null }
    }
    if (preflight === 'limit') {
      if (action.refreshKey) await releaseProjectRefreshClaim(workspace, planDir, action.refreshKey, action.id)
      await this.withControl(workspace, planId, planDir, async () => {
        const current = await loadPlan(workspace, planId, { planDir })
        const state = await readAutoState(workspace, planDir, current)
        if (state.pendingAction?.id === action.id) state.pendingAction = null
        const run = state.runs[action.featureId]
          ?? { ...emptyRun(), state: 'planning', sessionId: current.features.find((item) => item.id === action.featureId)?.spec?.sessionId ?? '' }
        failRun(run, 'лимит auto-действий исчерпан до отправки; проверьте спеку и повторите /dplan auto', 'action-limit')
        state.runs[action.featureId] = run
        await writeAutoState(workspace, planDir, current, state)
      })
      return { changed: true, reason: 'action-limit', action: null }
    }
    if (preflight !== 'valid') {
      if (action.refreshKey) await releaseProjectRefreshClaim(workspace, planDir, action.refreshKey, action.id)
      await this.withControl(workspace, planId, planDir, async () => {
        const current = await loadPlan(workspace, planId, { planDir })
        const state = await readAutoState(workspace, planDir, current)
        if (state.pendingAction?.id === action.id) {
          state.pendingAction = null
          const protocol = inspectDspecProtocol(this.service.ctx)
          if (!protocol.ok && state.mode === 'auto') {
            pauseState(state, `dspecProtocol: ${protocol.reason}; автоматические действия остановлены`, 'protocol-incompatible')
            const run = state.runs[action.featureId]
              ?? { ...emptyRun(), state: 'planning', sessionId: current.features.find((item) => item.id === action.featureId)?.spec?.sessionId ?? '' }
            parkWithMetrics(state, run, `dspecProtocol: ${protocol.reason}; команда не отправлена`, 'protocol-manual', 'protocol-manual', { kind: 'protocol' })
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
          pauseState(state, `dspecProtocol: ${protocol.reason}; результат команды не применён автоматически`, 'protocol-incompatible')
          parkWithMetrics(state, run, `dspecProtocol: ${protocol.reason}; проверьте результат запуска`, 'protocol-manual', 'protocol-manual', { kind: 'protocol' })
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
          pauseState(state, `dspecProtocol: ${protocol.reason}; результат продолжения не применён автоматически`, 'protocol-incompatible')
          parkWithMetrics(state, run, `dspecProtocol: ${protocol.reason}; проверьте привязку чата`, 'protocol-manual', 'protocol-manual', { kind: 'protocol' })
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
          pauseState(state, 'одобрение плана устарело во время продолжения', 'approval-stale')
          parkWithMetrics(state, run, 'одобрение плана изменилось во время авто-действия; проверьте результат', 'approval-changed', 'approval-changed', { kind: 'error' })
          run.updatedAt = nowIso()
        } else if (result.ok) {
          run.sessionId = result.sessionId ?? feature?.spec?.sessionId ?? run.sessionId
          clearPark(run, 'planning')
          run.actionCompletedAt = ''
          run.attempts = (run.attempts ?? 0) + 1
          run.updatedAt = nowIso()
          await logAuto(workspace, planDir, current, {
            featureId: action.featureId,
            event: 'continue',
            trigger: 'auto-continue',
            actionId: action.id,
            attempt: run.attempts,
            decision: `фича ${action.featureId} продолжена в чистом чате ${run.sessionId}`,
            rationale: 'сессия была недоступна, привязка подтверждена dspec',
          })
        } else {
          failRun(run, `не удалось продолжить спеку в новом чате: ${result.text}`, 'continue-failed')
          run.updatedAt = nowIso()
        }
        await writeAutoState(workspace, planDir, current, state)
        return { changed, state, result, reason: result.ok ? 'ok' : 'continue-failed' }
      })
    }

    const feature = plan.features.find((item) => item.id === action.featureId)
    if (action.kind === 'refresh') {
      const result = feature
        ? await this.service.runSafeAutoAction(workspace, feature, { id: action.autoActionId, command: action.command, safe: action.safe }, { signal: new AbortController().signal })
        : { ok: false, text: 'фича исчезла из плана до выполнения autoAction' }
      return this.withControl(workspace, planId, planDir, async () => {
        const current = await loadPlan(workspace, planId, { planDir })
        const state = await readAutoState(workspace, planDir, current)
        if (state.pendingAction?.id !== action.id) return { changed: false, state, reason: 'pending-action-replaced' }
        state.pendingAction = null
        const run = state.runs[action.featureId]
          ?? { ...emptyRun(), state: 'planning', sessionId: feature?.spec?.sessionId ?? '' }
        state.runs[action.featureId] = run
        ensureRunCollections(run)
        run.autoActions = [...new Set([...(run.autoActions ?? []), action.autoActionId])]
        run.attempts = (run.attempts ?? 0) + 1
        if (action.refreshKey) {
          await finishProjectRefresh(workspace, planDir, action.refreshKey, result.ok ? 'ok' : 'failed', {
            featureId: action.featureId,
            actionId: action.id,
            error: result.ok ? undefined : String(result.text ?? 'refresh failed'),
          })
        }
        if (result.ok) {
          clearPark(run, action.runStateAfter)
        } else {
          failRun(run, `не удалось выполнить ${action.command}: ${result.text || 'ошибка'}`, 'refresh-failed')
          if (state.mode === 'auto') {
            pauseState(state, `project refresh завершился ошибкой: ${result.text || 'ошибка'}`, 'refresh-failed')
            state.pendingAction = null
          }
        }
        run.updatedAt = nowIso()
        await logAuto(workspace, planDir, current, {
          featureId: action.featureId,
          event: result.ok ? 'auto-action' : 'auto-action-failed',
          trigger: 'advisory-warning',
          actionId: action.id,
          attempt: run.attempts,
          decision: result.ok
            ? `выполнено безопасное действие advisory-warning: ${action.command}`
            : `безопасное действие advisory-warning не выполнено: ${action.command}`,
          rationale: result.ok ? 'dspec разрешил только project-refresh с safe=true' : (result.text || 'ошибка выполнения autoAction'),
        })
        await writeAutoState(workspace, planDir, current, state)
        return { changed: true, state, result, reason: result.ok ? 'auto-action' : 'refresh-failed' }
      })
    }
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
        pauseState(state, `dspecProtocol: ${protocol.reason}; результат команды не применён автоматически`, 'protocol-incompatible')
        parkWithMetrics(state, run, `dspecProtocol: ${protocol.reason}; проверьте результат команды`, 'protocol-manual', 'protocol-manual', { kind: 'protocol' })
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
        pauseState(state, 'одобрение плана устарело во время выполнения команды', 'approval-stale')
        parkWithMetrics(state, run, 'одобрение плана изменилось во время авто-действия; проверьте результат', 'approval-changed', 'approval-changed', { kind: 'error' })
        run.updatedAt = nowIso()
      } else if (result.ok) {
        const event = action.command === '/dspec build' ? 'build' : 'accept'
        clearPark(run, action.runStateAfter)
        run.actionCompletedAt = nowIso()
        run.attempts = (run.attempts ?? 0) + 1
        run.updatedAt = nowIso()
        bumpGate(state, 'auto', event)
        await logAuto(workspace, planDir, current, {
            featureId: action.featureId,
            event,
            actionId: action.id,
            attempt: run.attempts,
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
