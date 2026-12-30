function textTool({ name, description, properties, required = [], execute }) {
  const parameters = {
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  }
  return {
    name,
    description,
    parameters,
    host: 'independent',
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value ?? '') }]
      },
    },
    async execute(args, exec) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('аргументы должны быть объектом')
      for (const key of required) if (args[key] === undefined) throw new Error(`не указан обязательный параметр ${key}`)
      const unknown = Object.keys(args).filter((key) => !(key in properties))
      if (unknown.length > 0) throw new Error(`неизвестные параметры: ${unknown.join(', ')}`)
      return await execute(args, exec)
    },
  }
}

const stringArray = { type: 'array', items: { type: 'string' } }

export const DPLAN_TOOL_NAMES = Object.freeze({
  roadmap: 'dplan_roadmap',
  plan: 'dplan_plan',
  start: 'dplan_start',
  auto: 'dplan_auto',
  consult: 'dplan_consult',
})

export function registerTools(ctx, service) {
  const disposers = []
  const register = (tool) => disposers.push(ctx.tools.register(tool))

  register(textTool({
    name: DPLAN_TOOL_NAMES.roadmap,
    description: 'Read-only статус плана dsh-dplan, рекомендация следующей фичи, отчёт или список планов.',
    properties: {
      action: { type: 'string', enum: ['status', 'next', 'report', 'plans'], description: 'Что показать.' },
      planId: { type: 'string', description: 'Необязательный ID/слаг плана; по умолчанию план текущей сессии.' },
    },
    required: ['action'],
    async execute(args, exec) {
      const agent = exec.agent
      const workspace = service.workspaceOf(agent)
      const sessionId = String(agent?.id ?? agent?.session?.id ?? '')
      if (args.action === 'plans') return await service.listPlansText(workspace, sessionId)
      const plan = args.planId
        ? await (await import('./roadmap.js')).loadPlan(workspace, args.planId, service.options())
        : await service.resolvePlanForSession(workspace, sessionId)
      if (!plan) return 'Сессия не привязана к плану; доступен только список планов.'
      if (args.action === 'status') return await service.statusText(workspace, plan.id, sessionId)
      if (args.action === 'report') return await service.reportText(workspace, plan.id)
      const info = await service.statusesDetailed(workspace, plan.id)
      const { recommendNext } = await import('./autopilot.js')
      const rec = recommendNext(info.plan, info.statuses)
      if (!rec.feature) return `Следующая фича не определена: ${rec.reason}.`
      return `Рекомендация: ${rec.kind === 'start' ? 'запустить' : 'продолжить'} ${rec.feature.id} — ${rec.feature.title} (${rec.reason}).`
    },
  }))

  register(textTool({
    name: DPLAN_TOOL_NAMES.plan,
    description: 'Чтение и изменение плана dsh-dplan. Изменения разрешены только активному редактору в /dplan-планировании. Мутации возвращают компактное подтверждение; полный план — action=get.',
    properties: {
      action: { type: 'string', enum: ['get', 'validate', 'set_meta', 'upsert_stage', 'upsert_feature', 'remove_feature', 'record_decision', 'set_open_questions', 'mark_clarified'] },
      id: { type: 'string' },
      featureId: { type: 'string' },
      title: { type: 'string' },
      slug: { type: 'string' },
      summary: { type: 'string' },
      size: { type: 'string', enum: ['auto', 'small', 'medium', 'large'], description: 'Бюджет объёма плана: small 2–4 фичи, medium 4–6, large без искусственного ограничения.' },
      description: { type: 'string' },
      stageId: { type: 'string' },
      purpose: { type: 'string' },
      scope: stringArray,
      outOfScope: stringArray,
      doneWhen: stringArray,
      dependencies: stringArray,
      order: { type: 'number' },
      text: { type: 'string', description: 'Текст зафиксированного продуктового решения.' },
      source: { type: 'string', enum: ['user', 'plan', 'project'] },
      evidence: { type: 'string', description: 'Основание решения, например ответ пользователя или пункт плана.' },
      featureIds: stringArray,
      openQuestions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            question: { type: 'string' },
            whyBlocking: { type: 'string' },
            blocking: { type: 'boolean' },
          },
          required: ['question'],
          additionalProperties: false,
        },
      },
    },
    required: ['action'],
    async execute(args, exec) {
      return await service.planTool(exec.agent, args)
    },
  }))

  register(textTool({
    name: DPLAN_TOOL_NAMES.start,
    description: 'Запустить новую явно указанную фичу плана в новой независимой сессии dspec. Уже связанная фича продолжается отдельной командой /dplan continue в новом чистом чате. Вызывать только по явной просьбе пользователя.',
    properties: {
      featureId: { type: 'string', description: 'ID фичи PPP-NNN-slug.' },
    },
    required: ['featureId'],
    async execute(args, exec) {
      const workspace = service.workspaceOf(exec.agent)
      const sessionId = String(exec.agent?.id ?? exec.agent?.session?.id ?? '')
      const plan = await service.resolvePlanForSession(workspace, sessionId)
      if (!plan) return 'Сессия не привязана к плану.'
      const result = await service.startFeature(workspace, plan.id, args.featureId)
      return result.text
    },
  }))

  register(textTool({
    name: DPLAN_TOOL_NAMES.auto,
    description: 'Управление авторежимом dsh-dplan: включить ожидание, очередь из N новых фич, до указанной фичи, только перечисленные фичи или выключить. Вызывать только по явной просьбе пользователя; имена и ID должны быть однозначны.',
    properties: {
      action: { type: 'string', enum: ['standby', 'count', 'until', 'only', 'manual'] },
      count: { type: 'integer' },
      featureId: { type: 'string' },
      featureIds: stringArray,
    },
    required: ['action'],
    async execute(args, exec) {
      const workspace = service.workspaceOf(exec.agent)
      const sessionId = String(exec.agent?.id ?? exec.agent?.session?.id ?? '')
      const plan = await service.resolvePlanForSession(workspace, sessionId)
      if (!plan) return 'Сессия не привязана к плану.'
      const request = args.action === 'count'
        ? { kind: 'count', count: args.count }
        : args.action === 'until'
          ? { kind: 'until', featureId: args.featureId }
          : args.action === 'only'
            ? { kind: 'only', featureIds: args.featureIds ?? [] }
            : { kind: args.action }
      const result = await service.auto(workspace, plan.id, sessionId, request)
      return result.text
    },
  }))

  register(textTool({
    name: DPLAN_TOOL_NAMES.consult,
    description: 'Запросить консультацию специалиста (аналитик, архитектор-ревьюер, продуктовый критик) без права записи. Если консультант недоступен, вернёт явный отказ.',
    properties: {
      role: { type: 'string' },
      question: { type: 'string' },
    },
    required: ['role', 'question'],
    async execute(args, exec) {
      return await service.consult(exec.agent, args.role, args.question)
    },
  }))

  return () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* ignore */ }
    }
  }
}
