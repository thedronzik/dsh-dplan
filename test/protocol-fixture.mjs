const CAPABILITIES = [
  'command-transitions',
  'stage-write-boundaries',
  'opaque-request-preservation',
  'continue-in-clean-chat',
]

const RULES = [
  'commands-only-for-state-changes',
  'raw-text-grants-no-write',
  'explicit-id-for-continue',
  'no-switch-in-integration',
  'do-not-replace-stage-prompts',
  'clean-chat-for-new-work',
  'preserve-request-md',
]

export function protocolManifest(overrides = {}) {
  return {
    protocolVersion: '1.1',
    capabilities: [...CAPABILITIES],
    rules: [...RULES],
    commands: {
      new: { purpose: 'start-work', changesState: true, startsModelTurn: true },
      continue: { purpose: 'attach-existing-spec', changesState: true, startsModelTurn: false },
      plan: { purpose: 'continue-planning', changesState: false, startsModelTurn: true },
      build: { purpose: 'approve-scope-and-implement', changesState: true, startsModelTurn: true },
      accept: { purpose: 'accept-result', changesState: true, startsModelTurn: false },
    },
    writePolicy: {
      planningStages: ['draft', 'ready'],
      readOnlyStages: ['review', 'done'],
      writeStages: ['working'],
      projectDocumentsRequireBuild: true,
    },
    ...overrides,
  }
}

export function compatibleProtocolService(options = {}) {
  const manifest = protocolManifest(options.manifest)
  const service = {
    protocolVersion: options.protocolVersion ?? manifest.protocolVersion,
    capabilities: [...(options.capabilities ?? manifest.capabilities)],
    describe: options.describe ?? (() => JSON.parse(JSON.stringify(manifest))),
    checkCompatibility: options.checkCompatibility ?? ((request = {}) => {
      const major = Number.parseInt(String(service.protocolVersion).split('.')[0], 10)
      const reasons = []
      if (Number(request.major) !== major) reasons.push('major')
      for (const capability of request.capabilities ?? []) {
        if (!service.capabilities.includes(capability)) reasons.push(`capability:${capability}`)
      }
      return { ok: reasons.length === 0, manual: reasons.length > 0, reasons }
    }),
  }
  return service
}

export function withProtocol(ctx, service = compatibleProtocolService()) {
  const previous = ctx.get
  ctx.get = (name) => {
    if (name === 'dspecProtocol') return service
    return previous.call(ctx, name)
  }
  return service
}
