const REQUIRED_CAPABILITIES = ['structured-blockers', 'structured-questions', 'report-freshness']
const STRUCTURED_GATES_CAPABILITY = 'structured-gates'

const KIND_PRIORITY = [
  'question',
  'not-tested',
  'failure',
  'stale',
  'warning',
  'blocker',
  'capability',
  'protocol',
  'session',
  'stage',
  'error',
]

export function itemText(item) {
  return item?.message ?? item?.code ?? item?.text ?? item?.question ?? String(item)
}

function itemKey(item) {
  if (item && typeof item === 'object') {
    const id = item.id ?? item.questionId ?? item.code
    if (typeof id === 'string' && id.trim() !== '') return id.trim()
  }
  return itemText(item).trim().toLowerCase().replace(/\s+/gu, ' ')
}

function resolvedQuestion(question) {
  return question?.resolved === true || question?.state === 'resolved'
}

function resolvedWarning(item) {
  return !item || item.resolved === true
}

function blockingWarning(item) {
  return !resolvedWarning(item) && item.blocking !== false
}

function advisoryWarning(item) {
  return !resolvedWarning(item) && item.blocking === false
}

export function safeAutoAction(item) {
  const action = item?.autoAction
  if (!action || typeof action !== 'object') return null
  if (action.id !== 'project-refresh' || action.safe !== true || action.command !== '/dspec project refresh') return null
  return { id: action.id, command: action.command, safe: true }
}

function primaryKind(kinds) {
  for (const kind of KIND_PRIORITY) if (kinds.includes(kind)) return kind
  return 'gate'
}

export function blockerKinds(blockers) {
  const kinds = []
  for (const item of blockers) {
    const code = typeof item === 'object' ? String(item.code ?? '') : ''
    if (code === 'report-not-tested') kinds.push('not-tested')
    else if (code === 'report-fail') kinds.push('failure')
    else if (['report-stale', 'report-missing', 'report-unreadable'].includes(code)) kinds.push('stale')
    else kinds.push('blocker')
  }
  return [...new Set(kinds)]
}

export function evaluateGate(exact, stage) {
  const fail = (code, reason, kind = 'gate', causeKey = '') => ({
    ok: false, code, reason, kind, kinds: kind ? [kind] : [], causeKey, advisories: [],
  })
  if (!exact || typeof exact !== 'object') return fail('no-exact-status', 'точная стадия dspec недоступна; без неё авторешение небезопасно', 'protocol')
  if (!Number.isInteger(exact.contractVersion) || exact.contractVersion < 1) {
    return fail('gate-protocol', 'сервис статуса dspec не сообщил версию контракта', 'protocol')
  }
  const capabilities = Array.isArray(exact.capabilities) ? exact.capabilities : []
  const missingCapabilities = REQUIRED_CAPABILITIES.filter((item) => !capabilities.includes(item))
  if (missingCapabilities.length > 0) {
    return fail('gate-protocol', `сервис статуса dspec не поддерживает: ${missingCapabilities.join(', ')}`, 'protocol')
  }
  if (!Array.isArray(exact.blockers) || !Array.isArray(exact.warnings) || !Array.isArray(exact.openQuestions)) {
    return fail('gate-protocol', 'статус dspec не содержит структурированных blockers, warnings и openQuestions', 'protocol')
  }
  if (!capabilities.includes(STRUCTURED_GATES_CAPABILITY) || !exact.gates || typeof exact.gates !== 'object') {
    return fail('gate-capability', 'сервис статуса dspec не публикует structured-gates; штатный гейт недоступен, нужен человек', 'capability')
  }
  const code = stage === 'review' ? 'gate-g2' : 'gate-g1'
  const warnings = exact.warnings.filter((item) => item !== null && item !== undefined && item !== '')
  const blockingWarnings = warnings.filter(blockingWarning)
  const advisories = warnings.filter(advisoryWarning).map((item) => ({
    code: typeof item === 'object' ? String(item.code ?? '') : '',
    message: itemText(item),
    action: typeof item === 'object' && typeof item.action === 'string'
      ? item.action
      : (safeAutoAction(item)?.command ?? ''),
    autoAction: safeAutoAction(item),
  }))
  const open = exact.openQuestions.filter((question) => question && question.blocking !== false && !resolvedQuestion(question))
  if (open.length > 0) {
    return {
      ok: false, code, kind: 'question', kinds: ['question'], advisories,
      reason: `открытые вопросы dspec: ${open.slice(0, 2).map(itemText).join('; ')}`,
      causeKey: `${code}:question:${open.map(itemKey).sort().join('|')}`,
    }
  }
  if (exact.blockers.length > 0) {
    const kinds = blockerKinds(exact.blockers)
    return {
      ok: false, code, kind: primaryKind(kinds), kinds, advisories,
      reason: `блокеры dspec: ${exact.blockers.slice(0, 2).map(itemText).join('; ')}`,
      causeKey: `${code}:${primaryKind(kinds)}:${exact.blockers.map(itemKey).sort().join('|')}`,
    }
  }
  if (blockingWarnings.length > 0) {
    return {
      ok: false, code, kind: 'warning', kinds: ['warning'], advisories,
      reason: `блокирующие предупреждения dspec: ${blockingWarnings.slice(0, 2).map(itemText).join('; ')}`,
      causeKey: `${code}:warning:${blockingWarnings.map(itemKey).sort().join('|')}`,
    }
  }
  if (stage === 'ready') {
    const g1 = exact.gates.g1
    const g1Blockers = Array.isArray(g1?.blockers) ? g1.blockers.filter((item) => item !== null && item !== undefined && item !== '') : []
    if (g1Blockers.length > 0) {
      const kinds = blockerKinds(g1Blockers)
      return {
        ok: false, code: 'gate-g1', kind: primaryKind(kinds), kinds, advisories,
        reason: `штатный гейт Γ1 не готов: ${g1Blockers.slice(0, 2).map(itemText).join('; ')}`,
        causeKey: `gate-g1:gate-blocker:${g1Blockers.map(itemKey).sort().join('|')}`,
      }
    }
    if (!g1 || typeof g1 !== 'object' || g1.ready !== true) {
      return {
        ok: false, code: 'gate-g1', kind: 'gate', kinds: ['gate'], advisories,
        reason: 'штатный гейт Γ1 не подтвердил готовность к /dspec build',
        causeKey: 'gate-g1:not-ready',
      }
    }
    return { ok: true, code: '', reason: '', kind: '', kinds: [], causeKey: '', advisories }
  }
  if (stage === 'review') {
    const g2 = exact.gates.g2
    const g2Blockers = Array.isArray(g2?.blockers) ? g2.blockers.filter((item) => item !== null && item !== undefined && item !== '') : []
    if (g2Blockers.length > 0) {
      const kinds = blockerKinds(g2Blockers)
      return {
        ok: false, code: 'gate-g2', kind: primaryKind(kinds), kinds, advisories,
        reason: `штатный гейт Γ2 не готов: ${g2Blockers.slice(0, 2).map(itemText).join('; ')}`,
        causeKey: `gate-g2:gate-blocker:${g2Blockers.map(itemKey).sort().join('|')}`,
      }
    }
    if (!g2 || typeof g2 !== 'object' || g2.ready !== true) {
      return {
        ok: false, code: 'gate-g2', kind: 'gate', kinds: ['gate'], advisories,
        reason: 'штатный гейт Γ2 не подтвердил готовность к /dspec accept',
        causeKey: 'gate-g2:not-ready',
      }
    }
    if (g2.reportFresh !== true) {
      return {
        ok: false, code: 'gate-g2', kind: 'stale', kinds: ['stale'],
        reason: 'отчёт проверки отсутствует или устарел', causeKey: 'gate-g2:stale', advisories,
      }
    }
    if (g2.allPass !== true) {
      return {
        ok: false, code: 'gate-g2', kind: 'failure', kinds: ['failure'],
        reason: 'не все критерии приёмки имеют статус PASS (есть FAIL или NOT TESTED)',
        causeKey: 'gate-g2:not-pass', advisories,
      }
    }
    return { ok: true, code: '', reason: '', kind: '', kinds: [], causeKey: '', advisories }
  }
  return { ok: true, code: '', reason: '', kind: '', kinds: [], causeKey: '', advisories }
}

export function parkKindOf(run) {
  if (run?.parkKind) return run.parkKind
  const code = run?.parkCode ?? ''
  if (code === 'pending-input' || code === 'question') return 'question'
  if (code === 'session-unreadable' || code === 'no-session') return 'session'
  if (code === 'gate-capability') return 'capability'
  if (code === 'gate-protocol' || code === 'no-exact-status' || code === 'protocol-manual') return 'protocol'
  if (code === 'gate-g1' || code === 'gate-g2') return 'gate'
  if (code.startsWith('stage-')) return 'stage'
  if (code === '') return ''
  return 'error'
}

export function operatorActionFor(run, featureId = '') {
  const id = featureId || '???'
  const kind = parkKindOf(run)
  const gate = run?.parkCode === 'gate-g2' ? 'accept' : 'build'
  switch (run?.parkCode) {
    case 'pending-input':
      return `ответьте на вопрос в сессии фичи ${id} или продолжите: /dplan continue ${id}`
    case 'no-session':
    case 'session-unreadable':
      return `В новом чате: /dplan, затем /dplan continue ${id}`
    case 'gate-g1':
    case 'gate-g2':
      if (kind === 'question') return `ответьте на открытый вопрос и повторите /dspec ${gate} в сессии фичи ${id}`
      if (kind === 'failure' || kind === 'not-tested') return `исправьте FAIL/NOT TESTED и повторите /dspec ${gate} в сессии фичи ${id}`
      if (kind === 'stale') return `обновите отчёт проверки и повторите /dspec ${gate} в сессии фичи ${id}`
      if (kind === 'warning') return `устраните блокирующее предупреждение и повторите /dspec ${gate} в сессии фичи ${id}`
      return `устраните замечания dspec и выполните /dspec ${gate} в сессии фичи ${id}`
    case 'gate-capability':
      return 'обновите dspec с поддержкой structured-gates или пройдите гейт вручную'
    case 'gate-protocol':
    case 'no-exact-status':
      return 'проверьте совместимость dspec и повторите /dplan auto'
    case 'protocol-manual':
      return 'проверьте совместимость dspecProtocol; автоостановленные действия выполните вручную'
    case 'approval-changed':
    case 'mode-changed':
      return 'проверьте одобрение плана и повторите /dplan auto'
    case 'start-failed':
    case 'command-failed':
    case 'continue-failed':
    case 'refresh-failed':
    case 'action-limit':
    case 'stalled-build':
    case 'stalled-accept':
    case 'pending-unknown':
      return 'проверьте спеку и повторите /dplan auto'
    default:
      if (kind === 'stage') return `продолжите работу со спекой в сессии фичи ${id} или выполните /dplan continue ${id}`
      return run?.parkedReason || 'нужно решение человека'
  }
}

export function operatorActionForStop(stopReason) {
  switch (stopReason) {
    case 'transport-unstable':
      return 'проверьте сеть/провайдера, затем выполните /dplan auto; окно TRANSPORT будет очищено'
    case 'refresh-failed':
    case 'refresh-unknown':
      return 'проверьте PROJECT.md и refresh в dspec, затем выполните /dplan auto'
    case 'protocol-incompatible':
      return 'обновите dspec до совместимой версии и выполните /dplan auto'
    case 'approval-stale':
      return 'одобрьте актуальную ревизию плана и выполните /dplan auto'
    case 'all-dspec-features-done':
      return 'работа завершена; новых действий не требуется'
    case 'operator-manual':
      return 'авторежим выключен оператором; для продолжения /dplan auto'
    default:
      return ''
  }
}
