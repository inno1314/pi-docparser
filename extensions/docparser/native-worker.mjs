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
import { openPageCache } from "./page-cache.mjs";
import { inReadingOrder } from "./reading-order.mjs";
import {
  projectDocumentPages,
  recoverDocumentPages,
  writeParseOutputFile,
} from "./parse-output.mjs";
import { compileSearchQuery, searchPages } from "./search-match.mjs";
import { convertOfficeToPdf } from "./office-conversion.mjs";
import { applyVisionOcr, VisionOcrError } from "./vision-ocr.mjs";

const PARSED_ARTIFACT_MAX_BYTES = 256 * 1024 * 1024;
const SCREENSHOT_FILE_MAX_BYTES = 25 * 1024 * 1024;
const SCREENSHOT_JOB_MAX_BYTES = 64 * 1024 * 1024;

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
    ocrBackend: "tesseract",
    // Exact and regex searches need the original characters. Other modes fold
    // punctuation themselves, with an offset map back to the original boxes.
    normalizePunctuation: false,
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
    return new liteparse.LiteParse(config).parse(inputPath);
  }
  if (engine === "vision" && process.platform !== "darwin") {
    throw new VisionOcrError("Apple Vision OCR is available only on macOS.");
  }

  const fastParser = new liteparse.LiteParse({
    ...config,
    ocrEnabled: false,
    includeComplexity: true,
  });
  const fastResult = await fastParser.parse(inputPath);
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
      await applyVisionOcr({
        parser: renderParser,
        inputPath,
        pages: ocrPages,
        stagingDir,
        ocrLanguage: config.ocrLanguage,
        numWorkers: /** @type {number} */ (wireConfig.numWorkers),
      });
      return fastResult;
    } catch (error) {
      if (engine === "vision") throw error;
    }
  }

  return new liteparse.LiteParse(config).parse(inputPath);
}

/**
 * Convert once and extract missing pages in one batch. LiteParse reports the
 * source page count before filtering, including out-of-range selections.
 * @param {Record<string, unknown>} request
 * @param {number[] | undefined} missing
 */
async function parseDocument(request, missing) {
  const liteparse = await loadLiteParse();
  const config = liteParseConfig(request);
  if (missing) {
    config.targetPages = missing.join(",");
    config.maxPages = missing.length;
  }
  const sourceInputPath = /** @type {string} */ (request.inputPath);
  const inputPath = await convertOfficeToPdf(
    sourceInputPath,
    /** @type {string} */ (request.stagingDir),
  );
  if (inputPath !== sourceInputPath) config.password = undefined;
  const { pages, totalPages } = await parseWithConfiguredOcr(request, liteparse, inputPath, config);
  return { pages: projectDocumentPages(pages), totalPages: totalPages ?? null };
}

/** @param {Record<string, unknown>} request */
async function runParse(request) {
  const stagingDir = /** @type {string} */ (request.stagingDir);
  const outputPath = /** @type {string} */ (request.outputPath);
  await requireAbsent(outputPath, "Parse output");
  const partialPath = join(stagingDir, `${basename(outputPath)}.partial`);
  const { pages, totalPages, cached } = await loadDocumentPages(request);
  // Repair native encoding before interleaving those items with OCR. Cached
  // projections keep the original prefix intact for subsequent selections.
  for (let i = 0; i < pages.length; i++) pages[i] = inReadingOrder(pages[i]);
  const outputFormat = /** @type {{outputFormat: "text" | "json"}} */ (request.config).outputFormat;
  const metadata = await writeParseOutputFile(
    { pages },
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
    pageNumbers,
    totalPages,
    emptyPages,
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
 */
async function loadDocumentPages(request) {
  const inputPath = /** @type {string} */ (request.inputPath);
  const config = /** @type {Record<string, unknown>} */ (request.config);
  const cache = await openPageCache(
    inputPath,
    config,
    request.operation === "parse" && config.outputFormat === "text",
  );
  try {
    const total = cache?.totalPages ?? null;
    /** @type {import("./parse-output.mjs").DocumentPage[]} */
    const reused = [];
    /** @type {number[]} */
    const missing = [];
    // A cached page count or a previous partial extraction can identify holes.
    if (cache?.hasEntries) {
      const selected = /** @type {string | undefined} */ (config.targetPages)?.split(",");
      const count =
        selected?.length ?? Math.min(/** @type {number} */ (config.maxPages), total ?? Infinity);
      for (let i = 0; i < count; i++) {
        const number = selected ? Number(selected[i]) : i + 1;
        if (total !== null && number > total) break;
        const page = cache.read(number);
        if (page) reused.push(page);
        else missing.push(number);
      }
    }

    const cached = !!cache?.hasEntries && missing.length === 0;
    const fresh = cached
      ? { pages: [], totalPages: total }
      : await parseDocument(request, reused.length || total !== null ? missing : undefined);
    const combined =
      reused.length && fresh.pages.length
        ? reused.concat(fresh.pages)
        : reused.length
          ? reused
          : fresh.pages;
    if (fresh.pages.length) combined.sort((a, b) => a.pageNum - b.pageNum);
    const { pages, legacy } = recoverDocumentPages(combined, cache?.legacy);
    if (cache && !(await cache.unchanged())) {
      // Never mix pages from two revisions or publish under the previous identity.
      if (cached || reused.length || total !== null || cache.legacy)
        throw new Error("The document changed while loading cached pages. Retry the request.");
    } else {
      cache?.write(fresh.pages, fresh.totalPages, legacy);
    }
    return { pages, totalPages: fresh.totalPages, cached };
  } finally {
    cache?.close();
  }
}

/** @param {Record<string, unknown>} request */
async function runSearch(request) {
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
    const { pages, totalPages, cached } = await loadDocumentPages(request);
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
  if (request.operation === "parse") return runParse(request);
  if (request.operation === "search") return runSearch(request);
  return runScreenshot(request, await loadLiteParse());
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
