import { readFileSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { exists, readJson, relativeInside, safePart } from './util.js'

const OLD_STAGES = {
  draft: 'draft',
  planned: 'draft',
  sliced: 'ready',
  reopened: 'ready',
  ready: 'ready',
  approved: 'working',
  implemented: 'working',
  working: 'working',
  verified: 'review',
  review: 'review',
  completed: 'done',
  done: 'done',
}

export function normalizeDspecStage(stage) {
  const value = String(stage ?? '').trim()
  return OLD_STAGES[value] ?? 'draft'
}

export function coarseFromStage(stage, { acceptedAt = '' } = {}) {
  const normalized = normalizeDspecStage(stage)
  if (acceptedAt !== '' || normalized === 'done') return 'done'
  if (normalized === 'working' || normalized === 'review') return 'in_progress'
  return 'planned'
}

export async function isDirectory(target) {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

export function specsRootOf(workspace, specsDir = 'context/spec') {
  return path.resolve(workspace, specsDir)
}

export async function readSessionPointer(workspace, sessionId) {
  if (!sessionId) return null
  const file = path.resolve(workspace, '.dspec', 'sessions', `${safePart(sessionId)}.json`)
  return readJson(file, null)
}

export function hasDspecSessionPointer(workspace, sessionId) {
  if (!sessionId) return false
  try {
    const file = path.resolve(workspace, '.dspec', 'sessions', `${safePart(sessionId)}.json`)
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return typeof value?.spec === 'string' && value.spec.trim() !== ''
  } catch {
    return false
  }
}

export async function readSpecStateFile(specDir) {
  const file = path.join(specDir, 'state.json')
  if (!exists(file)) return { state: {}, missing: true, broken: false }
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { state: {}, missing: false, broken: true, reason: 'state.json не является объектом' }
    }
    return { state: parsed, missing: false, broken: false }
  } catch (error) {
    return { state: {}, missing: false, broken: true, reason: `state.json не читается: ${error.message}` }
  }
}

async function specDirs(root) {
  let entries = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
}

export function markerFeatureIds(text) {
  return [...text.matchAll(/dplan:feature=([A-Za-z0-9._-]+)/gu)].map((match) => match[1])
}

export async function scanMarkerIndex(workspace, specsDir = 'context/spec') {
  const root = specsRootOf(workspace, specsDir)
  const index = new Map()
  for (const name of await specDirs(root)) {
    try {
      const text = await readFile(path.join(root, name, 'request.md'), 'utf8')
      for (const featureId of new Set(markerFeatureIds(text))) {
        const directions = index.get(featureId) ?? []
        directions.push(name)
        index.set(featureId, directions)
      }
    } catch {
      // request.md is optional for legacy specs
    }
  }
  return index
}

export async function markerDirs(workspace, featureId, specsDir = 'context/spec') {
  const index = await scanMarkerIndex(workspace, specsDir)
  return index.get(featureId) ?? []
}

export async function resolveSpecLocation(workspace, feature, options = {}) {
  const { specsDir = 'context/spec' } = options
  const root = specsRootOf(workspace, specsDir)
  const linked = feature.spec?.dir
  const linkedPath = linked ? path.resolve(workspace, linked) : null
  const linkedRel = linkedPath ? relativeInside(root, linkedPath) : null
  const linkedExists = linkedPath !== null && linkedRel !== null && await isDirectory(linkedPath)
  const markers = options.markerIndex
    ? (options.markerIndex.get(feature.id) ?? [])
    : await markerDirs(workspace, feature.id, specsDir)

  if (markers.length > 1) {
    return {
      dir: null,
      rel: null,
      corrected: false,
      warning: `маркер ${feature.id} найден в нескольких спеках: ${markers.join(', ')}`,
    }
  }
  if (markers.length === 1) {
    const name = markers[0]
    const full = path.join(root, name)
    const rel = path.relative(workspace, full).split(path.sep).join('/')
    return {
      dir: full,
      name,
      rel,
      corrected: linked !== rel,
      warning: linked && linked !== rel ? `каталог спеки переименован: ${linked} → ${rel}` : '',
    }
  }
  if (linkedExists) {
    const name = path.basename(linkedPath)
    const rel = path.relative(workspace, linkedPath).split(path.sep).join('/')
    return { dir: linkedPath, name, rel, corrected: false, warning: '' }
  }
  if (linked) return { dir: null, rel: null, corrected: false, warning: `каталог спеки не найден: ${linked}` }

  const pointer = await readSessionPointer(workspace, feature.spec?.sessionId ?? '')
  if (pointer?.spec) {
    const target = path.resolve(root, pointer.spec)
    const rel = relativeInside(root, target)
    if (rel && await isDirectory(target)) {
      const workspaceRel = path.relative(workspace, target).split(path.sep).join('/')
      return { dir: target, name: pointer.spec, rel: workspaceRel, corrected: true, warning: 'привязка восстановлена по указателю сессии' }
    }
  }
  return null
}

function providerList(value) {
  if (Array.isArray(value)) return value
  if (Array.isArray(value?.specs)) return value.specs
  if (Array.isArray(value?.items)) return value.items
  return []
}

export async function statusFromProvider(provider, workspace) {
  if (!provider || typeof provider.list !== 'function') return null
  try {
    const value = await provider.list(workspace)
    const list = providerList(value)
    const map = new Map()
    for (const item of list) {
      if (item && (item.dir || item.id)) map.set(String(item.dir ?? item.id), item)
    }
    return { map, raw: value }
  } catch {
    return null
  }
}

export async function statusesForPlan(workspace, plan, options = {}) {
  const { specsDir = 'context/spec', provider = null } = options
  const providerStatus = await statusFromProvider(provider, workspace)
  const statuses = {}
  const links = []
  const snapshots = {}
  const byDir = new Map()
  const locs = new Map()
  const markerIndex = await scanMarkerIndex(workspace, specsDir)

  for (const feature of plan.features) {
    const loc = await resolveSpecLocation(workspace, feature, { specsDir, markerIndex })
    locs.set(feature.id, loc)
    if (loc?.dir) {
      const list = byDir.get(loc.dir) ?? []
      list.push(feature.id)
      byDir.set(loc.dir, list)
    }
  }

  for (const feature of plan.features) {
    const loc = locs.get(feature.id)
    let status
    if (!feature.spec && !loc?.dir) {
      status = { key: 'new', reason: '' }
    } else if (!loc?.dir) {
      status = { key: 'unknown', reason: loc?.warning || 'спека не найдена' }
    } else {
      const owners = byDir.get(loc.dir) ?? []
      if (owners.length > 1) {
        status = { key: 'unknown', reason: `одна спека привязана к нескольким фичам: ${owners.join(', ')}` }
      } else {
        if (loc.rel !== feature.spec?.dir) {
          links.push({ featureId: feature.id, dir: loc.rel })
        }
        const fromProvider = providerStatus?.map.get(loc.name) ?? providerStatus?.map.get(String(loc.dir)) ?? providerStatus?.map.get(loc.rel)
        if (fromProvider && typeof fromProvider.stage === 'string') {
          const blocked = Array.isArray(fromProvider.blockers) ? fromProvider.blockers.length > 0
            : Array.isArray(fromProvider.problems) && fromProvider.problems.length > 0
          const stage = normalizeDspecStage(fromProvider.stage)
          const acceptedAt = typeof fromProvider.acceptedAt === 'string' ? fromProvider.acceptedAt.trim() : ''
          const done = acceptedAt !== '' || stage === 'done'
          const residual = blocked ? (Array.isArray(fromProvider.blockers) ? fromProvider.blockers : fromProvider.problems) : []
          const warningText = residual.length > 0
            ? `предупреждения dspec после завершения: ${residual.slice(0, 2).map((item) => item?.message ?? item?.code ?? String(item)).join('; ')}`
            : ''
          status = {
            key: done ? 'done' : tokenKey(stage, acceptedAt, blocked),
            stage,
            reason: done ? warningText : (blocked ? 'есть структурированные блокировки dspec' : ''),
            source: 'provider',
            raw: fromProvider,
          }
          if (done && residual.length > 0) status.warnings = residual
        } else {
          const read = await readSpecStateFile(loc.dir)
          snapshots[loc.rel] = read
          if (read.broken) {
            status = { key: 'unknown', reason: read.reason }
          } else {
            const state = read.state
            const acceptedAt = typeof state.acceptedAt === 'string' ? state.acceptedAt.trim() : ''
            const stage = typeof state.stage === 'string' ? state.stage : ''
            if (stage === '' && read.missing) {
              status = { key: 'planned', reason: '', stage: 'draft-or-ready' }
            } else {
              status = {
                key: coarseFromStage(stage, { acceptedAt }),
                stage: normalizeDspecStage(stage),
                reason: loc.warning ?? '',
              }
            }
          }
        }
        if (loc.warning && status.key !== 'unknown') status.reason = [status.reason, loc.warning].filter(Boolean).join('; ')
      }
    }
    statuses[feature.id] = status
  }
  return { statuses, links, snapshots, providerUsed: providerStatus !== null }
}

function tokenKey(stage, acceptedAt, blocked) {
  if (blocked) return 'unknown'
  return coarseFromStage(stage, { acceptedAt })
}

export function featureRequestText(plan, feature) {
  const stage = plan.stages.find((item) => item.id === feature.stageId)
  const lines = [
    feature.title,
    '',
    `Функциональное описание фичи ${feature.id} — «${feature.title}».`,
    `План: ${plan.id}-${plan.slug} — ${plan.title}. Этап: ${stage?.title ?? feature.stageId}.`,
    '',
    'Назначение:',
    feature.purpose || 'не задано',
    '',
    'Входит:',
    ...(feature.scope.length === 0 ? ['- не задано'] : feature.scope.map((item) => `- ${item}`)),
    '',
    'Не входит:',
    ...(feature.outOfScope.length === 0 ? ['- не задано'] : feature.outOfScope.map((item) => `- ${item}`)),
    '',
    'Критерии готовности:',
    ...(feature.doneWhen.length === 0 ? ['- не задано'] : feature.doneWhen.map((item) => `- ${item}`)),
    '',
    `Зависимости: ${feature.dependencies.length === 0 ? 'нет' : feature.dependencies.join(', ')}`,
    '',
    `<!-- dplan:feature=${feature.id}; dplan:plan=${plan.id}-${plan.slug} -->`,
  ]
  return lines.join('\n')
}

export function composeDspecNewCommand(plan, feature) {
  return `/dspec new ${featureRequestText(plan, feature)}`
}

export const DSPEC_BUILD_COMMAND = '/dspec build'
export const DSPEC_ACCEPT_COMMAND = '/dspec accept'

export function specIdFromDir(dir) {
  const normalized = String(dir ?? '').replaceAll('\\', '/').replace(/\/+$/u, '')
  const id = normalized.split('/').pop() ?? ''
  if (id === '' || /[\r\n]/u.test(id)) throw new Error('не удалось определить явный ID спеки dspec')
  return id
}

export function composeDspecContinueCommand(specId) {
  const id = String(specId ?? '').trim()
  if (id === '' || /[\r\n]/u.test(id)) throw new Error('для /dspec continue нужен явный однострочный ID спеки')
  return `/dspec continue ${id}`
}

export function dspecCommandKind(line) {
  if (typeof line !== 'string') return null
  if (line === DSPEC_BUILD_COMMAND) return 'build'
  if (line === DSPEC_ACCEPT_COMMAND) return 'accept'
  if (line === '/dspec project refresh') return 'project-refresh'
  if (line.startsWith('/dspec new ') && line.trim().length > '/dspec new'.length) return 'new'
  const continued = /^\/dspec continue ([^\r\n]+)$/u.exec(line)
  if (continued && continued[1] === continued[1].trim() && continued[1] !== '') return 'continue'
  return null
}

export function assertDspecCommand(line, expectedKind) {
  const kind = dspecCommandKind(line)
  if (kind !== expectedKind) {
    throw new Error(`команда для dspec-сессии не разрешена: ожидалась ${expectedKind}`)
  }
  return line
}
