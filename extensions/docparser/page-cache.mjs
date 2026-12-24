// @ts-check

import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectDocumentPage } from "./parse-output.mjs";
import { needsGeometry } from "./reading-order.mjs";

const CACHE_MAX_BYTES = 256 * 1024 * 1024;
const ENTRY_MAX_BYTES = 64 * 1024 * 1024;
const ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DATABASE_NAME = "pages-v1.sqlite";
// Page numbers are positive. Keep document facts under the same eviction policy.
const PAGE_COUNT = 0;
const CP1251 = -1;
const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));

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
  const material = JSON.stringify({
    version: manifest.version,
    parser: manifest.dependencies["@llamaindex/liteparse"],
    path,
    size: String(stats.size),
    dev: String(stats.dev),
    ino: String(stats.ino),
    mtime: String(stats.mtimeNs),
    ocrEnabled: config.ocrEnabled,
    ocrEngine: config.ocrEngine ?? "auto",
    ocrLanguage: config.ocrLanguage ?? null,
    ocrServerUrl: config.ocrServerUrl ?? null,
    dpi: config.dpi,
    preserveVerySmallText: config.preserveVerySmallText,
    tessdataPath: config.tessdataPath ?? process.env.TESSDATA_PREFIX ?? null,
  });
  return createHash("sha256").update(material).digest("hex");
}

/**
 * Bound JSON allocation before stringifying a page. A UTF-16 unit needs at
 * most six JSON bytes. Fixed allowances cover keys, delimiters and numbers
 * in the projected page, item and word shapes, not arbitrary parser metadata.
 * @param {import("./parse-output.mjs").DocumentPage} page
 */
function fitsEntry(page) {
  let budget = ENTRY_MAX_BYTES - 256 - page.text.length * 6;
  if (page.textItems.length * 384 > budget) return false;
  for (const item of page.textItems) {
    budget -= 384 + 6 * (item.text.length + (item.fontName?.length ?? 0));
    if (budget < 0) return false;
    if (!item.words) continue;
    budget -= item.words.length * 160;
    if (budget < 0) return false;
    for (const word of item.words) {
      budget -= 6 * word.text.length;
      if (budget < 0) return false;
    }
  }
  return true;
}

/**
 * Keep recency in a small index: touching hundreds of pages must not rewrite
 * their text, and pruning must not stat every cached file on every request.
 * @param {import("node:sqlite").DatabaseSync} db
 */
function initialize(db) {
  db.exec(`PRAGMA busy_timeout = 100;
    PRAGMA trusted_schema = OFF;
    PRAGMA synchronous = NORMAL;
    PRAGMA auto_vacuum = FULL;
    CREATE TABLE IF NOT EXISTS entries(
      id INTEGER PRIMARY KEY, document TEXT NOT NULL, page INTEGER NOT NULL,
      touched INTEGER NOT NULL, bytes INTEGER NOT NULL, UNIQUE(document,page)
    );
    CREATE INDEX IF NOT EXISTS oldest ON entries(touched,bytes);
    CREATE TABLE IF NOT EXISTS payloads(
      id INTEGER PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
      data TEXT NOT NULL, items TEXT
    );`);
}

/** @param {import("node:sqlite").DatabaseSync} db @param {number} now */
function prune(db, now) {
  db.prepare("DELETE FROM entries WHERE touched < ?").run(now - ENTRY_MAX_AGE_MS);
  const total = Number(db.prepare("SELECT total(bytes) AS bytes FROM entries").get()?.bytes);
  if (total <= CACHE_MAX_BYTES) return;
  db.prepare(`DELETE FROM entries WHERE id IN (
    SELECT id FROM (
      SELECT id, sum(bytes) OVER (ORDER BY touched DESC, id DESC) AS running FROM entries
    ) WHERE running > ?
  )`).run(CACHE_MAX_BYTES);
}

/**
 * Only the isolated Node worker opens the database. No lock is held while a
 * parser, OCR engine or converter is running. A cache failure is a miss.
 * @param {string} inputPath
 * @param {Record<string, unknown>} config
 * @param {boolean} [textOnly]
 */
export async function openPageCache(inputPath, config, textOnly = false) {
  if (config.password !== undefined) return undefined;
  const directory = cacheDirectory();
  /** @type {import("node:sqlite").DatabaseSync | undefined} */
  let db;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (
      !info.isDirectory() ||
      (typeof process.getuid === "function" &&
        (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    )
      return undefined;
    const file = join(directory, DATABASE_NAME);
    const existing = await lstat(file).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (existing && !existing.isFile()) return undefined;
    const key = await documentKey(inputPath, config);
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(file);
    initialize(db);
    return documentCache(db, key, inputPath, config, textOnly);
  } catch {
    db?.close();
    return undefined;
  }
}

/**
 * @param {import("node:sqlite").DatabaseSync} db @param {string} key
 * @param {string} inputPath @param {Record<string,unknown>} config @param {boolean} textOnly
 */
function documentCache(db, key, inputPath, config, textOnly) {
  const hasEntries = !!db.prepare("SELECT 1 FROM entries WHERE document=? LIMIT 1").get(key);
  // Avoid loading geometry on plain text reads unless the original projection
  // might need reordering. Read header and items from the same SQLite snapshot.
  const select =
    db.prepare(`SELECT data, ${textOnly ? "CASE WHEN json_extract(data, '$.layout') THEN items END AS items" : "items"}
    FROM entries JOIN payloads USING(id) WHERE document=? AND page=? AND bytes<=?`);
  /** @type {number[]} */
  const touched = [];
  /** @param {number} number */
  function read(number) {
    const row = select.get(key, number, ENTRY_MAX_BYTES);
    if (!row || typeof row.data !== "string") return undefined;
    touched.push(number);
    if (number === PAGE_COUNT) return Number(row.data);
    if (number === CP1251) return row.data === "true";
    const value = JSON.parse(row.data);
    value.textItems =
      textOnly && !value.layout ? [] : JSON.parse(/** @type {string} */ (row.items));
    return value;
  }
  const count = hasEntries ? read(PAGE_COUNT) : undefined;
  const totalPages = Number.isInteger(count) && count > 0 && count <= 2 ** 32 - 1 ? count : null;
  const legacy = hasEntries && read(CP1251) === true;
  return {
    totalPages,
    legacy,
    hasEntries,
    /** @param {number} number */
    read(number) {
      try {
        const raw = read(number);
        if (raw === undefined) return undefined;
        const page = projectDocumentPage(raw);
        if (page.pageNum === number) return page;
      } catch {
        // Recompute only the damaged page, not its neighbors.
      }
      return undefined;
    },
    async unchanged() {
      return key === (await documentKey(inputPath, config).catch(() => undefined));
    },
    /** @param {import("./parse-output.mjs").DocumentPage[]} pages @param {number | null} total @param {boolean} confirmed */
    write(pages, total, confirmed) {
      const insert =
        pages.length > 0 || (total !== null && total !== totalPages) || (confirmed && !legacy);
      if (!insert && !touched.length) return;
      try {
        db.exec("BEGIN IMMEDIATE");
        const now = Date.now();
        if (touched.length) {
          const touch = db.prepare("UPDATE entries SET touched=? WHERE document=? AND page=?");
          for (const number of touched) touch.run(now, key, number);
        }
        if (insert) {
          const entry = db.prepare(
            "INSERT OR REPLACE INTO entries(document,page,touched,bytes) VALUES(?,?,?,?)",
          );
          const payload = db.prepare("INSERT INTO payloads(id,data,items) VALUES(?,?,?)");
          let added = 0;
          /** @param {number} number @param {string} data @param {string | null} [items] */
          function store(number, data, items = null) {
            const bytes = Buffer.byteLength(data) + (items ? Buffer.byteLength(items) : 0);
            if (bytes > ENTRY_MAX_BYTES) return;
            const { lastInsertRowid } = entry.run(key, number, now, bytes);
            payload.run(lastInsertRowid, data, items);
            added += bytes;
            if (added >= ENTRY_MAX_BYTES) {
              // Don't accumulate an entire oversized book before the final prune.
              prune(db, now);
              added = 0;
            }
          }
          for (const page of pages) {
            if (!fitsEntry(page)) continue;
            const { pageNum, width, height, text, textItems } = page;
            // Keep the native/OCR boundary even when a text-only reader skips
            // all items. Tesseract text has no independently repairable prefix.
            const nativeTextLength =
              page.nativeTextLength ??
              (textItems.some((item) => item.confidence !== undefined) ? 0 : undefined);
            const layout = needsGeometry(textItems) || undefined;
            const data = JSON.stringify({ pageNum, width, height, text, nativeTextLength, layout });
            store(pageNum, data, JSON.stringify(textItems));
          }
          if (total !== null && total !== totalPages) store(PAGE_COUNT, String(total));
          if (confirmed && !legacy) store(CP1251, "true");
          prune(db, now);
        }
        db.exec("COMMIT");
      } catch {
        // Closing the connection rolls back an unfinished transaction.
      }
    },
    close() {
      db.close();
    },
  };
}
