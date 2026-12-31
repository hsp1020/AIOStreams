import { z } from 'zod';
import { Cache, appConfig, createLogger, makeRequest } from '../utils/index.js';
import { communityUrl } from '../community/client.js';
import type { StoredFile } from '../db/repositories/media-info.js';
import { isValidReleaseKey } from '../release-blocklist/keys.js';
import { mayHold } from './filter.js';
import { withinBudget } from './lookup-budget.js';
import { checkPack, readPack } from './pack.js';

const logger = createLogger('media-info');

const MAX_LOOKUP_KEYS = 100;
/** Rows from the community site; never stored here. */
export const REMOTE_ORIGIN_PREFIX = 'remote:';
const ORIGIN = `${REMOTE_ORIGIN_PREFIX}community`;

const NU1_KEY_REGEX = /^nu1:[0-9a-f]{32}$/;
const TIMEOUT_MS = 3_000;
const HIT_TTL = 6 * 60 * 60;
const MISS_TTL = 60 * 60;
const FAILURE_BACKOFF_MS = 60_000;

/** Keys media info is filed under: content keys and canonical NZB URL keys. */
export function isMediaInfoKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    (isValidReleaseKey(key) || NU1_KEY_REGEX.test(key))
  );
}

const AnswerSchema = z.object({
  packs: z
    .array(
      z.object({
        keys: z.array(z.string()).max(8),
        pack: z.string().max(8 * 1024 * 1024),
      })
    )
    .max(MAX_LOOKUP_KEYS),
});

/** Each key's pack in base64, checked when fetched; empty when the site has none. */
const cache = Cache.getInstance<string, string>('media-info:packs');
let failedAt = 0;
/** Overlapping stream lists share a single in-flight request per key. */
const inFlight = new Map<string, Promise<string | undefined>>();
const cacheKey = (base: string, key: string) => base + '\0' + key;

async function fetchPacks(
  base: string,
  keys: string[]
): Promise<Map<string, string> | undefined> {
  try {
    const response = await makeRequest(`${base}/v1/media-info/lookup`, {
      method: 'POST',
      timeout: TIMEOUT_MS,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keys }),
    });
    if (!response.ok) throw new Error(`returned ${response.status}`);
    const found = new Map<string, string>();
    const requested = new Set(keys);
    for (const { keys: asked, pack } of AnswerSchema.parse(
      await response.json()
    ).packs) {
      if (!checkPack(Buffer.from(pack, 'base64'))) continue;
      for (const key of asked) if (requested.has(key)) found.set(key, pack);
    }
    return found;
  } catch (err) {
    logger.warn(
      { err: (err as Error)?.message },
      'media info lookup on the community site failed'
    );
    return undefined;
  }
}

function rowsOf(releaseKey: string, pack: string): StoredFile[] {
  try {
    const release = readPack(Buffer.from(pack, 'base64'));
    return release.files.map((file) => ({
      releaseKey,
      file: file.name,
      origin: ORIGIN,
      releaseFiles: release.releaseFiles,
      size: file.size,
      info: file.record,
      version: file.version,
      title: release.title,
    }));
  } catch {
    return [];
  }
}

/** Start only the keys not held by another request; cache even after the UI stops waiting. */
function loadMissing(base: string, keys: string[]): Promise<void>[] {
  const missing = keys.filter((key) => !inFlight.has(cacheKey(base, key)));
  if (Date.now() - failedAt > FAILURE_BACKOFF_MS) {
    for (let i = 0; i < missing.length; i += MAX_LOOKUP_KEYS) {
      const chunk = missing.slice(i, i + MAX_LOOKUP_KEYS);
      const batch = fetchPacks(base, chunk);
      for (const key of chunk) {
        const scoped = cacheKey(base, key);
        const work = batch.then(async (found) => {
          if (!found) {
            failedAt = Date.now();
            return undefined;
          }
          const pack = found.get(key) ?? '';
          await cache.set(scoped, pack, pack ? HIT_TTL : MISS_TTL);
          return pack;
        }).catch(() => undefined).finally(() => {
          inFlight.delete(scoped);
        });
        inFlight.set(scoped, work);
      }
    }
  }
  return keys.flatMap((key) => {
    const work = inFlight.get(cacheKey(base, key));
    return work ? [work.then(() => undefined)] : [];
  });
}

/** The community site's files for these keys, cached per key. */
export async function remoteRows(keys: string[]): Promise<StoredFile[]> {
  const base = appConfig.community.mediaInfoLookups ? communityUrl() : null;
  const asked = [...new Set(keys.filter(isMediaInfoKey))];
  if (!base || asked.length === 0) return [];

  // Already known hits must never wait on the community membership filter.
  const start = Date.now();
  const cached = await cache.getMany(asked.map((key) => cacheKey(base, key)));
  const packs = new Map<string, string>();
  asked.forEach((key, i) => {
    if (cached[i]) packs.set(key, cached[i]);
  });
  const missing = asked.filter((_, i) => cached[i] === undefined);
  const cachedHits = packs.size;
  let finishedWithinBudget = true;
  let unresolvedAtReturn = 0;
  if (missing.length > 0) {
    const work = (async () => {
      const wanted = await mayHold(base, missing);
      if (!wanted.length) return;
      // Another request may have filled the cache while we waited for the filter.
      const latest = await cache.getMany(wanted.map((key) => cacheKey(base, key)));
      const remaining = wanted.filter((key, i) => {
        if (latest[i]) packs.set(key, latest[i]!);
        return latest[i] === undefined;
      });
      const waits = loadMissing(base, remaining);
      // Record completed batches progressively; a slow batch does not hide fast ones.
      await Promise.all(waits);
      const filled = await cache.getMany(remaining.map((key) => cacheKey(base, key)));
      remaining.forEach((key, i) => {
        if (filled[i]) packs.set(key, filled[i]!);
      });
    })();
    finishedWithinBudget = await withinBudget(work, appConfig.community.mediaInfoLookupWaitMs - (Date.now() - start));
    // Preserve fast individual batches even if another batch is still running.
    const ready = await cache.getMany(missing.map((key) => cacheKey(base, key)));
    missing.forEach((key, i) => {
      if (ready[i]) packs.set(key, ready[i]!);
      if (ready[i] === undefined) unresolvedAtReturn++;
    });
  }
  logger.debug({
    requested: asked.length, cachedHits, lookupHits: packs.size - cachedHits,
    foregroundTimedOut: !finishedWithinBudget, unresolvedAtReturn,
    elapsedMs: Date.now() - start,
  }, 'community media info lookup summary');
  return [...packs].flatMap(([key, pack]) => rowsOf(key, pack));
}
