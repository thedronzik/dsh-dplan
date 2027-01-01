import { appendFile, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { withFileLock, withLock } from './lock.js'
import { countStatuses, progressOf, statusLabel } from './status.js'
import { planBudget } from './plan-budget.js'
import {
  ensureString,
  ensureStringArray,
  exists,
  nowIso,
  readJson,
  readJsonStrict,
  safePart,
  sha256,
  slugify,
  StateFileError,
  writeFileAtomic,
  writeJsonAtomic,
} from './util.js'

export const PLAN_SCHEMA = 2
export const PLAN_SIZES = Object.freeze(['auto', 'small', 'medium', 'large'])
const PLAN_BUDGET_BYTES = 64 * 1024
const FEATURE_BUDGET_BYTES = 4 * 1024
export const DEFAULT_PLAN_DIR = 'docs/plan'
const COMPATIBLE_SCHEMAS = new Set([1, 2])
const DECISION_SOURCES = new Set(['user', 'plan', 'project'])

export function planRootOf(workspace, planDir = DEFAULT_PLAN_DIR) {
  return path.resolve(workspace, planDir)
}

export function planDirOf(workspace, planDir, plan) {
  return path.join(planRootOf(workspace, planDir), plan._dir ?? `${plan.id}-${plan.slug}`)
}

function registryPath(workspace, planDir) {
  return path.join(planRootOf(workspace, planDir), 'plans.json')
}

function lockDir(workspace, planDir, key) {
  return path.join(planRootOf(workspace, planDir), '.dplan', 'locks', key)
}

function sessionDir(workspace, planDir) {
  return path.join(planRootOf(workspace, planDir), '.dplan', 'sessions')
}

function pad(value, width = 3) {
  return String(value).padStart(width, '0')
}

function normalizeStages(stages) {
  return [...stages].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

function featureNumber(feature) {
  return Number.parseInt(String(feature.number ?? ''), 10)
}

export function resolveFeature(plan, query) {
  const raw = String(query ?? '').trim().toLowerCase()
  if (raw === '') throw new Error('не указан ID фичи')
  const byId = plan.features.find((feature) => feature.id.toLowerCase() === raw)
  if (byId) return byId
  const short = raw.replace(/^0*(\d{1,3})$/u, (_, number) => `${plan.id}-${pad(number)}`)
  const byShort = plan.features.find((feature) => feature.id.toLowerCase() === short)
  if (byShort) return byShort
  const compact = plan.features.filter((feature) =>
    feature.slug.toLowerCase() === raw ||
    feature.title.toLowerCase() === raw ||
    feature.id.toLowerCase().includes(raw))
  if (compact.length === 1) return compact[0]
  if (compact.length > 1) {
    throw new Error(`неоднозначно «${query}»: ${compact.map((f) => `${f.id} — ${f.title}`).join('; ')}`)
  }
  throw new Error(`фича «${query}» не найдена в плане ${plan.id}`)
}

export function validatePlan(plan) {
  if (!plan || typeof plan !== 'object') throw new Error('plan.json: ожидается объект')
  if (!COMPATIBLE_SCHEMAS.has(plan.schemaVersion)) throw new Error(`plan.json: поддерживается schemaVersion 1 или ${PLAN_SCHEMA}`)
  if (!/^\d{3,}$/u.test(String(plan.id ?? ''))) throw new Error('plan.json: id должен быть числом из минимум трёх цифр')
  ensureString(plan.slug, 'plan.json.slug')
  ensureString(plan.title, 'plan.json.title')
  if (!Number.isInteger(plan.revision) || plan.revision < 0) throw new Error('plan.json.revision: ожидается целое >= 0')
  if (plan.size !== undefined && !PLAN_SIZES.includes(plan.size)) {
    throw new Error(`plan.json.size: ожидается одно из ${PLAN_SIZES.join(', ')}`)
  }
  if (plan.approvedRevision !== null && (!Number.isInteger(plan.approvedRevision) || plan.approvedRevision < 0)) {
    throw new Error('plan.json.approvedRevision: ожидается null или целое >= 0')
  }
  if (!Number.isInteger(plan.nextFeatureNumber) || plan.nextFeatureNumber < 1) {
    throw new Error('plan.json.nextFeatureNumber: ожидается целое >= 1')
  }
  if (!Array.isArray(plan.stages) || plan.stages.length === 0) throw new Error('plan.json: нужен хотя бы один этап')
  const stageIds = new Set()
  for (const stage of plan.stages) {
    ensureString(stage.id, 'stage.id')
    ensureString(stage.title, `stage ${stage.id}.title`)
    if (stageIds.has(stage.id)) throw new Error(`этап ${stage.id}: повторяется`)
    stageIds.add(stage.id)
    if (!Number.isFinite(stage.order)) throw new Error(`этап ${stage.id}.order: ожидается число`)
  }
  if (!Array.isArray(plan.features)) throw new Error('plan.json.features: ожидается массив')
  if (plan.decisions !== undefined && !Array.isArray(plan.decisions)) {
    throw new Error('plan.json.decisions: ожидается массив')
  }
  const decisionIds = new Set()
  for (const decision of plan.decisions ?? []) {
    if (!decision || typeof decision !== 'object') throw new Error('plan.json.decisions: элемент должен быть объектом')
    ensureString(decision.id, 'decision.id')
    if (decisionIds.has(decision.id)) throw new Error(`решение ${decision.id}: повторяется`)
    decisionIds.add(decision.id)
    ensureString(decision.text, `decision ${decision.id}.text`)
    if (!DECISION_SOURCES.has(decision.source)) throw new Error(`decision ${decision.id}.source: ожидается user, plan или project`)
    ensureString(decision.evidence, `decision ${decision.id}.evidence`)
    if (decision.featureIds !== undefined && (!Array.isArray(decision.featureIds) || decision.featureIds.some((id) => typeof id !== 'string'))) {
      throw new Error(`decision ${decision.id}.featureIds: ожидается массив ID`)
    }
  }
  const sorted = [...plan.features].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  const byId = new Map()
  const knownFeatureIds = new Set(plan.features.map((feature) => feature.id))
  const orders = new Set()
  for (const feature of sorted) {
    if (!Number.isFinite(feature.order)) throw new Error(`фича ${feature.id}.order: ожидается число`)
    if (orders.has(feature.order)) throw new Error(`фича ${feature.id}: order ${feature.order} уже занят`)
    orders.add(feature.order)
    const expected = `${plan.id}-${pad(featureNumber(feature))}-${feature.slug}`
    if (feature.id !== expected) throw new Error(`фича ${feature.id}: ID должен быть ${expected}`)
    if (feature.planId !== plan.id) throw new Error(`фича ${feature.id}: planId должен быть ${plan.id}`)
    if (!/^\d{3,}$/u.test(String(feature.number ?? ''))) throw new Error(`фича ${feature.id}: неверный number`)
    if (featureNumber(feature) >= plan.nextFeatureNumber) throw new Error(`фича ${feature.id}: номер не меньше nextFeatureNumber`)
    ensureString(feature.slug, `${feature.id}.slug`)
    ensureString(feature.title, `${feature.id}.title`)
    if (!stageIds.has(feature.stageId)) throw new Error(`фича ${feature.id}: неизвестный этап ${feature.stageId}`)
    if (typeof feature.purpose !== 'string') throw new Error(`фича ${feature.id}: purpose должен быть строкой`)
    for (const field of ['scope', 'outOfScope', 'doneWhen']) {
      if (!Array.isArray(feature[field]) || feature[field].some((item) => typeof item !== 'string')) {
        throw new Error(`фича ${feature.id}.${field}: ожидается массив строк`)
      }
    }
    if (feature.openQuestions !== undefined && !Array.isArray(feature.openQuestions)) {
      throw new Error(`фича ${feature.id}.openQuestions: ожидается массив`)
    }
    const questionIds = new Set()
    for (const question of feature.openQuestions ?? []) {
      if (!question || typeof question !== 'object') throw new Error(`фича ${feature.id}.openQuestions: элемент должен быть объектом`)
      ensureString(question.id, `${feature.id}.openQuestions.id`)
      if (questionIds.has(question.id)) throw new Error(`фича ${feature.id}: вопрос ${question.id} повторяется`)
      questionIds.add(question.id)
      ensureString(question.question, `${feature.id}.${question.id}.question`)
      if (typeof question.blocking !== 'boolean') throw new Error(`фича ${feature.id}.${question.id}.blocking: ожидается boolean`)
      if (question.whyBlocking !== undefined && typeof question.whyBlocking !== 'string') {
        throw new Error(`фича ${feature.id}.${question.id}.whyBlocking: ожидается строка`)
      }
    }
    if (feature.clarificationsReviewedAt !== undefined && typeof feature.clarificationsReviewedAt !== 'string') {
      throw new Error(`фича ${feature.id}.clarificationsReviewedAt: ожидается строка`)
    }
    if (!Array.isArray(feature.dependencies) || feature.dependencies.some((id) => typeof id !== 'string')) {
      throw new Error(`фича ${feature.id}.dependencies: ожидается массив ID`)
    }
    if (byId.has(feature.id)) throw new Error(`фича ${feature.id}: повторяется`)
    for (const dependency of feature.dependencies) {
      if (dependency === feature.id) throw new Error(`фича ${feature.id}: зависит сама от себя`)
      if (!byId.has(dependency)) throw new Error(`фича ${feature.id}: зависимость ${dependency} должна быть более ранней`)
    }
    byId.set(feature.id, feature)
    if (feature.spec !== null && feature.spec !== undefined) {
      if (typeof feature.spec !== 'object') throw new Error(`фича ${feature.id}.spec: ожидается объект или null`)
      if (typeof feature.spec.dir !== 'string' || !isSafeRelativeSpec(feature.spec.dir)) {
        throw new Error(`фича ${feature.id}.spec.dir: ожидается относительный безопасный путь`)
      }
    }
  }
  for (const decision of plan.decisions ?? []) {
    for (const featureId of decision.featureIds ?? []) {
      if (!knownFeatureIds.has(featureId)) throw new Error(`decision ${decision.id}: неизвестная фича ${featureId}`)
    }
  }
  return plan
}

export function normalizePlan(plan) {
  if (!plan || typeof plan !== 'object') return plan
  if (plan.schemaVersion === 1) plan.schemaVersion = PLAN_SCHEMA
  if (plan.decisions === undefined) plan.decisions = []
  if (plan.size === undefined) plan.size = 'auto'
  for (const feature of plan.features ?? []) {
    if (feature.openQuestions === undefined) feature.openQuestions = []
  }
  return plan
}

/**
 * Readiness for approval and autonomous work. Missing clarification review is an
 * error rather than silently treating an old plan as fully specified.
 */
export function planReadiness(plan) {
  const errors = []
  const warnings = []
  if (plan.schemaVersion !== PLAN_SCHEMA) {
    errors.push({ code: 'plan-not-migrated', message: 'план создан по старой схеме и не проходил проверку уточнений' })
  }
  for (const feature of plan.features) {
    if (feature.purpose.trim() === '') errors.push({ code: 'missing-purpose', featureId: feature.id, message: 'не заполнено назначение' })
    for (const [field, label] of [['scope', 'что входит'], ['outOfScope', 'что не входит'], ['doneWhen', 'критерии готовности']]) {
      if (feature[field].length === 0) errors.push({ code: `missing-${field}`, featureId: feature.id, message: `не заполнено: ${label}` })
      else if (feature[field].some((item) => item.trim() === '')) warnings.push({ code: `empty-${field}-item`, featureId: feature.id, message: `пустой пункт: ${label}` })
    }
    for (const question of feature.openQuestions ?? []) {
      if (question.blocking) {
        errors.push({ code: 'open-question', featureId: feature.id, questionId: question.id, message: `открытый блокирующий вопрос: ${question.question}` })
      } else {
        warnings.push({ code: 'open-nonblocking-question', featureId: feature.id, questionId: question.id, message: `неблокирующий вопрос: ${question.question}` })
      }
    }
    if (!feature.clarificationsReviewedAt) {
      errors.push({ code: 'clarification-not-reviewed', featureId: feature.id, message: 'уточнения по фиче ещё не проверены' })
    }
  }
  const budget = planBudget(plan)
  for (const issue of budget.issues) errors.push(issue)
  const otherFeatures = plan.features
  for (const feature of plan.features) {
    const others = otherFeatures.filter((item) => item.id !== feature.id)
    const dependsOnAll = others.length > 0 && others.every((item) => feature.dependencies.includes(item.id))
    if (!dependsOnAll) continue
    const mentionsOther = (text) => others.some((item) => text.includes(item.id)
      || (item.title && item.title.trim().length >= 3 && text.toLowerCase().includes(item.title.trim().toLowerCase())))
    const integrationOnly = /(целостн|едины[ех]|общ[иех]\s+(?:правил|формат|код)|сквозн|все[х]?\s+фич)/iu
    const own = feature.doneWhen.filter((item) => item.trim() !== '' && !mentionsOther(item) && !integrationOnly.test(item))
    if (own.length === 0) {
      warnings.push({
        code: 'cross-cutting-feature',
        featureId: feature.id,
        message: `фича ${feature.id} зависит от всех остальных и не имеет собственных пользовательских AC — включите сквозные требования в doneWhen функциональных фич`,
      })
    }
  }
  const serializedPlanBytes = Buffer.byteLength(JSON.stringify({ ...plan, _dir: undefined }), 'utf8')
  if (serializedPlanBytes > PLAN_BUDGET_BYTES) {
    warnings.push({
      code: 'plan-budget',
      message: `plan.json занимает ${serializedPlanBytes} байт (бюджет ${PLAN_BUDGET_BYTES}); сократите формулировки`,
    })
  }
  for (const feature of plan.features) {
    const relatedDecisions = (plan.decisions ?? []).filter((decision) => (decision.featureIds ?? []).length === 0 || decision.featureIds.includes(feature.id))
    const cardBytes = Buffer.byteLength(JSON.stringify({
      id: feature.id,
      title: feature.title,
      purpose: feature.purpose,
      scope: feature.scope,
      outOfScope: feature.outOfScope,
      doneWhen: feature.doneWhen,
      openQuestions: feature.openQuestions ?? [],
      decisions: relatedDecisions,
    }), 'utf8')
    if (cardBytes > FEATURE_BUDGET_BYTES) {
      warnings.push({
        code: 'feature-budget',
        featureId: feature.id,
        message: `карточка фичи ${feature.id} занимает ${cardBytes} байт (бюджет ${FEATURE_BUDGET_BYTES}); сократите формулировки`,
      })
    }
  }
  if (plan.features.length === 0) errors.push({ code: 'no-features', message: 'в плане пока нет фич' })
  return { ok: errors.length === 0, errors, warnings, budget }
}

function isSafeRelativeSpec(value) {
  const normalized = value.replaceAll('\\', '/')
  if (normalized === '' || normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return false
  const parts = normalized.split('/')
  return !parts.some((part) => part === '..' || part === '')
}

async function readRegistryRaw(workspace, planDir) {
  const file = registryPath(workspace, planDir)
  const registry = await readJsonStrict(file, { schemaVersion: 1, nextPlanNumber: 1, plans: [] })
  if (!registry || typeof registry !== 'object' || !Array.isArray(registry.plans)) {
    throw new StateFileError(file, 'реестр планов должен быть объектом с массивом plans')
  }
  if (!Number.isInteger(registry.nextPlanNumber) || registry.nextPlanNumber < 1) {
    throw new StateFileError(file, 'nextPlanNumber должен быть целым положительным числом')
  }
  const ids = new Set()
  const dirs = new Set()
  for (const entry of registry.plans) {
    if (!entry || typeof entry !== 'object') throw new StateFileError(file, 'запись реестра должна быть объектом')
    ensureString(entry.id, 'plans.json.id')
    ensureString(entry.slug, `plans.json[${entry.id}].slug`)
    const dir = String(entry.dir ?? '')
    if (!dir || !isSafeRelativeSpec(dir) || dir.includes('/')) throw new StateFileError(file, `plans.json[${entry.id}].dir: недопустимый каталог`)
    if (ids.has(entry.id) || dirs.has(dir)) throw new StateFileError(file, `plans.json: повторяется ID или каталог (${entry.id})`)
    ids.add(entry.id)
    dirs.add(dir)
  }
  return registry
}

async function saveRegistry(workspace, planDir, registry) {
  await writeJsonAtomic(registryPath(workspace, planDir), registry)
}

async function readPlanFile(workspace, planDir, entry) {
  const file = path.join(planRootOf(workspace, planDir), entry.dir, 'plan.json')
  const plan = await readJsonStrict(file)
  if (!plan) throw new StateFileError(file, 'plan.json пуст')
  plan._dir = entry.dir
  return validatePlan(plan)
}

export async function listPlans(workspace, { planDir = DEFAULT_PLAN_DIR } = {}) {
  const registry = await readRegistryRaw(workspace, planDir)
  const out = []
  for (const entry of registry.plans) {
    try {
      const plan = await readPlanFile(workspace, planDir, entry)
      out.push({ ...entry, title: plan.title, plan })
    } catch (error) {
      out.push({ ...entry, title: entry.title ?? entry.id, error: String(error) })
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

export async function findPlanEntry(workspace, ref, { planDir = DEFAULT_PLAN_DIR } = {}) {
  const registry = await readRegistryRaw(workspace, planDir)
  const raw = String(ref ?? '').trim().toLowerCase()
  if (raw === '') throw new Error('не указан план')
  const exact = registry.plans.filter((entry) =>
    entry.id.toLowerCase() === raw || entry.slug.toLowerCase() === raw || `${entry.id}-${entry.slug}`.toLowerCase() === raw)
  if (exact.length === 1) return exact[0]
  const partial = registry.plans.filter((entry) =>
    entry.slug.toLowerCase().includes(raw) || (entry.title ?? '').toLowerCase().includes(raw))
  if (exact.length > 1 || partial.length > 1) {
    throw new Error(`неоднозначный план «${ref}»: ${[...new Set([...exact, ...partial].map((e) => `${e.id}-${e.slug}`))].join(', ')}`)
  }
  if (partial.length === 1) return partial[0]
  throw new Error(`план «${ref}» не найден`)
}

export async function loadPlan(workspace, ref, options = {}) {
  const { planDir = DEFAULT_PLAN_DIR } = options
  const entry = await findPlanEntry(workspace, ref, { planDir })
  const plan = await readPlanFile(workspace, planDir, entry)
  plan._dir = entry.dir
  return plan
}

export async function createPlan(workspace, options = {}) {
  const { planDir = DEFAULT_PLAN_DIR, sessionId } = options
  return withLock(`registry:${path.resolve(workspace)}:${planDir}`, () =>
    withFileLock(lockDir(workspace, planDir, 'registry'), async () => {
      const registry = await readRegistryRaw(workspace, planDir)
      const id = pad(registry.nextPlanNumber)
      if (registry.plans.some((entry) => entry.id === id)) {
        throw new StateFileError(registryPath(workspace, planDir), `номер плана ${id} уже занят в реестре`)
      }
      const baseSlug = slugify(options.slug || options.title || 'plan', 'plan')
      const used = new Set(registry.plans.map((entry) => entry.slug.toLowerCase()))
      let slug = baseSlug
      for (let i = 2; used.has(slug); i += 1) slug = `${baseSlug}-${i}`
      const dir = `${id}-${slug}`
      const now = nowIso()
      const plan = {
        schemaVersion: PLAN_SCHEMA,
        id,
        slug,
        title: ensureString(options.title || 'Новый план', 'title'),
        summary: typeof options.summary === 'string' ? options.summary.trim() : '',
        size: PLAN_SIZES.includes(options.size) ? options.size : 'auto',
        revision: 0,
        approvedRevision: null,
        nextFeatureNumber: 1,
        decisions: [],
        stages: [{ id: 'main', title: 'Основной этап', description: '', order: 1 }],
        features: [],
      }
      validatePlan(plan)
      const planPath = path.join(planRootOf(workspace, planDir), dir)
      if (exists(planPath)) {
        throw new StateFileError(planPath, 'каталог нового плана уже существует; перезапись запрещена')
      }
      registry.nextPlanNumber += 1
      const entry = { id, slug, title: plan.title, dir, createdAt: now, state: 'provisioning' }
      registry.plans.push(entry)
      // Reserve the number durably before creating files. A crash leaves an
      // inspectable provisioning entry and can never overwrite an old plan.
      await saveRegistry(workspace, planDir, registry)
      try {
        await mkdir(planPath)
        await mkdir(path.join(planPath, 'features'))
        await mkdir(path.join(planPath, '.dplan'))
        const { _dir, ...stored } = { ...plan, _dir: dir }
        await writeJsonAtomic(path.join(planPath, 'plan.json'), stored)
        entry.state = 'ready'
        await saveRegistry(workspace, planDir, registry)
      } catch (error) {
        throw new Error(`план ${id} зарезервирован, но не создан: ${error.message}. Исправьте причину и повторите создание; номер не переиспользуется.`, { cause: error })
      }
      if (sessionId) await bindSession(workspace, id, sessionId, { planDir })
      plan._dir = dir
      return plan
    }))
}

function storedPlan(plan) {
  const { _dir, ...stored } = plan
  return stored
}

export async function savePlan(workspace, plan, { planDir = DEFAULT_PLAN_DIR } = {}) {
  validatePlan(plan)
  const root = planRootOf(workspace, planDir)
  const file = path.join(root, plan._dir ?? `${plan.id}-${plan.slug}`, 'plan.json')
  await writeJsonAtomic(file, storedPlan(plan))
  return plan
}

export function planFilePath(workspace, planDir, plan, ...parts) {
  return path.join(planDirOf(workspace, planDir, plan), ...parts)
}

export async function mutatePlan(workspace, ref, mutate, { planDir = DEFAULT_PLAN_DIR, bump = true } = {}) {
  const plan = await loadPlan(workspace, ref, { planDir })
  return withLock(`plan:${path.resolve(workspace)}:${planDir}:${plan.id}`, () =>
    withFileLock(lockDir(workspace, planDir, `plan-${plan.id}`), async () => {
      const current = await loadPlan(workspace, plan.id, { planDir })
      const before = JSON.stringify(storedPlan(current))
      const result = await mutate(current)
      normalizePlan(current)
      validatePlan(current)
      if (JSON.stringify(storedPlan(current)) !== before) {
        if (bump) current.revision += 1
        await savePlan(workspace, current, { planDir })
        await withLock(`registry:${path.resolve(workspace)}:${planDir}`, () =>
          withFileLock(lockDir(workspace, planDir, 'registry'), async () => {
            const registry = await readRegistryRaw(workspace, planDir)
            const entry = registry.plans.find((item) => item.id === current.id)
            if (entry && (entry.title !== current.title || entry.slug !== current.slug)) {
              entry.title = current.title
              entry.slug = current.slug
              await saveRegistry(workspace, planDir, registry)
            }
          }))
      }
      return result === undefined ? current : result
    }))
}

export async function updatePlanMeta(workspace, ref, patch, options = {}) {
  return mutatePlan(workspace, ref, (plan) => {
    if (typeof patch.title === 'string') plan.title = ensureString(patch.title, 'title')
    if (typeof patch.summary === 'string') plan.summary = patch.summary.trim()
    if (patch.size !== undefined) plan.size = patch.size
    return plan
  }, options)
}

export async function upsertStage(workspace, ref, input, options = {}) {
  return mutatePlan(workspace, ref, (plan) => {
    const title = ensureString(input.title ?? 'Новый этап', 'stage.title')
    let stage
    if (input.id) stage = plan.stages.find((item) => item.id === input.id)
    if (!stage) {
      const next = plan.stages.reduce((max, item) => Math.max(max, Number.parseInt(String(item.id).replace(/\D+/gu, ''), 10) || 0), 0) + 1
      stage = { id: input.id || `stage-${next}`, title, description: '', order: plan.stages.length + 1 }
      if (plan.stages.some((item) => item.id === stage.id)) throw new Error(`этап ${stage.id} уже существует`)
      plan.stages.push(stage)
    }
    stage.title = title
    if (typeof input.description === 'string') stage.description = input.description.trim()
    if (Number.isFinite(input.order)) stage.order = input.order
    plan.stages = normalizeStages(plan.stages)
    return plan
  }, options)
}

export async function upsertFeature(workspace, ref, input, options = {}) {
  return mutatePlan(workspace, ref, (plan) => {
    let feature
    if (input.id) {
      feature = plan.features.find((item) => item.id === input.id)
      if (!feature) throw new Error(`фича ${input.id} не найдена; обновление по неизвестному ID запрещено`)
    }
    if (feature) {
      if (input.title !== undefined) feature.title = ensureString(input.title, 'feature.title')
      if (input.purpose !== undefined) feature.purpose = String(input.purpose ?? '').trim()
      if (input.scope !== undefined) feature.scope = ensureStringArray(input.scope, 'feature.scope')
      if (input.outOfScope !== undefined) feature.outOfScope = ensureStringArray(input.outOfScope, 'feature.outOfScope')
      if (input.doneWhen !== undefined) feature.doneWhen = ensureStringArray(input.doneWhen, 'feature.doneWhen')
      if (input.dependencies !== undefined) feature.dependencies = ensureStringArray(input.dependencies, 'feature.dependencies')
      if (input.stageId !== undefined) feature.stageId = ensureString(input.stageId, 'feature.stageId')
      if (Number.isFinite(input.order)) feature.order = input.order
      if (input.slug !== undefined) {
        const slug = slugify(input.slug, `feature-${feature.number}`)
        feature.slug = slug
        feature.id = `${plan.id}-${feature.number}-${slug}`
      }
    } else {
      const number = plan.nextFeatureNumber
      const title = ensureString(input.title, 'feature.title')
      const slug = slugify(input.slug || title, `feature-${pad(number)}`)
      const stageId = input.stageId || plan.stages[0].id
      if (!plan.stages.some((stage) => stage.id === stageId)) throw new Error(`неизвестный этап ${stageId}`)
      const maxOrder = plan.features.reduce((max, item) => Math.max(max, item.order), 0)
      feature = {
        id: `${plan.id}-${pad(number)}-${slug}`,
        planId: plan.id,
        number: pad(number),
        slug,
        stageId,
        order: Number.isFinite(input.order) ? input.order : maxOrder + 10,
        title,
        purpose: String(input.purpose ?? '').trim(),
        scope: ensureStringArray(input.scope, 'feature.scope'),
        outOfScope: ensureStringArray(input.outOfScope, 'feature.outOfScope'),
        dependencies: ensureStringArray(input.dependencies, 'feature.dependencies'),
        doneWhen: ensureStringArray(input.doneWhen, 'feature.doneWhen'),
        openQuestions: [],
        spec: null,
      }
      plan.features.push(feature)
      plan.nextFeatureNumber += 1
    }
    plan.features.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    return plan
  }, options)
}

export async function recordDecision(workspace, ref, input, options = {}) {
  return mutatePlan(workspace, ref, (plan) => {
    const id = input.id || `D-${pad((plan.decisions?.length ?? 0) + 1)}`
    if (plan.decisions?.some((item) => item.id === id)) throw new Error(`решение ${id} уже существует`)
    const record = {
      id,
      text: ensureString(input.text, 'decision.text'),
      source: input.source ?? 'user',
      evidence: ensureString(input.evidence, 'decision.evidence'),
      featureIds: ensureStringArray(input.featureIds, 'decision.featureIds'),
    }
    if (!DECISION_SOURCES.has(record.source)) throw new Error('decision.source: ожидается user, plan или project')
    plan.decisions.push(record)
    return plan
  }, options)
}

export async function setOpenQuestions(workspace, ref, featureRef, questions, options = {}) {
  return mutatePlan(workspace, ref, (plan) => {
    const feature = resolveFeature(plan, featureRef)
    const existing = feature.openQuestions ?? []
    const next = (Array.isArray(questions) ? questions : []).map((question, index) => ({
      id: question.id || `Q-${pad(index + 1)}`,
      question: ensureString(question.question, 'openQuestion.question'),
      blocking: question.blocking !== false,
      ...(typeof question.whyBlocking === 'string' && question.whyBlocking.trim() !== ''
        ? { whyBlocking: question.whyBlocking.trim() }
        : {}),
    }))
    if (next.length === existing.length && JSON.stringify(next) === JSON.stringify(existing)) return plan
    feature.openQuestions = next
    delete feature.clarificationsReviewedAt
    return plan
  }, options)
}

export async function markClarificationsReviewed(workspace, ref, featureRef, options = {}) {
  return mutatePlan(workspace, ref, (plan) => {
    const features = featureRef ? [resolveFeature(plan, featureRef)] : plan.features
    for (const feature of features) {
      if ((feature.openQuestions ?? []).some((question) => question.blocking)) {
        throw new Error(`нельзя отметить уточнения фичи ${feature.id}: есть блокирующие открытые вопросы`)
      }
      feature.clarificationsReviewedAt = nowIso()
    }
    return plan
  }, options)
}

export async function removeFeature(workspace, ref, featureRef, options = {}) {
  return mutatePlan(workspace, ref, (plan) => {
    const feature = resolveFeature(plan, featureRef)
    const users = plan.features.filter((item) => item.dependencies.includes(feature.id))
    if (users.length > 0) throw new Error(`нельзя удалить ${feature.id}: от неё зависят ${users.map((f) => f.id).join(', ')}`)
    plan.features = plan.features.filter((item) => item.id !== feature.id)
    return plan
  }, options)
}

export async function linkFeatureSpec(workspace, ref, featureRef, spec, options = {}) {
  return mutatePlan(workspace, ref, (plan) => {
    const feature = resolveFeature(plan, featureRef)
    const dir = String(spec.dir ?? '').replaceAll('\\', '/').replace(/^\.\//u, '')
    if (!isSafeRelativeSpec(dir)) throw new Error('spec.dir должен быть относительным путём без ..')
    for (const other of plan.features) {
      if (other.id !== feature.id && other.spec?.dir === dir) {
        throw new Error(`спека ${dir} уже привязана к ${other.id}`)
      }
    }
    feature.spec = {
      dir,
      sessionId: typeof spec.sessionId === 'string' ? spec.sessionId : '',
      linkedAt: spec.linkedAt || nowIso(),
    }
    return plan
  }, options)
}

export async function setApprovedRevision(workspace, ref, revision, options = {}) {
  return mutatePlan(workspace, ref, (plan) => {
    if (!Number.isInteger(revision) || revision < 0 || revision > plan.revision) {
      throw new Error('нельзя одобрить несуществующую ревизию')
    }
    const readiness = planReadiness(plan)
    if (!readiness.ok) {
      const details = readiness.errors.slice(0, 5).map((item) => item.message).join('; ')
      throw new Error(`план не готов к Approve: ${details}`)
    }
    plan.approvedRevision = revision
    return plan
  }, { ...options, bump: false })
}

export function approvalIsCurrent(plan) {
  return plan.approvedRevision !== null && plan.approvedRevision === plan.revision
}

export function resolvePlanPath(workspace, planDir, plan, ...parts) {
  return path.join(planDirOf(workspace, planDir, plan), ...parts)
}

export async function readSessionBinding(workspace, sessionId, options = {}) {
  const { planDir = DEFAULT_PLAN_DIR } = options
  if (!sessionId) return null
  const value = await readJsonStrict(path.join(sessionDir(workspace, planDir), `${safePart(sessionId)}.json`), null)
  return value?.planId ? value : null
}

async function bindSession(workspace, planId, sessionId, { planDir = DEFAULT_PLAN_DIR } = {}) {
  await mkdir(sessionDir(workspace, planDir), { recursive: true })
  const value = { planId, sessionId, boundAt: nowIso() }
  await writeJsonAtomic(path.join(sessionDir(workspace, planDir), `${safePart(sessionId)}.json`), value)
  return value
}

export { bindSession }

export async function bindSessionToPlan(workspace, planId, sessionId, options = {}) {
  return bindSession(workspace, planId, sessionId, options)
}

export async function clearSessionBinding(workspace, sessionId, options = {}) {
  const { planDir = DEFAULT_PLAN_DIR } = options
  const file = path.join(sessionDir(workspace, planDir), `${safePart(sessionId)}.json`)
  await rm(file, { force: true })
}

export async function readEditorLock(workspace, planDir, plan) {
  return readJsonStrict(path.join(planDirOf(workspace, planDir, plan), '.dplan', 'editor.json'), null)
}

export async function acquireEditor(workspace, planDir, plan, sessionId, options = {}) {
  const root = planDirOf(workspace, planDir, plan)
  return withLock(`editor:${path.resolve(workspace)}:${planDir}:${plan.id}`, () =>
    withFileLock(path.join(root, '.dplan', 'locks', 'editor'), async () => {
      const file = path.join(root, '.dplan', 'editor.json')
      const current = await readJsonStrict(file, null)
      if (options.expectedGeneration !== undefined && (current?.generation ?? 0) !== options.expectedGeneration) {
        return { ok: false, retry: true, current }
      }
      if (current?.sessionId && current.sessionId !== sessionId && current.active === true && !options.force) {
        return { ok: false, current }
      }
      const next = { sessionId, active: true, generation: (current?.generation ?? 0) + 1, acquiredAt: nowIso() }
      await writeJsonAtomic(file, next)
      return { ok: true, lock: next }
    }))
}

export async function releaseEditor(workspace, planDir, plan, sessionId) {
  const root = planDirOf(workspace, planDir, plan)
  await withLock(`editor:${path.resolve(workspace)}:${planDir}:${plan.id}`, () =>
    withFileLock(path.join(root, '.dplan', 'locks', 'editor'), async () => {
      const file = path.join(root, '.dplan', 'editor.json')
      const current = await readJsonStrict(file, null)
      if (current?.sessionId === sessionId) {
        await writeJsonAtomic(file, { sessionId: null, active: false, generation: (current.generation ?? 0) + 1, releasedAt: nowIso() })
      }
    }))
}

export async function markEditorInactiveForSession(workspace, planDir, sessionId) {
  const root = planRootOf(workspace, planDir)
  let entries = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const file = path.join(root, entry.name, '.dplan', 'editor.json')
    let lock
    try { lock = await readJsonStrict(file, null) } catch { continue }
    if (lock?.sessionId === sessionId && lock.active === true) {
      await writeJsonAtomic(file, { sessionId: null, active: false, generation: (lock.generation ?? 0) + 1, releasedAt: nowIso() })
    }
  }
}

export async function readAutoState(workspace, planDir, plan) {
  const file = path.join(planDirOf(workspace, planDir, plan), '.dplan', 'auto.json')
  const state = await readJsonStrict(file, null)
  const base = {
    schemaVersion: 2,
    mode: 'manual',
    controllerSessionId: null,
    autoReturn: false,
    generation: 0,
    pendingAction: null,
    pausedReason: '',
    stopReason: '',
    queue: [],
    runs: {},
    gates: {
      auto: { build: 0, accept: 0 },
      manual: { g1: 0, g2: 0 },
      parks: { g1: 0, g2: 0 },
    },
    parks: { total: 0, byKind: {}, byCode: {} },
    transport: { total: 0, byFeature: {}, bySession: {}, recent: [] },
  }
  const result = { ...base, ...(state ?? {}) }
  result.gates = {
    auto: { ...base.gates.auto, ...(state?.gates?.auto ?? {}) },
    manual: { ...base.gates.manual, ...(state?.gates?.manual ?? {}) },
    parks: { ...base.gates.parks, ...(state?.gates?.parks ?? {}) },
  }
  result.parks = {
    total: Number(state?.parks?.total) || 0,
    byKind: { ...(state?.parks?.byKind ?? {}) },
    byCode: { ...(state?.parks?.byCode ?? {}) },
  }
  result.transport = {
    total: Number(state?.transport?.total) || 0,
    byFeature: { ...(state?.transport?.byFeature ?? {}) },
    bySession: { ...(state?.transport?.bySession ?? {}) },
    recent: Array.isArray(state?.transport?.recent) ? [...state.transport.recent] : [],
  }
  return result
}

export async function writeAutoState(workspace, planDir, plan, state) {
  const file = path.join(planDirOf(workspace, planDir, plan), '.dplan', 'auto.json')
  await writeJsonAtomic(file, { ...state, schemaVersion: 3 })
  return state
}

export async function readDecisions(workspace, planDir, plan) {
  const file = path.join(planDirOf(workspace, planDir, plan), '.dplan', 'decisions.jsonl')
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      // A broken log line is skipped instead of breaking status rendering.
    }
  }
  return out
}

export async function appendDecision(workspace, planDir, plan, entry) {
  const file = path.join(planDirOf(workspace, planDir, plan), '.dplan', 'decisions.jsonl')
  await mkdir(path.dirname(file), { recursive: true })
  const record = { time: nowIso(), ...entry }
  await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8')
  return record
}

function featureStatusKey(feature, statuses) {
  return statuses?.[feature.id]?.key ?? (feature.spec ? 'unknown' : 'new')
}

function mdList(items) {
  return items.length === 0 ? '_не задано_' : items.map((item) => `- ${item}`).join('\n')
}

export function renderDecisionsMarkdown(decisions) {
  const rows = decisions.length === 0
    ? '_Решений пока нет._'
    : decisions.map((entry) => {
      const title = entry.featureId ? `${entry.featureId}` : 'план'
      return [
        `### ${entry.time} — ${title}`,
        '',
        `- **Триггер:** ${entry.trigger ?? '—'}`,
        `- **Решение:** ${entry.decision ?? '—'}`,
        entry.rationale ? `- **Основание:** ${entry.rationale}` : '',
        entry.source ? `- **Источник:** ${entry.source}` : '',
        entry.actor ? `- **Кто:** ${entry.actor}` : '',
        '',
      ].filter(Boolean).join('\n')
    }).join('\n')
  return [
    '<!-- Generated by dsh-dplan from .dplan/decisions.jsonl. Do not edit manually. -->',
    '# Журнал решений',
    '',
    rows,
    '',
  ].join('\n')
}

export function renderViews(plan, statuses = {}, decisions = []) {
  const counts = countStatuses(plan, statuses)
  const progress = progressOf(plan, statuses)
  const approved = approvalIsCurrent(plan)
  const lines = [
    '<!-- Generated by dsh-dplan from plan.json. Do not edit manually; use /dplan sync force. -->',
    `# ${plan.title}`,
    '',
    plan.summary || '_Описание плана пока не заполнено._',
    '',
    `**План:** ${plan.id}-${plan.slug} · **Ревизия:** ${plan.revision} · **Одобрение:** ${approved ? `ревизия ${plan.approvedRevision}` : 'не одобрен или устарело'}`,
    '',
  ]
  const planDecisions = plan.decisions ?? []
  if (planDecisions.length > 0) {
    lines.push('## Зафиксированные решения', '')
    for (const decision of planDecisions) lines.push(`- **${decision.id}** — ${decision.text} (${decision.evidence})`)
    lines.push('')
  }
  const openQuestions = plan.features.flatMap((feature) => (feature.openQuestions ?? [])
    .map((question) => ({ featureId: feature.id, ...question })))
  if (openQuestions.length > 0) {
    lines.push('## Открытые вопросы', '')
    for (const question of openQuestions) {
      lines.push(`- ${question.blocking ? '**Блокирует**' : 'Не блокирует'} · ${question.featureId} · ${question.id}: ${question.question}`)
    }
    lines.push('')
  }
  lines.push('## Прогресс', '')
  if (progress.total === 0) lines.push('_В плане пока нет фич._')
  else lines.push(`Завершено **${progress.done} из ${progress.total}** (${progress.percent}%).`)
  lines.push('', ...['new', 'planned', 'in_progress', 'done', 'unknown']
    .filter((key) => counts[key] > 0)
    .map((key) => `- ${statusLabel(key)}: ${counts[key]}`), '', '## Этапы и фичи', '')
  for (const stage of normalizeStages(plan.stages)) {
    lines.push(`### ${stage.title}`, '')
    if (stage.description) lines.push(stage.description, '')
    const features = plan.features.filter((feature) => feature.stageId === stage.id).sort((a, b) => a.order - b.order)
    if (features.length === 0) lines.push('_Фич на этом этапе нет._', '')
    for (const feature of features) {
      const key = featureStatusKey(feature, statuses)
      const spec = feature.spec ? ` · спека: \`${feature.spec.dir}\`` : ''
      lines.push(`- **${feature.id}** — ${feature.title} — **${statusLabel(key)}** — [карточка](features/${feature.id}.md)${spec}`)
    }
    lines.push('')
  }
  const files = { 'master-plan.md': `${lines.join('\n').trimEnd()}\n` }
  for (const feature of plan.features) {
    const key = featureStatusKey(feature, statuses)
    const stage = plan.stages.find((item) => item.id === feature.stageId)
    const featureDecisions = planDecisions.filter((decision) => (decision.featureIds ?? []).length === 0 || decision.featureIds.includes(feature.id))
    const card = [
      '<!-- Generated by dsh-dplan from plan.json. Do not edit manually; use /dplan sync force. -->',
      `# ${feature.id} — ${feature.title}`,
      '',
      `- **План:** ${plan.id}-${plan.slug} — ${plan.title}`,
      `- **Этап:** ${stage?.title ?? feature.stageId}`,
      `- **Статус:** ${statusLabel(key)}`,
      `- **Зависимости:** ${feature.dependencies.length === 0 ? '—' : feature.dependencies.join(', ')}`,
      `- **Спека dspec:** ${feature.spec ? `\`${feature.spec.dir}\` (сессия \`${feature.spec.sessionId || '—'}\`)` : 'ещё не создана'}`,
      '',
      '## Назначение',
      '',
      feature.purpose || '_не задано_',
      '',
      '## Функциональные границы',
      '',
      '### Входит',
      '',
      mdList(feature.scope),
      '',
      '### Не входит',
      '',
      mdList(feature.outOfScope),
      '',
      '## Критерии готовности',
      '',
      mdList(feature.doneWhen),
      '',
      '## Зафиксированные решения',
      '',
      featureDecisions.length === 0 ? '_не задано_' : featureDecisions.map((decision) => `- **${decision.id}** — ${decision.text} (${decision.evidence})`).join('\n'),
      '',
      '## Открытые вопросы',
      '',
      (feature.openQuestions ?? []).length === 0
        ? '_нет_'
        : feature.openQuestions.map((question) => `- ${question.blocking ? '**Блокирует**' : 'Не блокирует'} · ${question.id}: ${question.question}`).join('\n'),
      '',
      `**Уточнения проверены:** ${feature.clarificationsReviewedAt ?? 'нет'}`,
      '',
    ].join('\n')
    files[`features/${feature.id}.md`] = card
  }
  files['decisions.md'] = renderDecisionsMarkdown(decisions)
  return files
}

export async function syncViews(workspace, plan, statuses = {}, decisions = [], options = {}) {
  const { planDir = DEFAULT_PLAN_DIR, force = false } = options
  return withLock(`views:${path.resolve(workspace)}:${planDir}:${plan.id}`, async () => {
    const root = planDirOf(workspace, planDir, plan)
    const hashFile = path.join(root, '.dplan', 'renders.json')
    const previous = await readJson(hashFile, {})
    const files = renderViews(plan, statuses, decisions)
    const conflicts = []
    const written = []
    const nextHashes = { ...previous }
    for (const [rel, content] of Object.entries(files)) {
      const file = path.join(root, ...rel.split('/'))
      let current = null
      try {
        current = await readFile(file, 'utf8')
      } catch {
        current = null
      }
      const lastHash = previous[rel]
      if (current !== null) {
        const ownerHash = sha256(current)
        const unchanged = ownerHash === lastHash
        const adoptable = lastHash === undefined && current === content
        if (!unchanged && !adoptable && !force) {
          conflicts.push({ path: rel, reason: 'файл изменён вручную' })
          continue
        }
      }
      if (current !== content) {
        await writeFileAtomic(file, content)
        written.push(rel)
      }
      nextHashes[rel] = sha256(content)
    }
    await writeJsonAtomic(hashFile, nextHashes)
    return { conflicts, written }
  })
}
