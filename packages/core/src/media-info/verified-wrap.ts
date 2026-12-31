import type { ParsedStream } from '../db/schemas.js';
import type { DebridDownload, DebridFile } from '../debrid/base.js';

export interface VerifiedMediaFile {
  name: string;
  path?: string;
  size: number;
  uniqueBasename: boolean;
}

const verifiedWrapped = new WeakMap<ParsedStream, VerifiedMediaFile>();

/** A raw addon can never supply this local, object-bound evidence. */
export function markVerifiedWrappedMediaFile(stream: ParsedStream, file: VerifiedMediaFile): void {
  if (!stream.torrent?.infoHash || !file.name || !Number.isSafeInteger(file.size) || file.size <= 0) return;
  verifiedWrapped.set(stream, file);
}

export function getVerifiedWrappedMediaFile(stream: ParsedStream): VerifiedMediaFile | undefined {
  return verifiedWrapped.get(stream);
}

const slashes = (path: string) => path.replaceAll(String.fromCharCode(92), '/');
const baseName = (path: string) => slashes(path).split('/').pop() ?? '';

/** Store response must contain the same hash and the actually selected file object. */
export function verifySelectedMediaFile(
  hash: string | undefined,
  download: DebridDownload | undefined,
  file: DebridFile
): VerifiedMediaFile | undefined {
  const listed = download?.files;
  if (!hash || download?.hash?.toLowerCase() !== hash.toLowerCase() ||
      !listed?.includes(file) || file.complete === false ||
      !file.name || !Number.isSafeInteger(file.size) || file.size <= 0) return;
  const name = file.name;
  return {
    name, path: file.path, size: file.size,
    uniqueBasename: listed.filter(candidate =>
      candidate.size === file.size &&
      candidate.name && baseName(candidate.name) === baseName(name)
    ).length === 1,
  };
}

const canonicalPath = (path: string) => {
  let value = slashes(path);
  while (value.startsWith('/') || value.startsWith('./')) {
    value = value.slice(value.startsWith('./') ? 2 : 1);
  }
  return value;
};

/** Store-selected identity: exact path and bytes, or unique basename and bytes. */
export function verifiedFileRow<T extends { file: string; size: number | null }>(
  identity: VerifiedMediaFile,
  rows: T[]
): T | undefined {
  const sameSize = rows.filter((r) => r.size === identity.size);
  if (identity.path) {
    const path = canonicalPath(identity.path);
    const exact = sameSize.filter((r) => canonicalPath(r.file) === path);
    if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  }
  if (!identity.uniqueBasename) return undefined;
  const name = baseName(canonicalPath(identity.name));
  const matching = sameSize.filter((r) => baseName(canonicalPath(r.file)) === name);
  return matching.length === 1 ? matching[0] : undefined;
}

