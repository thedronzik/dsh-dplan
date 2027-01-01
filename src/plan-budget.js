const FEATURE_LIMITS = Object.freeze({
  small: 3,
  medium: 4,
  auto: 4,
  large: null,
})

export const PLAN_DONE_WHEN_MAX = 16
export const FEATURE_DONE_WHEN_MAX = 2
export const PLAN_REVISION_BUDGET = 6

export function planBudget(plan) {
  const declaredSize = plan?.size ?? 'auto'
  const effectiveSize = declaredSize === 'auto' ? 'medium' : declaredSize
  const hardDoneWhen = effectiveSize !== 'large'
  const limits = {
    maxFeatures: Object.hasOwn(FEATURE_LIMITS, effectiveSize) ? FEATURE_LIMITS[effectiveSize] : FEATURE_LIMITS.medium,
    maxDoneWhen: hardDoneWhen ? PLAN_DONE_WHEN_MAX : null,
    maxDoneWhenPerFeature: hardDoneWhen ? FEATURE_DONE_WHEN_MAX : null,
  }
  const features = Array.isArray(plan?.features) ? plan.features : []
  const byFeature = features.map((feature) => ({
    featureId: feature.id ?? '',
    doneWhen: Array.isArray(feature.doneWhen) ? feature.doneWhen.length : 0,
  }))
  const doneWhen = byFeature.reduce((sum, item) => sum + item.doneWhen, 0)
  const issues = []
  if (limits.maxFeatures !== null && features.length > limits.maxFeatures) {
    issues.push({
      code: 'plan-budget-size',
      message: `объём плана (${features.length} фич) превышает бюджет ${declaredSize} (${limits.maxFeatures}); объедините фичи или явно выберите large`,
    })
  }
  if (hardDoneWhen) {
    for (const item of byFeature) {
      if (item.doneWhen > FEATURE_DONE_WHEN_MAX) {
        issues.push({
          code: 'plan-budget-donewhen-feature',
          featureId: item.featureId,
          message: `фича ${item.featureId} содержит ${item.doneWhen} doneWhen (бюджет ${FEATURE_DONE_WHEN_MAX}); оставьте 1–2 пользовательских результата, детали передайте в scope и dspec`,
        })
      }
    }
    if (doneWhen > PLAN_DONE_WHEN_MAX) {
      issues.push({
        code: 'plan-budget-donewhen',
        message: `план содержит ${doneWhen} doneWhen (бюджет ${PLAN_DONE_WHEN_MAX}); сократите верхнеуровневые результаты без потери scope/outOfScope`,
      })
    }
  }
  return {
    declaredSize,
    effectiveSize,
    limits,
    counts: { features: features.length, doneWhen, byFeature },
    ok: issues.length === 0,
    issues,
  }
}
