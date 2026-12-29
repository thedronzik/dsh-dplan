import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

export class StateFileError extends Error {
  constructor(file, reason, options = {}) {
    super(`${path.basename(file)}: ${reason}`, options)
    this.name = 'StateFileError'
    this.code = 'DPLAN_STATE_CORRUPT'
    this.file = file
  }
}

/** Read an optional file: malformed JSON is still an error, only ENOENT uses the fallback. */
export async function readJsonStrict(file, fallback = undefined) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT' && fallback !== undefined) return fallback
    throw error
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new StateFileError(file, 'JSON повреждён или не читается', { cause: error })
  }
}

/** Read a non-critical file where absence or corruption may safely degrade. */
export async function readJson(file, fallback) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value ?? fallback
  } catch {
    return fallback
  }
}

export async function writeFileAtomic(file, content) {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  let handle
  try {
    handle = await open(temp, 'w')
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temp, file)
  } catch (error) {
    try { await handle?.close() } catch { /* ignore */ }
    try { await unlink(temp) } catch { /* ignore */ }
    throw error
  }
  // Best-effort directory durability. Windows does not support fsync on directories.
  try {
    const dir = await open(path.dirname(file), 'r')
    try { await dir.sync() } finally { await dir.close() }
  } catch { /* optional */ }
}

export function writeJsonAtomic(file, value) {
  return writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`)
}

export function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

export function exists(file) {
  return existsSync(file)
}

export function nowIso() {
  return new Date().toISOString()
}

const TRANSLIT = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '',
  э: 'e', ю: 'yu', я: 'ya',
}

export function slugify(value, fallback = 'plan') {
  const source = String(value ?? '').trim().toLowerCase()
  const latin = [...source].map((char) => TRANSLIT[char] ?? char).join('')
  const slug = latin.replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 48)
  return slug || fallback
}

export function safePart(value) {
  const text = String(value ?? '').replace(/[^A-Za-z0-9._-]+/gu, '_').slice(0, 120)
  return text || 'session'
}

export function ensureString(value, name, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw new Error(`${name}: ожидается строка`)
  const text = value.trim()
  if (!allowEmpty && text === '') throw new Error(`${name}: пустое значение`)
  return text
}

export function ensureStringArray(value, name) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${name}: ожидается массив строк`)
  }
  return value.map((item) => item.trim()).filter(Boolean)
}

export function relativeInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.split(path.sep).join('/')
}
