import { AsyncLocalStorage } from 'node:async_hooks';

type TraceRow = { addon?: string; indexer?: string; type?: string; cached?: boolean; resolution?: string; quality?: string };
type Event = { stage: string; total?: number; matches: TraceRow[]; reason?: string; winner?: TraceRow };
type Trace = { hash: string; events: Event[]; truncated: boolean };
const active = new AsyncLocalStorage<Trace>();
const MAX_EVENTS = 256;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}
function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value.slice(0, 160) : undefined;
}
function matches(value: unknown, hash: string): boolean {
  const row = object(value);
  const valueHash = row.infoHash ?? object(row.torrent).infoHash ?? row.hash;
  return typeof valueHash === 'string' && valueHash.toLowerCase() === hash;
}
function describe(value: unknown): TraceRow {
  const row = object(value);
  const addon = object(row.addon);
  const service = object(row.service);
  const parsed = object(row.parsedFile);
  return {
    addon: string(addon.name),
    indexer: string(row.indexer),
    type: string(row.type) ?? string(row.status),
    cached: typeof service.cached === 'boolean' ? service.cached : undefined,
    resolution: string(parsed.resolution),
    quality: string(parsed.quality),
  };
}
function add(trace: Trace, event: Event) {
  if (trace.events.length >= MAX_EVENTS) { trace.truncated = true; return; }
  trace.events.push(event);
}

// Request-scoped, opt-in, capped metadata only. No credentials, links or filenames.
export async function runHashTrace<T>(hash: unknown, run: () => Promise<T>): Promise<{ value: T; hashTrace?: Trace }> {
  if (typeof hash !== 'string' || !/^[a-fA-F0-9]{40}$/.test(hash)) return { value: await run() };
  const trace: Trace = { hash: hash.toLowerCase(), events: [], truncated: false };
  const value = await active.run(trace, run);
  return { value, hashTrace: trace };
}
export function traceHashStage(stage: string, rows: readonly unknown[]): void {
  const trace = active.getStore();
  if (!trace) return;
  const found = rows.filter(row => matches(row, trace.hash));
  if (found.length > 32) trace.truncated = true;
  add(trace, { stage, total: rows.length, matches: found.slice(0, 32).map(describe) });
}
export function traceHashReason(stage: string, row: unknown, reason: string, winner?: unknown): void {
  const trace = active.getStore();
  if (!trace || !matches(row, trace.hash)) return;
  add(trace, { stage, matches: [describe(row)], reason, winner: winner === undefined ? undefined : describe(winner) });
}
