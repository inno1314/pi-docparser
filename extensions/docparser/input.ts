import { constants as fsConstants } from "node:fs";
import { access, open, opendir, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { homedir } from "node:os";

import {
  IMAGE_EXTENSIONS,
  MAX_PAGE_NUMBER,
  MAX_PAGE_SELECTION_BYTES,
  MAX_PAGE_SELECTION_EXPANSION,
  MAX_PAGE_SELECTION_TOKENS,
  MAX_SCREENSHOT_PAGES,
  MAX_SEARCH_DOCUMENTS,
  MAX_SEARCH_FOLDER_ENTRIES,
  MAX_SEARCH_QUERIES,
  MAX_SEARCH_QUERY_BYTES,
} from "./constants.ts";
import { OFFICE_EXTENSIONS, SPREADSHEET_EXTENSIONS } from "./office-conversion.mjs";
import { compileSearchQuery, type SearchOptions } from "./search-match.mjs";
import type { InputCategory, InputInspection, ScreenshotSelection } from "./types.ts";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

export function normalizeDocumentPathInput(input: string): string {
  const path = input.trim().replace(/^@/, "").trimStart();
  if (!path) {
    throw new Error(
      'path must not be blank. Pass a document path or use "." for the current folder.',
    );
  }
  return path;
}

function expandHomeDirectory(filePath: string): string {
  if (filePath === "~") {
    return homedir();
  }

  if (filePath.startsWith("~/")) {
    return `${homedir()}${filePath.slice(1)}`;
  }

  return filePath;
}

function tryMacOsAmPmVariant(filePath: string): string {
  return filePath.replace(/ (AM|PM)\./g, `${NARROW_NO_BREAK_SPACE}$1.`);
}

function tryNfdVariant(filePath: string): string {
  return filePath.normalize("NFD");
}

function tryCurlyQuoteVariant(filePath: string): string {
  return filePath.replace(/'/g, "\u2019");
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveExistingPath(filePath: string, cwd: string): Promise<string> {
  const expanded = expandHomeDirectory(filePath);
  const resolved = isAbsolute(expanded) ? expanded : resolvePath(cwd, expanded);
  if (await pathExists(resolved)) return resolved;

  const spaced = resolved.replace(UNICODE_SPACES, " ");
  const nfdVariant = tryNfdVariant(spaced);
  for (const candidate of new Set([
    spaced,
    tryMacOsAmPmVariant(spaced),
    nfdVariant,
    tryCurlyQuoteVariant(spaced),
    tryCurlyQuoteVariant(nfdVariant),
  ])) {
    if (candidate === resolved) continue;
    if (await pathExists(candidate)) {
      return candidate;
    }
  }

  return resolved;
}

async function ensureReadableFile(filePath: string, sourcePath: string): Promise<void> {
  try {
    const fileStats = await stat(filePath);
    if (!fileStats.isFile()) {
      throw new Error("not a regular file");
    }
    await access(filePath, fsConstants.R_OK);
  } catch {
    throw new Error(`Document file not found, not readable, or not a regular file: ${sourcePath}`);
  }
}

function getInputCategory(extension: string): InputCategory | undefined {
  if (extension === ".pdf") {
    return "pdf";
  }

  if (OFFICE_EXTENSIONS.has(extension)) {
    return "office";
  }

  if (SPREADSHEET_EXTENSIONS.has(extension)) {
    return "spreadsheet";
  }

  if (IMAGE_EXTENSIONS.has(extension)) {
    return "image";
  }

  return undefined;
}

async function readFileHeader(filePath: string, length: number): Promise<Buffer> {
  const handle = await open(filePath, "r");

  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function isPdfHeader(header: Buffer): boolean {
  return header.length >= 4 && header.toString("utf8", 0, 4) === "%PDF";
}

function isPngHeader(header: Buffer): boolean {
  return (
    header.length >= 4 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47
  );
}

function isJpegHeader(header: Buffer): boolean {
  return header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
}

async function inspectInputFile(filePath: string): Promise<InputInspection> {
  const extension = extname(filePath).toLowerCase();
  const category = getInputCategory(extension);

  if (category) {
    return { extension, category };
  }

  try {
    const header = await readFileHeader(filePath, 16);

    if (isPdfHeader(header)) {
      return { extension: extension || ".pdf", category: "pdf" };
    }

    if (!extension && isPngHeader(header)) {
      return { extension: ".png", category: "image" };
    }

    if (!extension && isJpegHeader(header)) {
      return { extension: ".jpg", category: "image" };
    }
  } catch {
    // Best-effort inspection only. Readability is validated separately.
  }

  return { extension, category: "other" };
}

export async function resolveDocumentTarget(
  input: string,
  cwd: string,
): Promise<{
  sourcePath: string;
  resolvedPath: string;
  inspection: InputInspection;
}> {
  const sourcePath = normalizeDocumentPathInput(input);
  const resolvedPath = await resolveExistingPath(sourcePath, cwd);

  await ensureReadableFile(resolvedPath, sourcePath);

  return {
    sourcePath,
    resolvedPath,
    inspection: await inspectInputFile(resolvedPath),
  };
}

export interface SearchTarget {
  sourcePath: string;
  resolvedPath: string;
  /** The path names a folder; `documents` holds its supported files. */
  folder: boolean;
  /** Each document path is usable from the original working directory. */
  documents: Array<{ sourcePath: string; resolvedPath: string }>;
}

function reusableDocumentPath(filePath: string, cwd: string): string {
  const fromCwd = relative(cwd, filePath);
  // A relative path with a leading marker or whitespace would be reinterpreted as input syntax.
  return fromCwd.startsWith("@") || fromCwd.startsWith("~/") || fromCwd.trimStart() !== fromCwd
    ? filePath
    : fromCwd;
}

/**
 * Resolves a search path to one document, or to every supported document in a
 * folder and its subfolders. Hidden entries, Office lock files (~$…), and
 * symbolic links inside the folder are skipped.
 */
export async function resolveSearchTarget(input: string, cwd: string): Promise<SearchTarget> {
  const sourcePath = normalizeDocumentPathInput(input);
  const resolvedPath = await resolveExistingPath(sourcePath, cwd);
  const stats = await stat(resolvedPath).catch(() => undefined);
  if (!stats?.isDirectory()) {
    await ensureReadableFile(resolvedPath, sourcePath);
    return {
      sourcePath,
      resolvedPath,
      folder: false,
      documents: [{ sourcePath: reusableDocumentPath(resolvedPath, cwd), resolvedPath }],
    };
  }

  const files = await listSearchFiles(resolvedPath);
  return {
    sourcePath,
    resolvedPath,
    folder: true,
    documents: files.map((file) => ({
      sourcePath: reusableDocumentPath(file, cwd),
      resolvedPath: file,
    })),
  };
}

/** Enumerate an already resolved folder without applying input syntax again. */
export async function listSearchFiles(resolvedPath: string): Promise<string[]> {
  const files: string[] = [];
  const pending = [resolvedPath];
  let entries = 0;
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    for await (const entry of await opendir(directory)) {
      entries += 1;
      if (entries > MAX_SEARCH_FOLDER_ENTRIES) {
        throw new Error(
          `Folder ${resolvedPath} holds more than ${MAX_SEARCH_FOLDER_ENTRIES} entries. Pass a subfolder or a single document.`,
        );
      }
      if (entry.name.startsWith(".") || entry.name.startsWith("~$")) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && getInputCategory(extname(entry.name).toLowerCase())) {
        if (files.length === MAX_SEARCH_DOCUMENTS) {
          throw new Error(
            `Folder ${resolvedPath} contains at least ${files.length + 1} documents; the limit is ${MAX_SEARCH_DOCUMENTS}. Pass a subfolder or a single document.`,
          );
        }
        files.push(path);
      }
    }
  }
  if (!files.length) throw new Error(`Folder ${resolvedPath} contains no supported documents.`);
  return files.sort();
}

function parsePageNumber(value: string, token: string): number {
  const normalized = value.replace(/^0+/, "") || "0";
  const maximum = String(MAX_PAGE_NUMBER);

  if (
    normalized === "0" ||
    normalized.length > maximum.length ||
    (normalized.length === maximum.length && normalized > maximum)
  ) {
    throw new Error(`Page number must be between 1 and ${MAX_PAGE_NUMBER}: ${token}`);
  }

  return Number(normalized);
}

export function parsePageSelection(
  selection: string,
  maxPageCount = MAX_PAGE_SELECTION_EXPANSION,
): number[] {
  const byteLength = Buffer.byteLength(selection, "utf8");
  if (byteLength > MAX_PAGE_SELECTION_BYTES) {
    throw new Error(`Page selection exceeds the ${MAX_PAGE_SELECTION_BYTES}-byte UTF-8 limit.`);
  }
  if (
    !Number.isInteger(maxPageCount) ||
    maxPageCount < 1 ||
    maxPageCount > MAX_PAGE_SELECTION_EXPANSION
  ) {
    throw new Error(
      `Page count limit must be an integer between 1 and ${MAX_PAGE_SELECTION_EXPANSION}.`,
    );
  }

  const tokens = selection.split(",");
  if (tokens.length > MAX_PAGE_SELECTION_TOKENS) {
    throw new Error(`Page selection exceeds the ${MAX_PAGE_SELECTION_TOKENS}-token limit.`);
  }

  const pages = new Set<number>();
  let expansionWork = 0;

  for (const rawToken of tokens) {
    const token = rawToken.trim();
    if (!token) {
      throw new Error("Page selection contains an empty token.");
    }

    const singleMatch = /^(\d+)$/.exec(token);
    if (singleMatch) {
      expansionWork += 1;
      if (expansionWork > MAX_PAGE_SELECTION_EXPANSION) {
        throw new Error(
          `Page selection exceeds the ${MAX_PAGE_SELECTION_EXPANSION}-page expansion limit.`,
        );
      }
      pages.add(parsePageNumber(singleMatch[1], token));
      continue;
    }

    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(token);
    if (!rangeMatch) {
      throw new Error(`Invalid page selection token: ${token}`);
    }

    const start = parsePageNumber(rangeMatch[1], token);
    const end = parsePageNumber(rangeMatch[2], token);
    if (end < start) {
      throw new Error(`Page range must be ascending: ${token}`);
    }

    const rangeLength = end - start + 1;
    if (rangeLength > MAX_PAGE_SELECTION_EXPANSION - expansionWork) {
      throw new Error(
        `Page selection exceeds the ${MAX_PAGE_SELECTION_EXPANSION}-page expansion limit.`,
      );
    }
    expansionWork += rangeLength;

    for (let page = start; page <= end; page += 1) {
      pages.add(page);
    }
  }

  if (pages.size > maxPageCount) {
    throw new Error(
      `pages selects ${pages.size} pages but maxPages is ${maxPageCount}. Increase maxPages or select fewer pages.`,
    );
  }

  return Array.from(pages).sort((a, b) => a - b);
}

/** Rejects queries the worker cannot search, before any parsing or OCR starts. */
export function validateSearchQueries(queries: string[], options: SearchOptions): void {
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > MAX_SEARCH_QUERIES) {
    throw new Error(`queries must contain between 1 and ${MAX_SEARCH_QUERIES} entries.`);
  }
  if (options.fuzzy && options.match !== "glob") {
    throw new Error('fuzzy=true requires match="glob". Omit fuzzy for literal or regex searches.');
  }
  for (const [index, query] of queries.entries()) {
    if (typeof query !== "string" || !query.trim()) {
      throw new Error(`Search query #${index + 1} must be a string and must not be blank.`);
    }
    if (Buffer.byteLength(query, "utf8") > MAX_SEARCH_QUERY_BYTES) {
      throw new Error(
        `Search query #${index + 1} exceeds the ${MAX_SEARCH_QUERY_BYTES}-byte UTF-8 limit.`,
      );
    }
    try {
      compileSearchQuery(query, options);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const guidance =
        options.match === "regex"
          ? `Invalid regex in query #${index + 1}. Use match="exact" to search for literal punctuation.`
          : `Invalid search query #${index + 1}.`;
      throw new Error(`${guidance} ${reason}`);
    }
  }
}

export function resolveScreenshotSelection(
  selection?: string,
  field: "pages" | "screenshotPages" = "pages",
): ScreenshotSelection {
  if (selection === undefined) {
    return { pageNumbers: [1], description: "page 1" };
  }

  const guidance = `Screenshots require 1-${MAX_SCREENSHOT_PAGES} explicit pages, e.g. ${field}="1,3-5". Split larger selections.`;
  let pageNumbers: number[];
  try {
    pageNumbers = parsePageSelection(selection);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${reason} ${guidance}`);
  }
  if (pageNumbers.length > MAX_SCREENSHOT_PAGES) throw new Error(guidance);
  return {
    pageNumbers,
    description: `pages ${pageNumbers.join(", ")}`,
  };
}
