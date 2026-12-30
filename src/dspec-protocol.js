export const SUPPORTED_DSPEC_PROTOCOL_MAJOR = 1

// Consumer requirements only. The installed dspec package remains the source
// of truth for its manifest and is queried at runtime.
export const REQUIRED_DSPEC_CAPABILITIES = Object.freeze([
  'command-transitions',
  'stage-write-boundaries',
  'opaque-request-preservation',
  'continue-in-clean-chat',
])

export const REQUIRED_DSPEC_RULES = Object.freeze([
  'commands-only-for-state-changes',
  'raw-text-grants-no-write',
  'explicit-id-for-continue',
  'no-switch-in-integration',
  'do-not-replace-stage-prompts',
  'clean-chat-for-new-work',
  'preserve-request-md',
])

export const REQUIRED_DSPEC_COMMANDS = Object.freeze({
  new: Object.freeze({ changesState: true, startsModelTurn: true }),
  continue: Object.freeze({ changesState: true, startsModelTurn: false }),
  build: Object.freeze({ changesState: true, startsModelTurn: true }),
  accept: Object.freeze({ changesState: true, startsModelTurn: false }),
})

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function sameStrings(left, right) {
  const a = new Set(left)
  const b = new Set(right)
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

function versionOf(value) {
  if (typeof value !== 'string') return null
  const match = /^(\d+)\.(\d+)$/u.exec(value)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return null
  return { major, minor }
}

function fail(reason) {
  return { ok: false, manual: true, reason }
}

function validateManifest(manifest, service) {
  if (!isObject(manifest)) return 'dspecProtocol.describe() не вернул объект'
  const version = versionOf(manifest.protocolVersion)
  if (!version) return 'dspecProtocol.describe() не сообщил protocolVersion вида major.minor'
  if (version.major !== SUPPORTED_DSPEC_PROTOCOL_MAJOR) {
    return `dspecProtocol несовместим: поддерживается major ${SUPPORTED_DSPEC_PROTOCOL_MAJOR}, установлен major ${version.major}`
  }
  if (manifest.protocolVersion !== service.protocolVersion) {
    return 'dspecProtocol.describe() противоречит полю protocolVersion'
  }
  if (!stringList(manifest.capabilities) || !stringList(service.capabilities)) {
    return 'dspecProtocol не сообщил список capabilities'
  }
  if (!sameStrings(manifest.capabilities, service.capabilities)) {
    return 'dspecProtocol.describe() противоречит полю capabilities'
  }
  const missingCapabilities = REQUIRED_DSPEC_CAPABILITIES.filter((item) => !manifest.capabilities.includes(item))
  if (missingCapabilities.length > 0) {
    return `dspecProtocol не поддерживает возможности: ${missingCapabilities.join(', ')}`
  }
  if (!Array.isArray(manifest.rules) || !manifest.rules.every((item) => typeof item === 'string')) {
    return 'dspecProtocol.describe() не сообщил правила взаимодействия'
  }
  const missingRules = REQUIRED_DSPEC_RULES.filter((item) => !manifest.rules.includes(item))
  if (missingRules.length > 0) {
    return `dspecProtocol не подтверждает правила: ${missingRules.join(', ')}`
  }
  if (!isObject(manifest.commands)) return 'dspecProtocol.describe() не сообщил команды'
  for (const [name, expected] of Object.entries(REQUIRED_DSPEC_COMMANDS)) {
    const command = manifest.commands[name]
    if (!isObject(command)) return `dspecProtocol не подтверждает команду ${name}`
    if (command.changesState !== expected.changesState || command.startsModelTurn !== expected.startsModelTurn) {
      return `dspecProtocol описывает команду ${name} несовместимым образом`
    }
  }
  const policy = manifest.writePolicy
  if (!isObject(policy)
    || !stringList(policy.planningStages)
    || !stringList(policy.readOnlyStages)
    || !stringList(policy.writeStages)
    || policy.projectDocumentsRequireBuild !== true) {
    return 'dspecProtocol.describe() не сообщил ограничения записи'
  }
  if (!['draft', 'ready'].every((item) => policy.planningStages.includes(item))
    || !['review', 'done'].every((item) => policy.readOnlyStages.includes(item))
    || !policy.writeStages.includes('working')
    || ['draft', 'ready', 'review', 'done'].some((item) => policy.writeStages.includes(item))) {
    return 'dspecProtocol описывает несовместимые права стадий'
  }
  return ''
}

/**
 * Inspect the live dspec protocol service. No manifest is cached or copied:
 * every action asks the installed service and its describe() again.
 */
export function inspectDspecProtocol(ctx) {
  let service
  try {
    if (typeof ctx?.get !== 'function') return fail('runtime-сервис dspecProtocol недоступен')
    service = ctx.get('dspecProtocol')
  } catch {
    return fail('runtime-сервис dspecProtocol недоступен')
  }
  if (!service || typeof service !== 'object') return fail('runtime-сервис dspecProtocol недоступен')
  const version = versionOf(service.protocolVersion)
  if (!version) return fail('dspecProtocol не сообщил protocolVersion вида major.minor')
  if (version.major !== SUPPORTED_DSPEC_PROTOCOL_MAJOR) {
    return fail(`dspecProtocol несовместим: поддерживается major ${SUPPORTED_DSPEC_PROTOCOL_MAJOR}, установлен major ${version.major}`)
  }
  if (!stringList(service.capabilities)) return fail('dspecProtocol не сообщил список capabilities')
  if (typeof service.describe !== 'function') return fail('dspecProtocol не предоставляет describe()')
  let manifest
  try {
    manifest = service.describe()
  } catch (error) {
    return fail(`dspecProtocol.describe() завершился ошибкой: ${error?.message ?? String(error)}`)
  }
  const problem = validateManifest(manifest, service)
  if (problem) return fail(problem)
  if (service.checkCompatibility !== undefined) {
    if (typeof service.checkCompatibility !== 'function') {
      return fail('dspecProtocol.checkCompatibility имеет неверный тип')
    }
    let verdict
    try {
      verdict = service.checkCompatibility({
        major: SUPPORTED_DSPEC_PROTOCOL_MAJOR,
        capabilities: [...REQUIRED_DSPEC_CAPABILITIES],
      })
    } catch (error) {
      return fail(`dspecProtocol.checkCompatibility завершился ошибкой: ${error?.message ?? String(error)}`)
    }
    if (!isObject(verdict) || verdict.ok !== true || verdict.manual === true) {
      const reasons = Array.isArray(verdict?.reasons) ? verdict.reasons.join('; ') : ''
      return fail(`dspecProtocol.checkCompatibility отклонил потребителя${reasons ? `: ${reasons}` : ''}`)
    }
  }
  return { ok: true, manual: false, reason: '', protocolVersion: manifest.protocolVersion }
}
