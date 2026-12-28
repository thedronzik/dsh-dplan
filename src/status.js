export const STATUS_LABELS = {
  new: 'новая',
  planned: 'запланирована',
  in_progress: 'в работе',
  done: 'завершена',
  unknown: 'неизвестно',
}

export const STATUS_ORDER = ['new', 'planned', 'in_progress', 'done', 'unknown']

export function statusLabel(key) {
  return STATUS_LABELS[key] ?? STATUS_LABELS.unknown
}

export function countStatuses(plan, statuses = {}) {
  const counts = Object.fromEntries(STATUS_ORDER.map((key) => [key, 0]))
  for (const feature of plan.features) {
    const key = statuses[feature.id]?.key ?? (feature.spec ? 'unknown' : 'new')
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

export function progressOf(plan, statuses = {}) {
  const total = plan.features.length
  const counts = countStatuses(plan, statuses)
  const done = counts.done
  return {
    total,
    done,
    percent: total === 0 ? null : Math.round((done / total) * 100),
    counts,
  }
}
