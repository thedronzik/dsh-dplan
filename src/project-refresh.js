import path from 'node:path'
import { withFileLock, withLock } from './lock.js'
import { nowIso, readJsonStrict, writeJsonAtomic } from './util.js'

function refreshFile(workspace, planDir) {
  return path.join(path.resolve(workspace, planDir), '.dplan', 'project-refresh.json')
}

function refreshLock(workspace, planDir) {
  return path.join(path.resolve(workspace, planDir), '.dplan', 'locks', 'project-refresh')
}

async function withRefreshLock(workspace, planDir, fn) {
  return withLock(`dplan:project-refresh:${path.resolve(workspace)}:${planDir}`, () =>
    withFileLock(refreshLock(workspace, planDir), fn))
}

async function readLedger(workspace, planDir) {
  const ledger = await readJsonStrict(refreshFile(workspace, planDir), { schemaVersion: 1, entries: {} })
  if (!ledger || typeof ledger !== 'object' || !ledger.entries || typeof ledger.entries !== 'object') {
    return { schemaVersion: 1, entries: {} }
  }
  return ledger
}

function prune(entries) {
  const rows = Object.entries(entries)
  if (rows.length <= 20) return entries
  rows.sort((a, b) => String(b[1]?.at ?? '').localeCompare(String(a[1]?.at ?? '')))
  return Object.fromEntries(rows.slice(0, 20))
}

export function refreshKeyOf(exact) {
  const caps = Array.isArray(exact?.capabilities) ? exact.capabilities : []
  if (!caps.includes('project-refresh-version')) return ''
  const key = exact?.project?.refreshKey
  return typeof key === 'string' && key.trim() !== '' ? key.trim() : ''
}

export async function projectRefreshState(workspace, planDir, key) {
  if (!key) return null
  return withRefreshLock(workspace, planDir, async () => {
    const ledger = await readLedger(workspace, planDir)
    return ledger.entries[key] ?? null
  })
}

export async function claimProjectRefresh(workspace, planDir, key, actionId) {
  return withRefreshLock(workspace, planDir, async () => {
    const ledger = await readLedger(workspace, planDir)
    const existing = ledger.entries[key]
    if (existing) return { allowed: false, state: existing.state, entry: existing }
    ledger.entries[key] = { state: 'claimed', actionId, at: nowIso() }
    ledger.entries = prune(ledger.entries)
    await writeJsonAtomic(refreshFile(workspace, planDir), ledger)
    return { allowed: true, state: 'claimed' }
  })
}

export async function finishProjectRefresh(workspace, planDir, key, state, detail = {}) {
  return withRefreshLock(workspace, planDir, async () => {
    const ledger = await readLedger(workspace, planDir)
    ledger.entries[key] = { ...detail, state, at: nowIso() }
    ledger.entries = prune(ledger.entries)
    await writeJsonAtomic(refreshFile(workspace, planDir), ledger)
    return ledger.entries[key]
  })
}

export async function releaseProjectRefreshClaim(workspace, planDir, key, actionId) {
  if (!key) return false
  return withRefreshLock(workspace, planDir, async () => {
    const ledger = await readLedger(workspace, planDir)
    if (ledger.entries[key]?.state === 'claimed' && ledger.entries[key]?.actionId === actionId) {
      delete ledger.entries[key]
      await writeJsonAtomic(refreshFile(workspace, planDir), ledger)
      return true
    }
    return false
  })
}

export async function clearFailedProjectRefresh(workspace, planDir) {
  return withRefreshLock(workspace, planDir, async () => {
    const ledger = await readLedger(workspace, planDir)
    for (const [key, entry] of Object.entries(ledger.entries)) {
      const age = Date.now() - Date.parse(entry?.at ?? '')
      if (entry?.state === 'failed' || (entry?.state === 'claimed' && (!Number.isFinite(age) || age > 10 * 60 * 1000))) {
        delete ledger.entries[key]
      }
    }
    await writeJsonAtomic(refreshFile(workspace, planDir), ledger)
    return ledger
  })
}
