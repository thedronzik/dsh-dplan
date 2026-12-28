import { loadPlan, readAutoState, resolveFeature, writeAutoState, appendDecision, approvalIsCurrent } from './roadmap.js'
import { normalizeDspecStage } from './dspec.js'
import { nowIso } from './util.js'

export function emptyRun() {
  return {
    state: 'queued',
    sessionId: '',
    pendingAction: null,
    parkedReason: '',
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
    schemaVersion: 1,
    mode: state.mode ?? 'manual',
    controllerSessionId: state.controllerSessionId ?? null,
    autoReturn: state.autoReturn === true,
    queue: [...(state.queue ?? [])],
    runs: { ...(state.runs ?? {}) },
  }
  if (request?.kind === 'manual') {
    next.mode = 'manual'
    next.controllerSessionId = null
    return next
  }
  if (next.mode === 'auto' && next.controllerSessionId && next.controllerSessionId !== sessionId) {
    throw new Error(`авторежим уже ведёт сессия ${next.controllerSessionId}`)
  }
  next.mode = 'auto'
  next.controllerSessionId = sessionId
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

function countStatus(statuses, featureId) {
  return statuses[featureId]?.key ?? 'new'
}

/**
 * Host-side auto worker. It deliberately parks on anything it cannot prove from
 * structured dspec status and the approved plan; it never guesses.
 */
export class Autopilot {
  constructor(service, config = {}) {
    this.service = service
    this.config = config
  }

  async setMode(workspace, planId, sessionId, request, options = {}) {
    const plan = await loadPlan(workspace, planId, options)
    const state = await readAutoState(workspace, options.planDir ?? 'docs/plan', plan)
    if (request.kind !== 'manual') {
      if (!approvalIsCurrent(plan)) throw new Error('план не одобрен в текущей ревизии — сначала Approve через /dplan')
      if (plan.features.length === 0) throw new Error('в плане нет фич')
    }
    const statuses = request.kind === 'manual' ? {} : await this.service.statuses(workspace, planId, options)
    const selected = planAutoTargets(plan, statuses, state, request)
    const next = autoApplyRequest(state, request, sessionId, selected)
    await writeAutoState(workspace, options.planDir ?? 'docs/plan', plan, next)
    this.service.kickAuto(workspace, planId)
    return { state: next, selected, plan }
  }

  async tick(workspace, planId, options = {}) {
    const planDir = options.planDir ?? 'docs/plan'
    const plan = await loadPlan(workspace, planId, options)
    const state = await readAutoState(workspace, planDir, plan)
    if (state.mode !== 'auto') return { changed: false, reason: 'manual' }
    if (!this.service.ctx) return { changed: false, reason: 'no-host-context' }
    const resolved = await this.service.statusesDetailed(workspace, planId, options)
    const statuses = resolved.statuses
    let changed = false
    let runnable = false

    for (const feature of orderedFeatures(plan)) {
      const status = statuses[feature.id]?.key ?? 'new'
      if (!feature.spec || status === 'done') {
        if (status === 'done' && state.runs[feature.id] && state.runs[feature.id].state !== 'done') {
          state.runs[feature.id] = { ...state.runs[feature.id], state: 'done', updatedAt: nowIso() }
          changed = true
        }
        continue
      }
      const run = state.runs[feature.id] ?? { ...emptyRun(), state: 'planning', sessionId: feature.spec.sessionId }
      state.runs[feature.id] = run
      run.sessionId = feature.spec.sessionId || run.sessionId
      run.updatedAt = nowIso()
      if (run.state === 'waiting_human' || run.state === 'error' || run.state === 'done') continue
      const session = await this.service.featureSessionState(workspace, feature, options)
      if (!session) {
        run.state = 'waiting_human'
        run.parkedReason = 'сессия фичи недоступна'
        changed = true
        continue
      }
      if (session.running) {
        runnable = true
        continue
      }
      if (Array.isArray(session.pendingInput) && session.pendingInput.length > 0) {
        run.state = 'waiting_human'
        run.parkedReason = session.pendingInput.includes('question')
          ? 'сессия задала вопрос — ответ за человеком'
          : `сессия ждёт подтверждения: ${session.pendingInput.join(', ')}`
        changed = true
        continue
      }
      const exact = await this.service.exactDspecStatus(workspace, feature, resolved, options)
      if (!exact) {
        run.state = 'waiting_human'
        run.parkedReason = 'точная стадия dspec недоступна; без неё авторешение небезопасно'
        changed = true
        continue
      }
      const stage = normalizeDspecStage(exact.stage)
      const blockers = Array.isArray(exact.blockers) ? exact.blockers : []
      const warnings = Array.isArray(exact.warnings) ? exact.warnings : []
      if (stage === 'ready' && run.state === 'implementing') {
        runnable = true
        continue
      }
      if (stage === 'review' && run.state === 'reviewing_g2') {
        runnable = true
        continue
      }
      if (stage === 'ready') {
        if (blockers.length > 0 || warnings.some((w) => /устарело|FAIL|NOT TESTED|вопрос/iu.test(String(w)))) {
          run.state = 'waiting_human'
          run.parkedReason = `Г1 требует решения человека: ${[...blockers, ...warnings].slice(0, 2).join('; ')}`
          changed = true
          continue
        }
        const result = await this.service.runFeatureCommand(workspace, feature, '/dspec build', options)
        if (!result.ok) {
          run.state = 'waiting_human'
          run.parkedReason = `не удалось запустить /dspec build: ${result.text}`
          changed = true
          continue
        }
        run.state = 'implementing'
        changed = true
        await appendDecision(workspace, planDir, plan, {
          featureId: feature.id,
          trigger: 'Г1',
          decision: 'запущен /dspec build',
          rationale: 'спека готова, структурированных блокеров и предупреждений нет',
          source: 'dspecStatus',
          actor: 'dsh-dplan:auto',
        })
        runnable = true
      } else if (stage === 'review') {
        const failed = blockers.length > 0 || warnings.some((w) => /FAIL|NOT TESTED|устарело|вопрос/iu.test(String(w)))
        if (failed) {
          run.state = 'waiting_human'
          run.parkedReason = `Г2 требует решения человека: ${[...blockers, ...warnings].slice(0, 2).join('; ')}`
          changed = true
          continue
        }
        const result = await this.service.runFeatureCommand(workspace, feature, '/dspec accept', options)
        if (!result.ok) {
          run.state = 'waiting_human'
          run.parkedReason = `не удалось выполнить /dspec accept: ${result.text}`
          changed = true
          continue
        }
        run.state = 'reviewing_g2'
        changed = true
        await appendDecision(workspace, planDir, plan, {
          featureId: feature.id,
          trigger: 'Г2',
          decision: 'выполнен /dspec accept',
          rationale: 'отчёт свежий, FAIL/NOT TESTED и блокеры отсутствуют',
          source: 'dspecStatus',
          actor: 'dsh-dplan:auto',
        })
        runnable = true
      } else {
        run.state = 'waiting_human'
        run.parkedReason = stage === 'draft'
          ? 'планирование dspec не готово к Г1 — нужен человек или продолжение планирования'
          : `стадия ${stage} требует ручного решения`
        changed = true
      }
    }

    const activeRuns = Object.values(state.runs).some((run) =>
      run && !['waiting_human', 'error', 'done'].includes(run.state))
    if (state.queue.length > 0 && !activeRuns) {
      for (let index = 0; index < state.queue.length; index += 1) {
        const featureId = state.queue[index]
        const feature = plan.features.find((item) => item.id === featureId)
        if (!feature) {
          state.queue.splice(index, 1)
          index -= 1
          changed = true
          continue
        }
        const depsDone = feature.dependencies.every((dep) => statuses[dep]?.key === 'done')
        if (!depsDone) continue
        state.queue.splice(index, 1)
        index -= 1
        const result = await this.service.startFeature(workspace, planId, featureId, { ...options, auto: true })
        if (result.ok) {
          state.runs[featureId] = { ...emptyRun(), state: 'planning', sessionId: result.sessionId ?? '', updatedAt: nowIso() }
          runnable = true
        } else {
          state.runs[featureId] = { ...emptyRun(), state: 'error', parkedReason: result.text ?? 'ошибка запуска', updatedAt: nowIso() }
        }
        changed = true
        break
      }
    }
    if (state.autoReturn && state.queue.length === 0 && !runnable) {
      const anyActive = Object.values(state.runs).some((run) => run && !['waiting_human', 'error', 'done'].includes(run.state))
      if (!anyActive) {
        state.mode = 'manual'
        state.controllerSessionId = null
        changed = true
      }
    }
    if (changed) {
      state.schemaVersion = 1
      await writeAutoState(workspace, planDir, plan, state)
    }
    return { changed, state, statuses }
  }
}
