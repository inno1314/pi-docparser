// @ts-check

import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Private on-disk cache of projected document pages, shared by parse and
 * search, so repeated work on one document skips Office conversion, parsing,
 * and OCR. Entries are keyed by file identity (real path, size, inode, mtime)
 * and every setting that changes extracted text. ctime is left out: macOS
 * changes it when it only touches metadata such as extended attributes,
 * which would miss the cache for unchanged files. Documents opened with
 * a password are never cached.
 */

// Bump when the cached page projection or text extraction changes.
const CACHE_FORMAT = 3;
const CACHE_MAX_BYTES = 256 * 1024 * 1024;
const ENTRY_MAX_BYTES = 64 * 1024 * 1024;
const ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PARTIAL_MAX_AGE_MS = 60 * 60 * 1000;
const ENTRY_NAME = /^[0-9a-f]{64}\.json$/u;
const PARTIAL_NAME = /^[0-9a-f]{64}\.[0-9a-f-]{36}\.partial$/u;

const PACKAGE_VERSION = /** @type {{ version: string }} */ (
  JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"))
).version;

function cacheDirectory() {
  const configured = process.env.PI_DOCPARSER_CACHE_DIR?.trim();
  if (configured) return configured;
  const owner = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return join(tmpdir(), `pi-docparser-cache-${owner}`);
}

/** Returns the cache directory only when it is a private directory owned by this user. */
async function privateDirectory() {
  const directory = cacheDirectory();
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stats = await lstat(directory);
    if (!stats.isDirectory()) return undefined;
    if (
      typeof process.getuid === "function" &&
      (stats.uid !== process.getuid() || (stats.mode & 0o077) !== 0)
    )
      return undefined;
    return directory;
  } catch {
    return undefined;
  }
}

/**
 * @param {string} inputPath
 * @param {Record<string, unknown>} config
 */
export async function pageCacheKey(inputPath, config) {
  const path = await realpath(inputPath);
  const stats = await stat(path, { bigint: true });
  const material = JSON.stringify({
    format: CACHE_FORMAT,
    version: PACKAGE_VERSION,
    path,
    size: String(stats.size),
    dev: String(stats.dev),
    ino: String(stats.ino),
    mtime: String(stats.mtimeNs),
    ocrEnabled: config.ocrEnabled,
    ocrEngine: config.ocrEngine ?? "auto",
    ocrLanguage: config.ocrLanguage ?? null,
    ocrServerUrl: config.ocrServerUrl ?? null,
    maxPages: config.maxPages,
    targetPages: config.targetPages ?? null,
    dpi: config.dpi,
    preserveVerySmallText: config.preserveVerySmallText,
    tessdataPath: config.tessdataPath ?? null,
  });
  return createHash("sha256").update(material).digest("hex");
}

/** @param {string} key @returns {Promise<unknown>} parsed entry, or undefined on a miss */
export async function readPageCache(key) {
  const directory = await privateDirectory();
  if (!directory) return undefined;
  const path = join(directory, `${key}.json`);
  try {
    const stats = await lstat(path);
    if (!stats.isFile() || stats.size > ENTRY_MAX_BYTES) return undefined;
    const value = JSON.parse(await readFile(path, "utf8"));
    const now = new Date();
    await utimes(path, now, now).catch(() => undefined);
    return value;
  } catch {
    return undefined;
  }
}

/** Best effort: cache failures never fail a job. @param {string} key @param {unknown} value */
export async function writePageCache(key, value) {
  const directory = await privateDirectory();
  if (!directory) return;
  const payload = JSON.stringify(value);
  if (Buffer.byteLength(payload, "utf8") > ENTRY_MAX_BYTES) return;
  const partial = join(directory, `${key}.${randomUUID()}.partial`);
  try {
    await writeFile(partial, payload, { flag: "wx", mode: 0o600 });
    await rename(partial, join(directory, `${key}.json`));
  } catch {
    await rm(partial, { force: true }).catch(() => undefined);
    return;
  }
  await pruneCache(directory).catch(() => undefined);
}

/** Removes expired entries, abandoned partial files, then least recently used entries over budget. @param {string} directory */
async function pruneCache(directory) {
  const now = Date.now();
  /** @type {Array<{path: string, size: number, mtimeMs: number}>} */
  const entries = [];
  for (const name of await readdir(directory)) {
    const entry = ENTRY_NAME.test(name);
    if (!entry && !PARTIAL_NAME.test(name)) continue;
    const path = join(directory, name);
    const stats = await lstat(path).catch(() => undefined);
    if (!stats?.isFile()) continue;
    const age = now - stats.mtimeMs;
    if (age > (entry ? ENTRY_MAX_AGE_MS : PARTIAL_MAX_AGE_MS)) {
      await rm(path, { force: true }).catch(() => undefined);
    } else if (entry) entries.push({ path, size: stats.size, mtimeMs: stats.mtimeMs });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let total = 0;
  for (const entry of entries) {
    total += entry.size;
    if (total > CACHE_MAX_BYTES) await rm(entry.path, { force: true }).catch(() => undefined);
  }
}
