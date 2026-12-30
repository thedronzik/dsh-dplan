import { DplanService, workspaceDirectory } from './src/service.js'
import { registerCommands } from './src/commands.js'
import { registerTools } from './src/tools.js'
import { listPlans, readAutoState } from './src/roadmap.js'

export const name = 'dsh-dplan'
export const inject = ['commands', 'tools', 'systemPrompt', 'sessionController', 'agents']

export function apply(ctx, config = {}) {
  const service = new DplanService(ctx, config)
  service.promptHints = new Map()

  ctx.effect(() => () => service.dispose(), 'dsh-dplan: timers')

  ctx.systemPrompt.section({
    name: 'dsh-dplan:planning',
    order: 640,
    text: (context) => service.planningPrompt(context?.agent),
  })
  ctx.systemPrompt.section({
    name: 'dsh-dplan:orchestration',
    order: 641,
    text: (context) => service.orchestrationPrompt(context?.agent),
  })

  registerCommands(ctx, service)
  const disposeTools = registerTools(ctx, service)
  ctx.effect(() => () => disposeTools(), 'dsh-dplan: tools')
  ctx.effect(() => ctx.tools.guard((exec) => service.guardTool(exec)), 'dsh-dplan: planning guard')

  ctx.on('session/event', (session, event) => {
    service.onSessionEvent(session, event).catch((error) => {
      ctx.logger?.warn?.('dsh-dplan session event: %s', error?.message ?? String(error))
    })
  })
  ctx.on('tools/result', (exec, result) => {
    service.onToolResult(exec, result).catch((error) => {
      ctx.logger?.warn?.('dsh-dplan tool result: %s', error?.message ?? String(error))
    })
  })
  ctx.on('user-questions/request', (request, next) => service.handleUserQuestion(request, next))

  ctx.inject(['webServer'], (scope) => {
    const route = {
      kind: 'exact',
      path: '/dplan/api',
      handler: async (req, res) => {
        if ((req.method ?? 'GET') !== 'GET') {
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'method-not-allowed' }))
          return
        }
        try {
          const url = new URL(req.url ?? '/dplan/api', 'http://localhost')
          const sessionId = url.searchParams.get('sessionId') ?? ''
          const payload = await service.panelSnapshot(sessionId)
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify({ ok: true, payload }))
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'snapshot-failed', message: error?.message ?? String(error) }))
        }
      },
    }
    scope.effect(() => scope.webServer.register(route), 'dsh-dplan: panel snapshot route')
  })

  const discoverAuto = async () => {
    try {
      const registry = ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry
      await discoverAutoTargets(registry, service)
    } catch {
      // auto discovery is best effort; commands kick it again
    }
  }
  setTimeout(() => { discoverAuto().catch(() => {}) }, 1000).unref?.()
  service.startAutoLoop()
}

export async function discoverAutoTargets(registry, service) {
  if (typeof registry?.list !== 'function') return []
  const kicked = []
  for (const workspace of registry.list()) {
    const directory = workspaceDirectory(registry, workspace)
    if (directory === '') continue
    let plans
    try {
      plans = await listPlans(directory, { planDir: service.config.planDir })
    } catch {
      continue
    }
    for (const entry of plans) {
      if (entry.error) continue
      const auto = await readAutoState(directory, service.config.planDir, entry.plan)
      if (auto.mode === 'auto') {
        service.kickAuto(directory, entry.id)
        kicked.push({ workspace: directory, planId: entry.id })
      }
    }
  }
  return kicked
}
