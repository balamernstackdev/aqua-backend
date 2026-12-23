interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const cacheStore = new Map<string, CacheEntry<unknown>>();
const inFlightLoads = new Map<string, Promise<unknown>>();
let cacheGeneration = 0;

/**
 * Reads a cached value, deduplicates concurrent cold loads, and stores the result
 * for `ttlMs` milliseconds. Skips storing stale results if `invalidateCatalogueCache()`
 * ran while the loader was in flight.
 */
export async function getOrLoadCatalogueCache<T>(
  key: string,
  loader: () => Promise<T>,
  ttlMs = DEFAULT_TTL_MS
): Promise<T> {
  const now = Date.now();
  const existing = cacheStore.get(key);
  if (existing && existing.expiresAt > now) {
    return existing.value as T;
  }

  const inFlight = inFlightLoads.get(key);
  if (inFlight) {
    return inFlight as Promise<T>;
  }

  const startGeneration = cacheGeneration;
  const promise = loader()
    .then((result) => {
      if (cacheGeneration === startGeneration) {
        cacheStore.set(key, { value: result, expiresAt: Date.now() + ttlMs });
      }
      return result;
    })
    .finally(() => {
      inFlightLoads.delete(key);
    });

  inFlightLoads.set(key, promise);
  return promise;
}

/**
 * Clears all cached catalogue responses (called after admin catalogue mutations).
 */
export function invalidateCatalogueCache(): void {
  cacheGeneration += 1;
  cacheStore.clear();
}
