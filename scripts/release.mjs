#!/usr/bin/env node
/**
 * Релиз dsh-dplan: проверка версии и CHANGELOG, тесты, бейджи README, тег,
 * push и GitHub Release. Запуск: node scripts/release.mjs <версия> [--dry-run]
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const version = args.find((arg) => !arg.startsWith('--'))
const fail = (message) => {
  console.error(`релиз остановлен: ${message}`)
  process.exit(1)
}

if (!version) fail('использование: node scripts/release.mjs <версия> [--dry-run]')
if (!/^\d+\.\d+\.\d+$/u.test(version)) fail('версия должна быть в формате X.Y.Z')

const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
if (manifest.version !== version) {
  fail(`версия в package.json — ${manifest.version}, а релиз просит ${version}`)
}

const changelog = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')
const entries = [...changelog.matchAll(/^##\s+(\d+\.\d+\.\d+)\s+—\s+(\d{4}-\d{2}-\d{2})\s*$/gmu)]
const index = entries.findIndex((entry) => entry[1] === version)
if (index === -1) fail(`в CHANGELOG.md нет записи для ${version}`)
if (index !== 0) fail(`запись ${version} должна быть верхней в CHANGELOG.md`)
if (entries.filter((entry) => entry[1] === version).length > 1) fail(`в CHANGELOG.md несколько записей ${version}`)
const start = entries[0].index + entries[0][0].length
const end = entries[1]?.index ?? changelog.length
const body = changelog.slice(start, end).trim()
if (body === '') fail(`запись ${version} пустая`)
const notes = `## ${version} — ${entries[0][2]}\n\n${body}`
const tag = `v${version}`

if (dryRun) {
  console.log(`[dry-run] ${notes}`)
  console.log(`[dry-run] GitHub Release ${tag}`)
  process.exit(0)
}

try {
  execFileSync('gh', ['auth', 'status'], { cwd: root, stdio: 'ignore' })
} catch {
  fail('нужен GitHub CLI (gh) с авторизацией: gh auth login')
}

const tests = readdirSync(path.join(root, 'test'))
  .filter((name) => name.endsWith('.test.mjs'))
  .map((name) => path.join('test', name))
execFileSync(process.execPath, ['--test', ...tests], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
})

const readmeFile = path.join(root, 'README.md')
const readme = readFileSync(readmeFile, 'utf8')
const bumped = readme.replace(
  /(https:\/\/img\.shields\.io\/badge\/(?:version|changelog)-)(\d+\.\d+\.\d+)(-)/gu,
  (_match, head, _old, tail) => `${head}${version}${tail}`,
)
if (bumped !== readme) {
  writeFileSync(readmeFile, bumped)
  execFileSync('git', ['add', 'README.md'], { cwd: root, stdio: 'inherit' })
  execFileSync('git', ['commit', '-m', `release: бейдж версии ${version}`], { cwd: root, stdio: 'inherit' })
}

const git = (gitArgs) => execFileSync('git', gitArgs, { cwd: root, stdio: 'inherit' })
const gh = (ghArgs, options = {}) => execFileSync('gh', ghArgs, { cwd: root, ...options })

git(['tag', '-a', '--cleanup=verbatim', '-m', notes, tag])
git(['push', 'origin', 'HEAD'])
git(['push', 'origin', tag])

try {
  gh(['release', 'create', tag, '--verify-tag', '--title', tag, '--notes-file', '-'], {
    input: notes,
    stdio: ['pipe', 'inherit', 'inherit'],
  })
} catch {
  fail(`тег ${tag} запушен, но GitHub Release не создан. Создайте его вручную: gh release create ${tag} --verify-tag --title ${tag} --notes-file -`)
}
console.log(`выпущено: ${tag} — тег и GitHub Release`)
