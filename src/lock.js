const tails = new Map()

/** Serialize async work per key inside this Host process. */
export function withLock(key, fn) {
  const previous = tails.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const tail = run.then(() => {}, () => {})
  tails.set(key, tail)
  tail.finally(() => {
    if (tails.get(key) === tail) tails.delete(key)
  })
  return run
}
