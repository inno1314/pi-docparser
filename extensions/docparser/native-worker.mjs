#!/usr/bin/env node
// @ts-check

import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  PROTOCOL_VERSION,
  REQUEST_MAX_BYTES,
  RESPONSE_MAX_BYTES,
  readSingleFrame,
  validateWorkerRequest,
  writeSingleFrame,
} from "./native-protocol.mjs";
import { loadLiteParse } from "./native-runtime.mjs";
import { readPageCache, pageCacheKey, writePageCache } from "./page-cache.mjs";
import { projectDocumentPages, recoverParseText, writeParseOutputFile } from "./parse-output.mjs";
import { compileSearchQuery, searchPages } from "./search-match.mjs";
import { convertOfficeToPdf } from "./office-conversion.mjs";
import { applyVisionOcr, VisionOcrError } from "./vision-ocr.mjs";

const PARSED_ARTIFACT_MAX_BYTES = 256 * 1024 * 1024;
const SCREENSHOT_FILE_MAX_BYTES = 25 * 1024 * 1024;
const SCREENSHOT_JOB_MAX_BYTES = 64 * 1024 * 1024;
const MAX_PAGE_NUMBER = 2 ** 32 - 1;

/** @param {string} path @param {string} label */
async function requireAbsent(path, label) {
  try {
    await lstat(path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  throw new Error(`${label} already exists.`);
}

/** @param {Record<string, unknown>} request @returns {Partial<import("@llamaindex/liteparse").LiteParseConfig>} */
function liteParseConfig(request) {
  const config = /** @type {Record<string, unknown>} */ (request.config);
  return {
    outputFormat: /** @type {"text" | "json"} */ (config.outputFormat),
    ocrEnabled: /** @type {boolean} */ (config.ocrEnabled),
    ocrLanguage: /** @type {string | undefined} */ (config.ocrLanguage),
    ocrServerUrl: /** @type {string | undefined} */ (config.ocrServerUrl),
    numWorkers: /** @type {number} */ (config.numWorkers),
    maxPages: /** @type {number} */ (config.maxPages),
    targetPages: /** @type {string | undefined} */ (config.targetPages),
    dpi: /** @type {number} */ (config.dpi),
    preserveVerySmallText: /** @type {boolean} */ (config.preserveVerySmallText),
    password: /** @type {string | undefined} */ (config.password),
    tessdataPath: /** @type {string | undefined} */ (config.tessdataPath),
    // Search needs word boxes; parse ignores them but shares the cached pages.
    emitWordBoxes: true,
    quiet: true,
  };
}
/**
 * Uses native text first, then Apple Vision on macOS, with LiteParse OCR as the auto fallback.
 * @param {Record<string, unknown>} request
 * @param {typeof import("@llamaindex/liteparse")} liteparse
 * @param {string} inputPath document or its PDF conversion
 * @param {Partial<import("@llamaindex/liteparse").LiteParseConfig>} config
 */
async function parseWithConfiguredOcr(request, liteparse, inputPath, config) {
  const wireConfig = /** @type {Record<string, unknown>} */ (request.config);
  const stagingDir = /** @type {string} */ (request.stagingDir);
  const engine = /** @type {"auto" | "vision" | "tesseract"} */ (wireConfig.ocrEngine ?? "auto");

  if (!config.ocrEnabled || config.ocrServerUrl || engine === "tesseract") {
    return recoverParseText(await new liteparse.LiteParse(config).parse(inputPath));
  }
  if (engine === "vision" && process.platform !== "darwin") {
    throw new VisionOcrError("Apple Vision OCR is available only on macOS.");
  }

  const fastParser = new liteparse.LiteParse({
    ...config,
    ocrEnabled: false,
    includeComplexity: true,
  });
  const fastResult = recoverParseText(await fastParser.parse(inputPath));
  const ocrPages = fastResult.pages.filter((page) => {
    const stats = page.complexity;
    return (
      page.textItems.length === 0 ||
      stats?.hasSubstantialImages ||
      (stats?.fullPageImage && stats.needsOcr) ||
      stats?.reasons.includes("vector-text") ||
      stats?.reasons.includes("annotation-text")
    );
  });
  if (ocrPages.length === 0) return fastResult;

  if (process.platform === "darwin") {
    const renderParser = new liteparse.LiteParse({
      dpi: config.dpi,
      password: config.password,
      quiet: true,
    });
    try {
      return await applyVisionOcr({
        parser: renderParser,
        inputPath,
        parseResult: fastResult,
        pages: ocrPages,
        stagingDir,
        ocrLanguage: config.ocrLanguage,
        numWorkers: /** @type {number} */ (wireConfig.numWorkers),
      });
    } catch (error) {
      if (engine === "vision") throw error;
    }
  }

  return recoverParseText(await new liteparse.LiteParse(config).parse(inputPath));
}

/**
 * Counts the document's pages by probing single pages: exponential search
 * past the last known page, then binary search. Each probe parses one page
 * without OCR, so this costs milliseconds even for long documents.
 * @param {typeof import("@llamaindex/liteparse")} liteparse
 * @param {string} inputPath
 * @param {string | undefined} password
 * @param {number} lastKnownPage a page number known to exist, or 0
 */
async function countPages(liteparse, inputPath, password, lastKnownPage) {
  /** @param {number} pageNum */
  const exists = async (pageNum) =>
    (
      await new liteparse.LiteParse({
        quiet: true,
        ocrEnabled: false,
        maxPages: 1,
        targetPages: String(pageNum),
        password,
      }).parse(inputPath)
    ).pages.some((page) => page.pageNum === pageNum);
  let low = lastKnownPage;
  let high = Math.min(MAX_PAGE_NUMBER, Math.max(1, low * 2));
  while (high > low && (await exists(high))) {
    low = high;
    high = Math.min(MAX_PAGE_NUMBER, high * 2);
  }
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (await exists(middle)) low = middle;
    else high = middle;
  }
  return low;
}

/**
 * Converts Office documents, parses with the configured OCR, and counts the
 * document's pages. `totalPages` is null when counting fails.
 * @param {Record<string, unknown>} request
 * @param {typeof import("@llamaindex/liteparse")} liteparse
 */
async function parseDocument(request, liteparse) {
  const config = liteParseConfig(request);
  const sourceInputPath = /** @type {string} */ (request.inputPath);
  const inputPath = await convertOfficeToPdf(
    sourceInputPath,
    /** @type {string} */ (request.stagingDir),
  );
  if (inputPath !== sourceInputPath) config.password = undefined;
  const parseResult = await parseWithConfiguredOcr(request, liteparse, inputPath, config);
  let lastKnownPage = 0;
  for (const page of parseResult.pages) lastKnownPage = Math.max(lastKnownPage, page.pageNum);
  const parsed = parseResult.pages.length;
  // A short parse from page 1 with no gaps ended at the last page.
  const totalPages =
    !config.targetPages &&
    parsed === lastKnownPage &&
    parsed < /** @type {number} */ (config.maxPages)
      ? parsed
      : await countPages(liteparse, inputPath, config.password, lastKnownPage).catch(() => null);
  return { parseResult, totalPages };
}

/** @param {Record<string, unknown>} request @param {typeof import("@llamaindex/liteparse")} liteparse */
async function runParse(request, liteparse) {
  const stagingDir = /** @type {string} */ (request.stagingDir);
  const outputPath = /** @type {string} */ (request.outputPath);
  await requireAbsent(outputPath, "Parse output");
  const partialPath = join(stagingDir, `${basename(outputPath)}.partial`);
  const { pages, totalPages, cached } = await loadDocumentPages(request, liteparse);
  const outputFormat = /** @type {{outputFormat: "text" | "json"}} */ (request.config).outputFormat;
  const metadata = await writeParseOutputFile(
    outputFormat === "json"
      ? { pages, text: pages.map((page) => page.text).join("\n\n") }
      : { pages },
    outputFormat,
    partialPath,
    outputPath,
    PARSED_ARTIFACT_MAX_BYTES,
  );
  const pageNumbers = [];
  const emptyPages = [];
  for (const { pageNum, text } of pages) {
    pageNumbers.push(pageNum);
    if (!text.trim()) emptyPages.push(pageNum);
  }
  await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  return {
    pageCount: metadata.pageCount,
    pageNumbers: pageNumbers.sort((a, b) => a - b),
    totalPages,
    emptyPages: emptyPages.sort((a, b) => a - b),
    outputBytes: metadata.bytes,
    outputPath,
    cached,
  };
}

/**
 * Loads document pages from the private page cache, or parses (with OCR) and
 * caches them. Parse and search share entries. Password-protected documents
 * are never cached.
 * @param {Record<string, unknown>} request
 * @param {typeof import("@llamaindex/liteparse")} liteparse
 */
async function loadDocumentPages(request, liteparse) {
  const inputPath = /** @type {string} */ (request.inputPath);
  const config = /** @type {Record<string, unknown>} */ (request.config);
  const cacheKey = () =>
    config.password !== undefined
      ? undefined
      : pageCacheKey(inputPath, config).catch(() => undefined);
  const key = await cacheKey();
  if (key) {
    const cached = await readPageCache(key);
    if (cached !== undefined) {
      try {
        const entry = /** @type {Record<string, unknown>} */ (cached);
        const totalPages = entry.totalPages;
        if (totalPages !== null && !Number.isInteger(totalPages))
          throw new Error("Cached totalPages is invalid.");
        return {
          pages: projectDocumentPages(entry.pages),
          totalPages: /** @type {number | null} */ (totalPages),
          cached: true,
        };
      } catch {
        // A malformed entry is replaced below.
      }
    }
  }
  const { parseResult, totalPages } = await parseDocument(request, liteparse);
  const pages = projectDocumentPages(parseResult.pages);
  // Skip caching when the file changed while it was being parsed.
  if (key && key === (await cacheKey())) await writePageCache(key, { totalPages, pages });
  return { pages, totalPages, cached: false };
}

/** @param {Record<string, unknown>} request @param {typeof import("@llamaindex/liteparse")} liteparse */
async function runSearch(request, liteparse) {
  const stagingDir = /** @type {string} */ (request.stagingDir);
  try {
    const queries = /** @type {string[]} */ (request.queries);
    const options = {
      match: /** @type {import("./search-match.mjs").SearchMatchMode} */ (request.match),
      caseSensitive: /** @type {boolean} */ (request.caseSensitive),
      fuzzy: /** @type {boolean} */ (request.fuzzy),
      window: /** @type {{offset: number, limit: number} | undefined} */ (request.window),
    };
    for (const query of queries) compileSearchQuery(query, options);
    const { pages, totalPages, cached } = await loadDocumentPages(request, liteparse);
    pages.sort((a, b) => a.pageNum - b.pageNum);
    return {
      pageCount: pages.length,
      pageNumbers: pages.map((page) => page.pageNum),
      totalPages,
      ...searchPages(pages, queries, options),
      cached,
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

/** @param {Record<string, unknown>} request @param {typeof import("@llamaindex/liteparse")} liteparse */
async function runScreenshot(request, liteparse) {
  const stagingDir = /** @type {string} */ (request.stagingDir);
  const outputDir = /** @type {string} */ (request.outputDir);
  await requireAbsent(outputDir, "Screenshot output directory");
  const partialDir = join(stagingDir, "screenshots.partial");
  await mkdir(partialDir);
  const sourceInputPath = /** @type {string} */ (request.inputPath);
  const password = /** @type {string | undefined} */ (request.password);
  const inputPath = await convertOfficeToPdf(sourceInputPath, stagingDir);
  const parser = new liteparse.LiteParse({
    dpi: /** @type {number} */ (request.dpi),
    password: inputPath === sourceInputPath ? password : undefined,
    quiet: true,
  });
  /** @type {Array<{pageNum: number, width: number, height: number, outputPath: string, bytes: number}>} */
  const screenshots = [];
  let totalBytes = 0;

  for (const requestedPage of /** @type {number[]} */ (request.pages)) {
    const rendered = await parser.screenshot(inputPath, [requestedPage]);
    if (rendered.length !== 1 || rendered[0].pageNum !== requestedPage) {
      throw new Error(
        `Screenshot generation returned an unexpected result for page ${requestedPage}.`,
      );
    }
    const screenshot = rendered[0];
    if (
      !Buffer.isBuffer(screenshot.imageBuffer) ||
      !screenshot.imageBuffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      throw new Error(`Screenshot page ${requestedPage} did not return a PNG buffer.`);
    if (!Number.isFinite(screenshot.width) || !Number.isFinite(screenshot.height))
      throw new Error(`Screenshot page ${requestedPage} returned invalid dimensions.`);
    const bytes = screenshot.imageBuffer.byteLength;
    if (bytes > SCREENSHOT_FILE_MAX_BYTES)
      throw new Error(
        `Screenshot page ${requestedPage} exceeds the ${SCREENSHOT_FILE_MAX_BYTES}-byte file limit.`,
      );
    if (totalBytes + bytes > SCREENSHOT_JOB_MAX_BYTES)
      throw new Error(
        `Screenshot job exceeds the ${SCREENSHOT_JOB_MAX_BYTES}-byte aggregate limit.`,
      );
    totalBytes += bytes;
    const filename = `page_${requestedPage}.png`;
    const partialPath = join(partialDir, `${filename}.partial`);
    const temporaryPath = join(partialDir, filename);
    await writeFile(partialPath, screenshot.imageBuffer, { flag: "wx" });
    const fileStats = await stat(partialPath);
    if (fileStats.size !== bytes)
      throw new Error(`Screenshot page ${requestedPage} was not written completely.`);
    await rename(partialPath, temporaryPath);
    screenshots.push({
      pageNum: requestedPage,
      width: screenshot.width,
      height: screenshot.height,
      outputPath: join(outputDir, filename),
      bytes,
    });
  }

  await rename(partialDir, outputDir);
  await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  return { screenshotDir: outputDir, screenshots, totalBytes };
}

/** @param {Record<string, unknown>} request */
async function runOperation(request) {
  const inputStats = await stat(/** @type {string} */ (request.inputPath));
  if (!inputStats.isFile()) throw new Error("Worker input path is not a regular file.");
  const liteparse = await loadLiteParse();
  if (request.operation === "parse") return runParse(request, liteparse);
  if (request.operation === "search") return runSearch(request, liteparse);
  return runScreenshot(request, liteparse);
}

/** @param {unknown} error @param {Record<string, unknown>} request */
function operationErrorMessage(error, request) {
  let message =
    (error instanceof Error ? error.message : String(error)) || "Native document operation failed.";
  const password =
    request.operation === "screenshot"
      ? request.password
      : /** @type {Record<string, unknown>} */ (request.config).password;
  if (typeof password === "string" && password !== "") {
    const escaped = JSON.stringify(password).slice(1, -1);
    message = message.replaceAll(password, "[redacted]");
    if (escaped !== password) message = message.replaceAll(escaped, "[redacted]");
  }
  return message.slice(0, 16 * 1024);
}

const requestStream = createReadStream("", { fd: 3, autoClose: false });
const responseStream = createWriteStream("", { fd: 4, autoClose: false });
let request;
try {
  request = /** @type {Record<string, unknown>} */ (
    validateWorkerRequest(await readSingleFrame(requestStream, REQUEST_MAX_BYTES, "Request"))
  );
} catch (error) {
  process.stderr.write(
    `Invalid native worker request: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}

if (request) {
  let response;
  let ownsStaging = false;
  try {
    const owner = await readFile(
      join(/** @type {string} */ (request.stagingDir), ".native-job-owner"),
      "utf8",
    );
    if (owner !== request.jobId) throw new Error("Native job staging ownership marker mismatch.");
    ownsStaging = true;
    const result = await runOperation(request);
    response = {
      version: PROTOCOL_VERSION,
      operation: request.operation,
      jobId: request.jobId,
      ok: true,
      result,
    };
  } catch (error) {
    if (ownsStaging) {
      await rm(/** @type {string} */ (request.stagingDir), { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    response = {
      version: PROTOCOL_VERSION,
      operation: request.operation,
      jobId: request.jobId,
      ok: false,
      error: {
        kind: "ordinary",
        message: operationErrorMessage(error, request),
      },
    };
  }
  try {
    await writeSingleFrame(responseStream, response, RESPONSE_MAX_BYTES, "Response");
  } catch (error) {
    process.stderr.write(
      `Failed to write native worker response: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
