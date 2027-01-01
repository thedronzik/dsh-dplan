function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

export const DPLAN_SUBCOMMANDS = Object.freeze([
  'new', 'list', 'switch', 'detach', 'off', 'status', 'report',
  'next', 'start', 'continue', 'link', 'sync', 'auto', 'manual',
])

function splitHead(text) {
  const trimmed = text.trim()
  if (trimmed === '') return { head: '', rest: '' }
  const match = /\s/u.exec(trimmed)
  if (!match) return { head: trimmed, rest: '' }
  return { head: trimmed.slice(0, match.index), rest: trimmed.slice(match.index + 1).trim() }
}

function parseAutoRequest(rest) {
  const text = rest.trim()
  if (text === '') return { kind: 'standby' }
  if (/^\d+$/u.test(text)) return { kind: 'count', count: Number(text) }
  if (/^until\s+/iu.test(text)) return { kind: 'until', featureId: text.replace(/^until\s+/iu, '').trim() }
  if (/^only\s+/iu.test(text)) {
    const tail = text.replace(/^only\s+/iu, '').trim()
    const ids = (tail.includes(',') ? tail.split(',') : tail.split(/\s+/u)).map((value) => value.trim()).filter(Boolean)
    return { kind: 'only', featureIds: ids }
  }
  throw new Error('формат: /dplan auto [N | until <id> | only <id,…>]')
}

export function registerCommands(ctx, service) {
  return ctx.commands.register({
    name: 'dplan',
    description: 'Функциональный план, статусы и автономный запуск фич через dspec',
    input: { hint: '[тема] | new [тема] | list | switch <PPP|slug> | detach | off | status | report | next | start <id> | continue <id> | link <id> <dir> | sync [force] | auto [N|until <id>|only <id,…>] | manual' },
    async handler(invocation) {
      const agent = invocation.agent
      const workspace = service.workspaceOf(agent)
      const sessionId = String(agent?.id ?? agent?.session?.id ?? agent?.session?.header?.id ?? '')
      const raw = String(invocation.rawInput ?? '').trim()
      const { head, rest } = splitHead(raw)
      const known = new Set(DPLAN_SUBCOMMANDS)
      try {
        if (!known.has(head.toLowerCase())) {
          const result = await service.entryForSession(agent, workspace, raw)
          return { kind: result.ok ? 'success' : 'error', text: result.text }
        }
        const command = head.toLowerCase()
        if (command === 'new') {
          if (service.isManagedPlanning(agent)) {
            const current = await service.readBoundPlan(workspace, sessionId)
            if (current) await service.leavePlanning(agent, workspace, current.id)
          }
          const title = rest || 'Новый план'
          const plan = await service.createPlanForSession(agent, workspace, title)
          const started = await service.startPlanning(agent, workspace, plan, '', {})
          return { kind: 'success', text: started.text }
        }
        if (command === 'list') {
          return { kind: 'success', text: await service.listPlansText(workspace, sessionId) }
        }
        if (command === 'switch') {
          if (!rest) return { kind: 'error', text: 'Укажите план: /dplan switch <PPP|slug>' }
          const result = await service.switchPlan(agent, workspace, rest)
          return { kind: result.ok ? 'success' : 'error', text: result.text }
        }
        if (command === 'detach') {
          const result = await service.detachPlan(agent, workspace)
          return { kind: result.ok ? 'success' : 'error', text: result.text }
        }
        if (command === 'off') {
          const bound = await service.readBoundPlan(workspace, sessionId)
          const result = await service.leavePlanning(agent, workspace, bound?.id)
          return { kind: 'success', text: result.text }
        }
        if (command === 'manual') {
          const plan = await service.resolvePlanForSession(workspace, sessionId)
          if (!plan) return { kind: 'error', text: 'Сессия не привязана к плану.' }
          const result = await service.auto(workspace, plan.id, sessionId, { kind: 'manual' })
          return { kind: 'success', text: result.text }
        }
        if (command === 'auto') {
          const plan = await service.resolvePlanForSession(workspace, sessionId)
          if (!plan) return { kind: 'error', text: 'Сессия не привязана к плану.' }
          const request = parseAutoRequest(rest)
          const result = await service.auto(workspace, plan.id, sessionId, request)
          return { kind: 'success', text: result.text }
        }
        if (command === 'status' || command === 'report') {
          const plan = await service.resolvePlanForSession(workspace, sessionId)
          if (!plan) return { kind: 'error', text: 'Сессия не привязана к плану. Войдите через /dplan.' }
          const text = command === 'status'
            ? await service.statusText(workspace, plan.id, sessionId)
            : await service.reportText(workspace, plan.id)
          return { kind: 'success', text }
        }
        if (command === 'sync') {
          const plan = await service.resolvePlanForSession(workspace, sessionId)
          if (!plan) return { kind: 'error', text: 'Сессия не привязана к плану.' }
          const force = rest.trim() === 'force'
          const result = await service.syncForSession(workspace, plan.id, { force })
          return { kind: result.ok ? 'success' : 'error', text: result.text }
        }
        if (command === 'next' || command === 'start') {
          const plan = await service.resolvePlanForSession(workspace, sessionId)
          if (!plan) return { kind: 'error', text: 'Сессия не привязана к плану.' }
          const result = command === 'next'
            ? await service.startNext(workspace, plan.id)
            : (rest ? await service.startFeature(workspace, plan.id, rest) : { ok: false, text: 'Укажите ID фичи: /dplan start <PPP-NNN-slug>' })
          return { kind: result.ok ? 'success' : 'error', text: result.text }
        }
        if (command === 'continue') {
          if (!rest) return { kind: 'error', text: 'Укажите ID фичи: /dplan continue <PPP-NNN-slug>' }
          let plan = await service.resolvePlanForSession(workspace, sessionId)
          if (!plan) {
            const located = await service.resolvePlanForContinue(workspace, rest)
            if (!located.ok) return { kind: 'error', text: located.text }
            plan = located.plan
            await service.bindPlan(workspace, plan.id, sessionId)
          }
          const result = await service.continueFeature(workspace, plan.id, rest)
          return { kind: result.ok ? 'success' : 'error', text: result.text }
        }
        if (command === 'link') {
          const plan = await service.resolvePlanForSession(workspace, sessionId)
          if (!plan) return { kind: 'error', text: 'Сессия не привязана к плану.' }
          const { head: featureRef, rest: specDirRaw } = splitHead(rest)
          if (!featureRef || !specDirRaw) return { kind: 'error', text: 'Формат: /dplan link <featureId> <specDir>' }
          const specDir = specDirRaw.replace(/^["']|["']$/gu, '')
          const result = await service.linkExisting(workspace, plan.id, featureRef, specDir)
          return { kind: 'success', text: result.text }
        }
        if (command === 'next') return { kind: 'error', text: 'Неизвестная команда.' }
        return { kind: 'error', text: 'Неизвестная команда.' }
      } catch (error) {
        return { kind: 'error', text: `dplan: ${errorText(error)}` }
      }
    },
  })
}
