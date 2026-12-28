import { parseTorrentTitle, ParsedResult } from '@aiostreams/release-parser';
import { BoundedMap } from '../utils/bounded-map.js';
import { DEFAULT_REPOST_SUFFIXES } from '../utils/constants.js';

// Sized to cover the working set of a busy request without retaining much:
// entries are small objects and the hit rate comes from repetition, not volume.
const MAX_ENTRIES = 10_000;

const cache = new BoundedMap<string, ParsedResult>(MAX_ENTRIES);

let repostSuffixPattern = compileRepostSuffixes(DEFAULT_REPOST_SUFFIXES);

/** The SPA also loads this module, so the server pushes its config in here. */
export function setRepostSuffixes(suffixes: readonly string[]): void {
  repostSuffixPattern = compileRepostSuffixes(suffixes);
}

function compileRepostSuffixes(
  suffixes: readonly string[]
): RegExp | undefined {
  const alternatives = suffixes
    .map((suffix) => suffix.trim())
    .filter(Boolean)
    .map((suffix) =>
      suffix.endsWith('*')
        ? `${escapeRegex(suffix.slice(0, -1))}[a-z0-9]*`
        : escapeRegex(suffix)
    );
  if (!alternatives.length) return undefined;
  return new RegExp(
    `(?:-(?:${alternatives.join('|')}))+(?=(?:\\.[a-z0-9]{2,4})?$)`,
    'i'
  );
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripRepostSuffixes(name: string): string {
  return repostSuffixPattern ? name.replace(repostSuffixPattern, '') : name;
}

/**
 * Memoised {@link parseTorrentTitle}.
 *
 * The same names are parsed repeatedly: builtins parse every file inside every
 * torrent and then the wrapper re-parses the names it kept, via a different
 * entry point into the same handlers. Release names also recur across requests.
 *
 * Returned objects are SHARED between callers and must be treated as read-only,
 * including their arrays (`seasons`, `episodes`, `volumes`, `editions`).
 */
export function parseTorrentTitleCached(title: string): ParsedResult {
  const name = stripRepostSuffixes(title);
  const cached = cache.get(name);
  if (cached !== undefined) {
    // Re-insert to refresh recency; Map iterates in insertion order.
    cache.delete(name);
    cache.set(name, cached);
    return cached;
  }

  const parsed = withExplicitEpisodeEvidence(name, parseTorrentTitle(name));
  cache.set(name, parsed);
  return parsed;
}

/**
 * Fill the explicit episode/season formats used by Jackett's release identity
 * parser which release-parser can otherwise truncate. Keep the original
 * parser for unmarked names, date/year detection, and all other metadata.
 */
const EP_NUMBER = String.raw`(\d{1,4})(?:v\d+)?(?![A-Za-z0-9])`;
const EP_PREFIX = String.raw`(?:EPISODES?|EP|E)[ ._-]*`;
const EP_RANGE = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?:S(\d{1,2})[ ._-]*)?` +
    EP_PREFIX +
    EP_NUMBER +
    String.raw`(?:\s*[-~–—]\s*(?:` +
    EP_PREFIX +
    String.raw`)?` +
    EP_NUMBER +
    String.raw`)?((?:\s*[,;&+]\s*(?:` +
    EP_PREFIX +
    String.raw`)?\d{1,4}(?:v\d+)?(?![A-Za-z0-9]))*)`,
  'gi'
);

function addEpisodeRange(values: Set<number>, a: number, b: number): boolean {
  if (a < 1 || b < a || b > 9999) return false;
  for (let n = a; n <= b; n++) values.add(n);
  return true;
}

function chineseSeasonNumber(value: string): number {
  if (/^\d+$/.test(value)) return Number(value);
  const digits: Record<string, number> = {
    一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  if (value.length === 1) return digits[value] ?? -1;
  const parts = value.split('十');
  if (parts.length !== 2) return -1;
  const left = parts[0] ? digits[parts[0]] : 1;
  const right = parts[1] ? digits[parts[1]] : 0;
  return left && right !== undefined ? left * 10 + right : -1;
}

function withExplicitEpisodeEvidence(
  raw: string,
  parsed: ParsedResult
): ParsedResult {
  const title = raw.normalize('NFKC').replace(
    /(?<![A-Za-z0-9])(S(\d{1,2})[ ._-]*(?:EPISODES?|EP|E)[ ._-]*\d{1,4}(?:v\d+)?)(\s*[-~–—]\s*)S(\d{1,2})[ ._-]*((?:EPISODES?|EP|E)[ ._-]*\d{1,4}(?:v\d+)?)(?![A-Za-z0-9])/gi,
    (whole, first, season, separator, endSeason, last) =>
      Number(season) === Number(endSeason) ? first + separator + last : whole
  );
  const seasons = new Set<number>();
  let explicitSeasonRange = false;
  for (const match of title.matchAll(
    /(?=(?<![A-Za-z0-9])S(\d{1,2})\s*([-~–—+])\s*(S?)(\d{1,2})(?![A-Za-z0-9]))/gi
  )) {
    const a = Number(match[1]);
    const b = Number(match[4]);
    if (b < a || b > 99) continue;
    // A bare S4-24 can mean S04E24. Leave this stock parser
    // interpretation alone; repeated S markers or a tilde prove a range.
    if (!match[3] && !/[~–—]/.test(match[2])) continue;
    explicitSeasonRange = true;
    if (match[2] === '+') {
      seasons.add(a);
      seasons.add(b);
    } else {
      for (let n = a; n <= b; n++) seasons.add(n);
    }
  }
  if (!explicitSeasonRange && !parsed.seasons?.length) {
    for (const match of title.matchAll(/(?:시즌|シーズン)[ ._-]*(\d{1,2})(?!\d)/g)) {
      seasons.add(Number(match[1]));
    }
    for (const match of title.matchAll(
      /第\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})\s*季/g
    )) {
      const n = chineseSeasonNumber(match[1]);
      if (n >= 1 && n <= 99) seasons.add(n);
    }
  }

  const episodes = new Set<number>();
  let explicit = false;
  let hasRangeOrList = false;
  let hasEpisodeList = false;
  for (const match of title.matchAll(EP_RANGE)) {
    if (match[1] && !parsed.seasons?.length) seasons.add(Number(match[1]));
    const a = Number(match[2]);
    const b = match[3] === undefined ? a : Number(match[3]);
    // A dotted E followed by the already-detected release year can be
    // part of a movie's name (not an episode marker).
    if (!match[1] && !match[3] && !match[4] &&
        Number(parsed.year) === a && /E[ ._-]+\d/i.test(match[0])) continue;
    // A spaced hyphen followed by an unmarked number can be an episode
    // title, while a differently numbered Ep token can be an absolute alias.
    // Preserve recognized native coordinates in those ambiguous cases.
    const ambiguous = !!match[3] && /\s+-\s+(?:(?:ep|episode)[. ]+)?\d/i.test(match[0]) &&
      !!parsed.episodes?.length && !parsed.episodes.includes(b) &&
      !parsed.complete && !/(?:전편|전집|全\d|complete|batch|pack)/i.test(title);
    if (ambiguous) {
      for (const e of parsed.episodes ?? []) episodes.add(e);
      explicit = true;
      continue;
    }
    if (!addEpisodeRange(episodes, a, b)) {
      if (!addEpisodeRange(episodes, a, a)) continue;
    }
    explicit = true;
    if (match[3] !== undefined || match[4]) hasRangeOrList = true;
    if (match[4]) hasEpisodeList = true;
    for (const n of (match[4] || '').matchAll(/\d{1,4}(?:v\d+)?/gi)) {
      const v = Number(n[0].split(/v/i)[0]);
      addEpisodeRange(episodes, v, v);
    }
  }

  // Explicit ranges/lists take precedence. Standalone tokens are only a
  // supplement when the stock parser found none; it already understands
  // alternate coordinates, contiguous E tokens, and episode-title syntax.
  if (explicit && parsed.episodes?.length &&
      (!hasRangeOrList || (!hasEpisodeList && [...episodes].every((e) => parsed.episodes!.includes(e))))) {
    episodes.clear();
    for (const e of parsed.episodes) episodes.add(e);
  }

  if (!explicit) {
    const plain = title.replace(/(?<![A-Za-z0-9])(?:18|19|20)\d{2}(?![A-Za-z0-9])/g, '');
    for (const pattern of [
      /(?<!\d)(\d{1,4})\s*(?:회|화|부)\s*[-~–—]\s*(\d{1,4})\s*(?:회|화|부)(?!작)/g,
      /(?<!\d)(\d{1,4})\s*[-~–—]\s*(\d{1,4})\s*(?:회|화|부)(?!작)/g,
    ]) {
      for (const m of plain.matchAll(pattern)) {
        addEpisodeRange(episodes, Number(m[1]), Number(m[2]));
      }
    }
    for (const m of title.matchAll(/(?<!\d)(?:第\s*)?(\d{1,4})\s*(?:集|话|話)?\s*[-~–—]\s*(\d{1,4})\s*(?:集|话|話)/g)) {
      addEpisodeRange(episodes, Number(m[1]), Number(m[2]));
    }
    for (const m of title.matchAll(
      /[\[(]\s*(第\s*)?(\d{1,4})\s*[-~–—]\s*(\d{1,4})(?=\s*([\]),+]|集|话|話|화|회|부|大结局|大結局))/g
    )) {
      const a = Number(m[2]);
      const b = Number(m[3]);
      const labelled = !!m[1] || /集|话|話|화|회|부|大结局|大結局/.test(m[4]);
      // The stock parser already understands unlabelled season/episode packs.
      // Do not turn a recognised season range or a year range into episodes.
      if (!labelled && (parsed.seasons?.length || parsed.episodes?.length ||
          (a >= 1800 && a <= 2099 && b >= 1800 && b <= 2099))) continue;
      addEpisodeRange(episodes, a, b);
    }
    for (const m of plain.matchAll(/(?<!\d)(\d{1,4})\s*(?:회|화|부)(?!작)/g)) {
      addEpisodeRange(episodes, Number(m[1]), Number(m[1]));
    }
    for (const m of title.matchAll(/第\s*(\d{1,4})\s*(?:集|话|話)/g)) {
      addEpisodeRange(episodes, Number(m[1]), Number(m[1]));
    }
    if (!episodes.size) {
      for (const m of title.matchAll(/(?<!\d)(\d{1,4})\s*(?:集|话|話)/g)) {
        addEpisodeRange(episodes, Number(m[1]), Number(m[1]));
      }
    }
    for (const m of title.matchAll(/(?:全\s*(\d{1,4})\s*集|총\s*(\d{1,4})\s*(?:부작|화)|(?<!\d)(\d{1,4})\s*부작)/g)) {
      addEpisodeRange(episodes, 1, Number(m[1] ?? m[2] ?? m[3]));
    }
  }

  const correctedEpisodes = episodes.size ? [...episodes].sort((a, b) => a - b) : undefined;
  const correctedSeasons = seasons.size ? [...seasons].sort((a, b) => a - b) : undefined;
  if (!correctedEpisodes && !correctedSeasons) return parsed;
  return {
    ...parsed,
    ...(correctedEpisodes ? { episodes: correctedEpisodes } : {}),
    ...(correctedSeasons ? { seasons: correctedSeasons } : {}),
  };
}
