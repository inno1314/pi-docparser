// @ts-check

import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectDocumentPage } from "./parse-output.mjs";

// Only the isolated worker imports this module. Read and publish one page at a
// time so large selections cannot exhaust file descriptors or queue 1000 writes.
const CACHE_FORMAT = 4;
const CACHE_MAX_BYTES = 256 * 1024 * 1024;
const ENTRY_MAX_BYTES = 64 * 1024 * 1024;
const ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PARTIAL_MAX_AGE_MS = 60 * 60 * 1000;
// Also prune pre-v4 selection blobs and abandoned writes.
const ENTRY_NAME = /^[0-9a-f]{64}(?:\.(?:\d{1,10}|count|cp1251))?\.json$/u;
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

/** @param {string} inputPath @param {Record<string, unknown>} config */
async function documentKey(inputPath, config) {
  const path = await realpath(inputPath);
  const stats = await stat(path, { bigint: true });
  // Neither the selection nor the output format changes the extracted page.
  // Omit ctime: macOS updates it on metadata-only changes.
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
    // Older Vision results may repeat a line split into native word boxes.
    visionMerge:
      process.platform === "darwin" &&
      config.ocrEnabled &&
      !config.ocrServerUrl &&
      config.ocrEngine !== "tesseract"
        ? 2
        : undefined,
    ocrLanguage: config.ocrLanguage ?? null,
    ocrServerUrl: config.ocrServerUrl ?? null,
    dpi: config.dpi,
    preserveVerySmallText: config.preserveVerySmallText,
    tessdataPath: config.tessdataPath ?? process.env.TESSDATA_PREFIX ?? null,
  });
  return createHash("sha256").update(material).digest("hex");
}

/** @param {string} path @param {number} limit @returns {unknown} */
function readEntry(path, limit) {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > limit) return undefined;
    const value = JSON.parse(readFileSync(path, "utf8"));
    const now = new Date();
    utimesSync(path, now, now);
    return value;
  } catch {
    // Another worker may prune the entry between lookup and read.
    return undefined;
  }
}

/** @param {string} prefix @param {string | number} suffix @param {unknown} value */
function publish(prefix, suffix, value) {
  const partial = `${prefix}.${randomUUID()}.partial`;
  try {
    const payload = JSON.stringify(value);
    if (Buffer.byteLength(payload) > ENTRY_MAX_BYTES) return;
    writeFileSync(partial, payload, { flag: "wx", mode: 0o600 });
    renameSync(partial, `${prefix}.${suffix}.json`);
  } catch {
    try {
      rmSync(partial, { force: true });
    } catch {
      /* Pruned on a later write. */
    }
  }
}

/**
 * Physical page numbers are the index. Independent atomic files let concurrent
 * searches extend the same document without a read/modify/write race. The two
 * document facts are monotonic: never overwrite a known count with null or
 * forget confirmed legacy encoding because another selection lacks evidence.
 * @param {string} inputPath
 * @param {Record<string, unknown>} config
 */
export async function openPageCache(inputPath, config) {
  if (config.password !== undefined) return undefined;
  const directory = cacheDirectory();
  let key;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (
      !info.isDirectory() ||
      (typeof process.getuid === "function" &&
        (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    )
      return undefined;
    key = await documentKey(inputPath, config);
  } catch {
    return undefined;
  }
  const prefix = join(directory, key);
  const count = readEntry(`${prefix}.count.json`, 16);
  const totalPages =
    typeof count === "number" && Number.isInteger(count) && count > 0 && count <= 2 ** 32 - 1
      ? count
      : null;
  const legacy = readEntry(`${prefix}.cp1251.json`, 4) === true;
  return {
    totalPages,
    legacy,
    /** @param {number} pageNum */
    read(pageNum) {
      const raw = readEntry(`${prefix}.${pageNum}.json`, ENTRY_MAX_BYTES);
      if (raw === undefined) return undefined;
      try {
        const page = projectDocumentPage(raw);
        if (page.pageNum === pageNum) return page;
      } catch {
        // Treat malformed page data as a miss, without losing its neighbors.
      }
      return undefined;
    },
    async unchanged() {
      return key === (await documentKey(inputPath, config).catch(() => undefined));
    },
    /** @param {import("./parse-output.mjs").DocumentPage[]} pages @param {number | null} total @param {boolean} confirmed */
    write(pages, total, confirmed) {
      for (const page of pages) publish(prefix, page.pageNum, page);
      if (total !== null && total !== totalPages) publish(prefix, "count", total);
      if (confirmed && !legacy) publish(prefix, "cp1251", true);
      try {
        pruneCache(directory);
      } catch {
        /* A missing cache never fails a job. */
      }
    },
  };
}

/** One cleanup per job, not per page. @param {string} directory */
function pruneCache(directory) {
  const now = Date.now();
  /** @type {Array<{path: string, size: number, mtimeMs: number}>} */
  const entries = [];
  let total = 0;
  for (const name of readdirSync(directory)) {
    const entry = ENTRY_NAME.test(name);
    if (!entry && !PARTIAL_NAME.test(name)) continue;
    const path = join(directory, name);
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (!stats?.isFile()) continue;
    if (now - stats.mtimeMs > (entry ? ENTRY_MAX_AGE_MS : PARTIAL_MAX_AGE_MS)) {
      rmSync(path, { force: true });
    } else if (entry) {
      total += stats.size;
      entries.push({ path, size: stats.size, mtimeMs: stats.mtimeMs });
    }
  }
  if (total <= CACHE_MAX_BYTES) return;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of entries) {
    rmSync(entry.path, { force: true });
    total -= entry.size;
    if (total <= CACHE_MAX_BYTES) break;
  }
}
