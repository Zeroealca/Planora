type CacheEntry<T> = {
  expiresAt: number
  value: T
}

const values = new Map<string, CacheEntry<unknown>>()
const pending = new Map<string, Promise<unknown>>()

/**
 * Keeps short-lived, user-scoped API results in memory. It is deliberately not
 * persisted: private Supabase data must not survive a logout or be used as an
 * offline source of truth.
 */
export function readThroughCache<T>(
  key: string,
  load: () => Promise<T>,
  options: { maxAgeMs: number; force?: boolean },
): Promise<T> {
  if (!options.force) {
    const cached = values.get(key)
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value as T)

    const inFlight = pending.get(key)
    if (inFlight) return inFlight as Promise<T>
  }

  const request = load().then((value) => {
    values.set(key, { value, expiresAt: Date.now() + options.maxAgeMs })
    return value
  })
  pending.set(key, request)
  return request.finally(() => pending.delete(key))
}

export function invalidateCachedData(key: string): void {
  values.delete(key)
}

export function clearCachedData(): void {
  values.clear()
  pending.clear()
}
