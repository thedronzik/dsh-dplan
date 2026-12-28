import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { withLock } from './lock.js'
import { countStatuses, progressOf, statusLabel } from './status.js'
import {
  ensureString,
  ensureStringArray,
  exists,
  nowIso,
  readJson,
  safePart,
  sha256,
  slugify,
  writeFileAtomic,
  writeJsonAtomic,
} from './util.js'

export const PLAN_SCHEMA = 1
export const DEFAULT_PLAN_DIR = 'docs/plan'

export function planRootOf(workspace, planDir = DEFAULT_PLAN_DIR) {
  return path.resolve(workspace, planDir)
}

export function planDirOf(workspace, planDir, plan) {
  return path.join(planRootOf(workspace, planDir), plan._dir ?? `${plan.id}-${plan.slug}`)
}

function registryPath(workspace, planDir) {
  return path.join(planRootOf(workspace, planDir), 'plans.json')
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
  if (plan.schemaVersion !== PLAN_SCHEMA) throw new Error(`plan.json: schemaVersion должен быть ${PLAN_SCHEMA}`)
  if (!/^\d{3,}$/u.test(String(plan.id ?? ''))) throw new Error('plan.json: id должен быть числом из минимум трёх цифр')
  ensureString(plan.slug, 'plan.json.slug')
  ensureString(plan.title, 'plan.json.title')
  if (!Number.isInteger(plan.revision) || plan.revision < 0) throw new Error('plan.json.revision: ожидается целое >= 0')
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
  const sorted = [...plan.features].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  const byId = new Map()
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
  return plan
}

function isSafeRelativeSpec(value) {
  const normalized = value.replaceAll('\\', '/')
  if (normalized === '' || normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return false
  const parts = normalized.split('/')
  return !parts.some((part) => part === '..' || part === '')
}

async function readRegistryRaw(workspace, planDir) {
  return readJson(registryPath(workspace, planDir), { schemaVersion: PLAN_SCHEMA, nextPlanNumber: 1, plans: [] })
}

async function saveRegistry(workspace, planDir, registry) {
  await writeJsonAtomic(registryPath(workspace, planDir), registry)
}

async function readPlanFile(workspace, planDir, entry) {
  const file = path.join(planRootOf(workspace, planDir), entry.dir, 'plan.json')
  const plan = await readJson(file, null)
  if (!plan) throw new Error(`не найден plan.json плана ${entry.id}: ${file}`)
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
  return withLock(`registry:${path.resolve(workspace)}:${planDir}`, async () => {
    const registry = await readRegistryRaw(workspace, planDir)
    const id = pad(registry.nextPlanNumber)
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
      revision: 0,
      approvedRevision: null,
      nextFeatureNumber: 1,
      stages: [{ id: 'main', title: 'Основной этап', description: '', order: 1 }],
      features: [],
    }
    validatePlan(plan)
    const planPath = path.join(planRootOf(workspace, planDir), dir)
    await mkdir(path.join(planPath, 'features'), { recursive: true })
    await mkdir(path.join(planPath, '.dplan'), { recursive: true })
    const { _dir, ...stored } = { ...plan, _dir: dir }
    await writeJsonAtomic(path.join(planPath, 'plan.json'), stored)
    registry.nextPlanNumber += 1
    registry.plans.push({ id, slug, title: plan.title, dir, createdAt: now })
    await saveRegistry(workspace, planDir, registry)
    if (sessionId) await bindSession(workspace, id, sessionId, { planDir })
    plan._dir = dir
    return plan
  })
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
  return withLock(`plan:${path.resolve(workspace)}:${planDir}:${plan.id}`, async () => {
    const current = await loadPlan(workspace, plan.id, { planDir })
    const before = JSON.stringify(storedPlan(current))
    const result = await mutate(current)
    validatePlan(current)
    if (JSON.stringify(storedPlan(current)) !== before) {
      if (bump) current.revision += 1
      await savePlan(workspace, current, { planDir })
      const registry = await readRegistryRaw(workspace, planDir)
      const entry = registry.plans.find((item) => item.id === current.id)
      if (entry && (entry.title !== current.title || entry.slug !== current.slug)) {
        entry.title = current.title
        entry.slug = current.slug
        await saveRegistry(workspace, planDir, registry)
      }
    }
    return result === undefined ? current : result
  })
}

export async function updatePlanMeta(workspace, ref, patch, options = {}) {
  return mutatePlan(workspace, ref, (plan) => {
    if (typeof patch.title === 'string') plan.title = ensureString(patch.title, 'title')
    if (typeof patch.summary === 'string') plan.summary = patch.summary.trim()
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
    if (input.id) feature = plan.features.find((item) => item.id === input.id)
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
        spec: null,
      }
      plan.features.push(feature)
      plan.nextFeatureNumber += 1
    }
    plan.features.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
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
  const value = await readJson(path.join(sessionDir(workspace, planDir), `${safePart(sessionId)}.json`), null)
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
  if (exists(file)) await writeFileAtomic(file, '')
}

export async function readEditorLock(workspace, planDir, plan) {
  return readJson(path.join(planDirOf(workspace, planDir, plan), '.dplan', 'editor.json'), null)
}

export async function acquireEditor(workspace, planDir, plan, sessionId, options = {}) {
  const file = path.join(planDirOf(workspace, planDir, plan), '.dplan', 'editor.json')
  const current = await readJson(file, null)
  if (current?.sessionId && current.sessionId !== sessionId && current.active === true && !options.force) {
    return { ok: false, current }
  }
  const next = { sessionId, active: true, acquiredAt: nowIso() }
  await writeJsonAtomic(file, next)
  return { ok: true, lock: next }
}

export async function releaseEditor(workspace, planDir, plan, sessionId) {
  const file = path.join(planDirOf(workspace, planDir, plan), '.dplan', 'editor.json')
  const current = await readJson(file, null)
  if (current?.sessionId === sessionId) await writeJsonAtomic(file, { sessionId: null, active: false, releasedAt: nowIso() })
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
    const lock = await readJson(file, null)
    if (lock?.sessionId === sessionId && lock.active === true) {
      await writeJsonAtomic(file, { sessionId: null, active: false, releasedAt: nowIso() })
    }
  }
}

export async function readAutoState(workspace, planDir, plan) {
  const file = path.join(planDirOf(workspace, planDir, plan), '.dplan', 'auto.json')
  const state = await readJson(file, null)
  return {
    schemaVersion: 1,
    mode: 'manual',
    controllerSessionId: null,
    autoReturn: false,
    queue: [],
    runs: {},
    ...(state ?? {}),
  }
}

export async function writeAutoState(workspace, planDir, plan, state) {
  const file = path.join(planDirOf(workspace, planDir, plan), '.dplan', 'auto.json')
  await writeJsonAtomic(file, { ...state, schemaVersion: 1 })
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
    '## Прогресс',
    '',
  ]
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
