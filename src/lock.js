import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'

const tails = new Map()
const host = hostname()

/** Serialize async work per key inside this Host process. */
export function withLock(key, fn) {
  const previous = tails.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const tail = run.then(() => {}, () => {})
  tails.set(key, tail)
  tail.finally(() => {
    if (tails.get(key) === tail) tails.delete(key)
  })
  return run
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Cross-process mutex for a local workspace. It is deliberately short-lived and
 * fail-closed: a second Host waits for a bounded time instead of racing writes.
 */
export async function withFileLock(lockDir, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  const ownerFile = path.join(lockDir, 'owner.json')
  const nonce = randomUUID()
  const deadline = Date.now() + timeoutMs
  let acquired = false
  while (!acquired) {
    let created = false
    try {
      await mkdir(path.dirname(lockDir), { recursive: true })
      await mkdir(lockDir)
      created = true
      await writeFile(ownerFile, JSON.stringify({ pid: process.pid, host, nonce, createdAt: Date.now() }), 'utf8')
      acquired = true
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        if (created) await rm(lockDir, { recursive: true, force: true }).catch(() => {})
        throw error
      }
      let stale = false
      try {
        const owner = JSON.parse(await readFile(ownerFile, 'utf8'))
        const age = Date.now() - Number(owner.createdAt ?? 0)
        stale = owner.host === host && !processIsAlive(owner.pid) && age > 500
      } catch {
        // A crash between mkdir and owner write leaves a lock directory without an owner.
        try {
          stale = Date.now() - (await stat(lockDir)).mtimeMs > Math.min(staleMs, 2000)
        } catch { /* another process may already have removed it */ }
      }
      if (stale) {
        try { await rm(lockDir, { recursive: true, force: true }) } catch { /* retry */ }
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Операция уже выполняется другим экземпляром dsh-dplan (${path.basename(lockDir)})`)
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  try {
    return await fn()
  } finally {
    try {
      const owner = JSON.parse(await readFile(ownerFile, 'utf8'))
      if (owner.nonce === nonce) await rm(lockDir, { recursive: true, force: true })
    } catch { /* already released or reclaimed */ }
  }
}
