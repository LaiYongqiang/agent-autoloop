import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const MAX_CACHE_BYTES = 16 * 1024 * 1024;

export type Text = (value: unknown, limit: number) => { text: string; truncated: boolean };
export type Evidence = { facet: string; coverage: string; reason?: string };

type CacheReference = { facet: string; cachePath?: string; sha256?: string; cached?: number };

function cacheFile(cacheDir: string, facet: string, digest: string) {
  return join(cacheDir, `gitcode-${facet}-${digest}.json`);
}

function writeEvidenceCache(facet: string, items: unknown[], cacheDir: string | undefined) {
  if (!cacheDir || !isAbsolute(cacheDir) || !/^[a-z0-9_-]+$/.test(facet)) return null;
  const raw = JSON.stringify(items);
  if (Buffer.byteLength(raw) > MAX_CACHE_BYTES) return null;
  const sha256 = createHash("sha256").update(raw).digest("hex");
  const cachePath = cacheFile(cacheDir, facet, sha256);
  if (cachePath.length > 350) return null;
  const temp = `${cachePath}.tmp-${randomUUID()}`;
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const directory = lstatSync(cacheDir);
    if (!directory.isDirectory() || (process.platform !== "win32" && (directory.mode & 0o077) !== 0)) return null;
    writeFileSync(temp, raw, { mode: 0o600, flag: "wx" });
    renameSync(temp, cachePath);
    return { cachePath, sha256, cached: items.length };
  } catch {
    return null;
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {}
  }
}

export function readEvidenceCache(
  { facet, cachePath, sha256, cached }: CacheReference,
  cacheDir = process.env.PATROL_GITCODE_CACHE,
): unknown[] | null {
  if (!cacheDir || !isAbsolute(cacheDir) || !/^[a-z0-9_-]+$/.test(facet) || !sha256 || !/^[a-f0-9]{64}$/.test(sha256))
    return null;
  const expected = cacheFile(cacheDir, facet, sha256);
  if (cachePath !== expected) return null;
  try {
    const file = lstatSync(expected);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.size > MAX_CACHE_BYTES ||
      (process.platform !== "win32" && (file.mode & 0o077) !== 0)
    )
      return null;
    const raw = readFileSync(expected);
    if (createHash("sha256").update(raw).digest("hex") !== sha256) return null;
    const rows = JSON.parse(raw.toString("utf8"));
    return Array.isArray(rows) && rows.length === cached ? rows : null;
  } catch {
    return null;
  }
}

export function writeCommentCache(
  payload: Record<string, unknown>,
  cacheDir: string | undefined,
): { bodySha256: string } | null {
  if (!cacheDir || !isAbsolute(cacheDir)) return null;
  const raw = JSON.stringify(payload);
  const byteLength = Buffer.byteLength(raw);
  if (byteLength > MAX_CACHE_BYTES) return null;
  const bodySha256 = createHash("sha256").update(raw).digest("hex");
  const cachePath = cacheFile(cacheDir, "comment", bodySha256);
  if (cachePath.length > 350) return null;
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const directory = lstatSync(cacheDir);
    if (!directory.isDirectory() || (process.platform !== "win32" && (directory.mode & 0o077) !== 0)) return null;
    try {
      const existing = lstatSync(cachePath);
      if (
        existing.isFile() &&
        existing.nlink === 1 &&
        existing.size === byteLength &&
        (process.platform === "win32" || (existing.mode & 0o077) === 0)
      ) {
        return { bodySha256 };
      }
    } catch {}
    const temp = `${cachePath}.tmp-${randomUUID()}`;
    try {
      writeFileSync(temp, raw, { mode: 0o600, flag: "wx" });
      renameSync(temp, cachePath);
      return { bodySha256 };
    } finally {
      try {
        rmSync(temp, { force: true });
      } catch {}
    }
  } catch {
    return null;
  }
}

export function readCommentCache(
  bodySha256: unknown,
  cacheDir = process.env.PATROL_GITCODE_CACHE,
): Record<string, unknown> | null {
  if (!cacheDir || !isAbsolute(cacheDir) || typeof bodySha256 !== "string" || !/^[a-f0-9]{64}$/.test(bodySha256))
    return null;
  const expected = cacheFile(cacheDir, "comment", bodySha256);
  try {
    const file = lstatSync(expected);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.size > MAX_CACHE_BYTES ||
      (process.platform !== "win32" && (file.mode & 0o077) !== 0)
    )
      return null;
    const raw = readFileSync(expected);
    if (createHash("sha256").update(raw).digest("hex") !== bodySha256) return null;
    const parsed = JSON.parse(raw.toString("utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function pack<T>(items: T[], limit: number, maxParts: number) {
  const chunks: T[][] = [[]];
  let saved = 0;
  let size = 2;
  for (const item of items) {
    const cost = JSON.stringify(item).length + 1;
    if (cost + 2 > limit) continue;
    if (size + cost > limit) {
      if (chunks.length === maxParts) break;
      chunks.push([]);
      size = 2;
    }
    chunks[chunks.length - 1].push(item);
    size += cost;
    saved += 1;
  }
  return { chunks, omitted: items.length - saved };
}

export function evidenceParts<T, Key extends string>(
  data: Evidence & Record<string, unknown>,
  key: Key,
  items: T[],
  maxParts: number,
  cacheDir = process.env.PATROL_GITCODE_CACHE,
) {
  const { chunks, omitted } = pack(items, 3000, maxParts);
  const coverage = omitted > 0 ? "partial" : data.coverage;
  const reason = data.reason || (omitted > 0 ? "receipt_limit" : undefined);
  const cached = omitted > 0 ? writeEvidenceCache(data.facet, items, cacheDir) : null;
  return chunks.map((part, index) => ({
    ...data,
    coverage,
    reason,
    returned: items.length - omitted,
    omitted,
    ...(index === 0 && cached ? cached : {}),
    part: index + 1,
    parts: chunks.length,
    ...({ [key]: part } as Record<Key, T[]>),
  }));
}
