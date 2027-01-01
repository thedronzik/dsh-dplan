export function parseDspecGateCommand(name, args) {
  if (String(name ?? '').replace(/^\//u, '') !== 'dspec') return ''
  const value = String(args ?? '').trim()
  if (value === 'build') return 'g1'
  if (value === 'accept') return 'g2'
  return ''
}

export function isTransportRetry(event) {
  return event?.type === 'llm/retry' && event?.data?.failure?.code === 'TRANSPORT'
}

export function recordTransportRetry(transport, { featureId = '', sessionId = '', at = Date.now() } = {}) {
  const next = {
    total: Number(transport?.total) || 0,
    byFeature: { ...(transport?.byFeature ?? {}) },
    bySession: { ...(transport?.bySession ?? {}) },
    recent: Array.isArray(transport?.recent) ? [...transport.recent] : [],
  }
  next.total += 1
  if (featureId) next.byFeature[featureId] = (Number(next.byFeature[featureId]) || 0) + 1
  if (sessionId) next.bySession[sessionId] = (Number(next.bySession[sessionId]) || 0) + 1
  next.recent.push(Number(at))
  return { transport: next, count: next.total, recentCount: next.recent.length }
}

export function recentTransportCount(transport, { now = Date.now(), windowMs = 120000 } = {}) {
  const cutoff = now - windowMs
  return (transport?.recent ?? []).filter((stamp) => Number(stamp) >= cutoff).length
}
