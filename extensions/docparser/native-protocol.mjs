// @ts-check

import { isAbsolute, relative } from "node:path";

export const PROTOCOL_VERSION = 3;
export const REQUEST_MAX_BYTES = 64 * 1024;
export const RESPONSE_MAX_BYTES = 1024 * 1024;

const MAX_PAGE_NUMBER = 2 ** 32 - 1;
const OPERATIONS = new Set(["parse", "search", "screenshot"]);
const SEARCH_MATCH_MODES = new Set(["glob", "substring", "exact", "regex"]);

export class ProtocolValidationError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "ProtocolValidationError";
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {Record<string, unknown>} value @param {string[]} required @param {string[]} optional @param {string} label */
function assertKeys(value, required, optional, label) {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key))
      throw new ProtocolValidationError(`${label} contains unknown field: ${key}`);
  }
  for (const key of required) {
    if (!(key in value)) throw new ProtocolValidationError(`${label} is missing field: ${key}`);
  }
}

/** @param {unknown} value @param {string} label */
function assertString(value, label) {
  if (typeof value !== "string") throw new ProtocolValidationError(`${label} must be a string.`);
  return value;
}

/** @param {unknown} value @param {string} label */
function assertNonemptyString(value, label) {
  const text = assertString(value, label);
  if (!text) throw new ProtocolValidationError(`${label} must not be empty.`);
  return text;
}

/** @param {unknown} value @param {string} label */
function assertBoolean(value, label) {
  if (typeof value !== "boolean") throw new ProtocolValidationError(`${label} must be a boolean.`);
  return value;
}

/** @param {unknown} value @param {string} label @param {number} minimum @param {number} maximum */
function assertInteger(value, label, minimum, maximum) {
  if (
    !Number.isInteger(value) ||
    /** @type {number} */ (value) < minimum ||
    /** @type {number} */ (value) > maximum
  ) {
    throw new ProtocolValidationError(
      `${label} must be an integer between ${minimum} and ${maximum}.`,
    );
  }
  return /** @type {number} */ (value);
}

/** @param {unknown} value @param {string} label */
function assertFinite(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ProtocolValidationError(`${label} must be finite.`);
  }
  return value;
}

/** @param {unknown} value @param {string} label */
function assertAbsolutePath(value, label) {
  const path = assertNonemptyString(value, label);
  if (!isAbsolute(path)) throw new ProtocolValidationError(`${label} must be absolute.`);
  return path;
}

/** @param {string} child @param {string} parent */
function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** @param {unknown} value */
function validateConfig(value) {
  if (!isRecord(value)) throw new ProtocolValidationError("request.config must be an object.");
  const required = [
    "outputFormat",
    "ocrEnabled",
    "numWorkers",
    "maxPages",
    "dpi",
    "preserveVerySmallText",
    "quiet",
  ];
  const optional = [
    "ocrEngine",
    "ocrLanguage",
    "ocrServerUrl",
    "targetPages",
    "password",
    "tessdataPath",
  ];
  assertKeys(value, required, optional, "request.config");
  if (value.outputFormat !== "text" && value.outputFormat !== "json") {
    throw new ProtocolValidationError("request.config.outputFormat must be text or json.");
  }
  assertBoolean(value.ocrEnabled, "request.config.ocrEnabled");
  if (
    "ocrEngine" in value &&
    value.ocrEngine !== "auto" &&
    value.ocrEngine !== "vision" &&
    value.ocrEngine !== "tesseract"
  ) {
    throw new ProtocolValidationError(
      "request.config.ocrEngine must be auto, vision, or tesseract.",
    );
  }
  assertInteger(value.numWorkers, "request.config.numWorkers", 1, 8);
  const maxPages = assertInteger(value.maxPages, "request.config.maxPages", 1, 1000);
  assertInteger(value.dpi, "request.config.dpi", 72, 300);
  assertBoolean(value.preserveVerySmallText, "request.config.preserveVerySmallText");
  if (value.quiet !== true) throw new ProtocolValidationError("request.config.quiet must be true.");
  for (const key of optional) {
    if (key in value) assertString(value[key], `request.config.${key}`);
  }
  if (typeof value.targetPages === "string") {
    if (Buffer.byteLength(value.targetPages, "utf8") > 16 * 1024)
      throw new ProtocolValidationError("request.config.targetPages exceeds its UTF-8 byte limit.");
    // The host expands ranges, sorts and deduplicates before creating the LiteParse config.
    const tokens = value.targetPages.split(",");
    if (tokens.length > maxPages)
      throw new ProtocolValidationError("request.config.targetPages exceeds maxPages.");
    let previous = 0;
    for (const token of tokens) {
      const page = Number(token);
      if (
        !Number.isInteger(page) ||
        page <= previous ||
        page > MAX_PAGE_NUMBER ||
        String(page) !== token
      ) {
        throw new ProtocolValidationError(
          "request.config.targetPages must be an ascending comma-separated list of distinct page numbers.",
        );
      }
      previous = page;
    }
  }
}

/** Strictly validates and returns a worker request. @param {unknown} value */
export function validateWorkerRequest(value) {
  if (!isRecord(value)) throw new ProtocolValidationError("Request must be an object.");
  if (value.version !== PROTOCOL_VERSION)
    throw new ProtocolValidationError("Unsupported protocol version.");
  const operation = assertNonemptyString(value.operation, "request.operation");
  if (!OPERATIONS.has(operation)) throw new ProtocolValidationError("Unsupported operation.");
  assertNonemptyString(value.jobId, "request.jobId");
  const inputPath = assertAbsolutePath(value.inputPath, "request.inputPath");
  const stagingDir = assertAbsolutePath(value.stagingDir, "request.stagingDir");
  if (inputPath === stagingDir)
    throw new ProtocolValidationError("Staging path must not equal the input path.");

  if (operation === "parse") {
    assertKeys(
      value,
      ["version", "operation", "jobId", "inputPath", "stagingDir", "outputPath", "config"],
      [],
      "parse request",
    );
    const outputPath = assertAbsolutePath(value.outputPath, "request.outputPath");
    if (isInside(outputPath, stagingDir))
      throw new ProtocolValidationError("Published output must be outside staging.");
    validateConfig(value.config);
  } else if (operation === "search") {
    assertKeys(
      value,
      [
        "version",
        "operation",
        "jobId",
        "inputPath",
        "stagingDir",
        "queries",
        "match",
        "caseSensitive",
        "fuzzy",
        "config",
      ],
      ["window"],
      "search request",
    );
    if (!Array.isArray(value.queries) || value.queries.length < 1 || value.queries.length > 20) {
      throw new ProtocolValidationError("request.queries must contain between 1 and 20 queries.");
    }
    value.queries.forEach((/** @type {unknown} */ query, /** @type {number} */ index) => {
      const text = assertNonemptyString(query, `request.queries[${index}]`);
      if (!text.trim() || Buffer.byteLength(text, "utf8") > 1024) {
        throw new ProtocolValidationError(
          `request.queries[${index}] is blank or exceeds its UTF-8 byte limit.`,
        );
      }
    });
    if (!SEARCH_MATCH_MODES.has(/** @type {string} */ (value.match))) {
      throw new ProtocolValidationError("request.match must be glob, substring, exact, or regex.");
    }
    assertBoolean(value.caseSensitive, "request.caseSensitive");
    assertBoolean(value.fuzzy, "request.fuzzy");
    if (value.fuzzy && value.match !== "glob") {
      throw new ProtocolValidationError("request.fuzzy requires glob matching.");
    }
    if ("window" in value) {
      if (!isRecord(value.window))
        throw new ProtocolValidationError("request.window must be an object.");
      assertKeys(value.window, ["offset", "limit"], [], "request.window");
      assertInteger(value.window.limit, "request.window.limit", 1, 200);
      if (
        !Number.isSafeInteger(value.window.offset) ||
        /** @type {number} */ (value.window.offset) < 0
      ) {
        throw new ProtocolValidationError(
          "request.window.offset must be a non-negative safe integer.",
        );
      }
    }
    validateConfig(value.config);
  } else {
    assertKeys(
      value,
      ["version", "operation", "jobId", "inputPath", "stagingDir", "outputDir", "pages", "dpi"],
      ["password"],
      "screenshot request",
    );
    const outputDir = assertAbsolutePath(value.outputDir, "request.outputDir");
    if (isInside(outputDir, stagingDir))
      throw new ProtocolValidationError("Published screenshot directory must be outside staging.");
    if (!Array.isArray(value.pages) || value.pages.length < 1 || value.pages.length > 4) {
      throw new ProtocolValidationError("request.pages must contain between one and four pages.");
    }
    const seen = new Set();
    for (const page of value.pages) {
      const parsed = assertInteger(page, "request.pages entry", 1, MAX_PAGE_NUMBER);
      if (seen.has(parsed))
        throw new ProtocolValidationError("request.pages must not contain duplicates.");
      seen.add(parsed);
    }
    assertInteger(value.dpi, "request.dpi", 72, 300);
    if ("password" in value) assertString(value.password, "request.password");
  }

  return value;
}

/** @param {unknown} value @param {string} label */
function assertRect(value, label) {
  if (!isRecord(value)) throw new ProtocolValidationError(`${label} must be an object.`);
  assertKeys(value, ["x", "y", "width", "height"], [], label);
  for (const key of ["x", "y", "width", "height"]) assertFinite(value[key], `${label}.${key}`);
}

/** @param {unknown} value @param {string} label @param {number} maximum @param {Set<number>} [processed] */
function assertPageList(value, label, maximum, processed) {
  if (!Array.isArray(value) || value.length > maximum)
    throw new ProtocolValidationError(`${label} is invalid.`);
  let previous = 0;
  for (const entry of value) {
    const page = assertInteger(entry, `${label} entry`, 1, MAX_PAGE_NUMBER);
    if (page <= previous || (processed && !processed.has(page)))
      throw new ProtocolValidationError(`${label} must contain distinct processed pages in order.`);
    previous = page;
  }
  return /** @type {number[]} */ (value);
}

/** @param {Record<string, unknown>} hit @param {string} label @param {number} queryCount */
function validateHit(hit, label, queryCount) {
  assertKeys(
    hit,
    ["query", "pageNum", "text", "before", "after", "x", "y", "width", "height", "source"],
    ["rects", "confidence", "approximate", "fuzzy"],
    label,
  );
  assertInteger(hit.query, `${label}.query`, 0, queryCount - 1);
  assertInteger(hit.pageNum, `${label}.pageNum`, 1, MAX_PAGE_NUMBER);
  for (const key of ["text", "before", "after"]) assertString(hit[key], `${label}.${key}`);
  for (const key of ["x", "y", "width", "height"]) assertFinite(hit[key], `${label}.${key}`);
  if (hit.source !== "text" && hit.source !== "ocr")
    throw new ProtocolValidationError(`${label}.source must be text or ocr.`);
  if ("rects" in hit) {
    if (!Array.isArray(hit.rects) || hit.rects.length < 2 || hit.rects.length > 8)
      throw new ProtocolValidationError(`${label}.rects is invalid.`);
    hit.rects.forEach((/** @type {unknown} */ rect, /** @type {number} */ index) =>
      assertRect(rect, `${label}.rects[${index}]`),
    );
  }
  if ("confidence" in hit) assertFinite(hit.confidence, `${label}.confidence`);
  for (const key of ["approximate", "fuzzy"])
    if (key in hit && hit[key] !== true)
      throw new ProtocolValidationError(`${label}.${key} must be true when present.`);
}

/** @param {Record<string, unknown>} result @param {Record<string, unknown>} request @param {string} label */
function validateCoverage(result, request, label) {
  const config = /** @type {{ maxPages: number, targetPages?: string }} */ (request.config);
  const count = assertInteger(result.pageCount, `${label}.pageCount`, 0, config.maxPages);
  const pageNumbers = assertPageList(result.pageNumbers, `${label}.pageNumbers`, count);
  if (pageNumbers.length !== count)
    throw new ProtocolValidationError(`${label}.pageNumbers does not match pageCount.`);
  if (result.totalPages !== null) {
    assertInteger(
      result.totalPages,
      `${label}.totalPages`,
      pageNumbers.at(-1) ?? 0,
      MAX_PAGE_NUMBER,
    );
  }
  if (config.targetPages) {
    const selected = new Set(config.targetPages.split(",").map(Number));
    if (pageNumbers.some((page) => !selected.has(page)))
      throw new ProtocolValidationError(`${label}.pageNumbers contains an unrequested page.`);
  }
  const processed = new Set(pageNumbers);
  assertPageList(result.emptyPages, `${label}.emptyPages`, count, processed);
  assertBoolean(result.cached, `${label}.cached`);
  return processed;
}

/** Strictly validates a response and matches it to a request. @param {unknown} value @param {Record<string, unknown>} request */
export function validateWorkerResponse(value, request) {
  if (!isRecord(value)) throw new ProtocolValidationError("Response must be an object.");
  assertKeys(
    value,
    ["version", "operation", "jobId", "ok", value.ok === true ? "result" : "error"],
    [],
    "response",
  );
  if (value.version !== PROTOCOL_VERSION)
    throw new ProtocolValidationError("Response protocol version mismatch.");
  if (value.operation !== request.operation)
    throw new ProtocolValidationError("Response operation mismatch.");
  if (value.jobId !== request.jobId) throw new ProtocolValidationError("Response job id mismatch.");
  assertBoolean(value.ok, "response.ok");

  if (value.ok === false) {
    if (!isRecord(value.error))
      throw new ProtocolValidationError("response.error must be an object.");
    assertKeys(value.error, ["kind", "message"], [], "response.error");
    if (value.error.kind !== "ordinary")
      throw new ProtocolValidationError("response.error.kind must be ordinary.");
    assertNonemptyString(value.error.message, "response.error.message");
    return value;
  }

  if (!isRecord(value.result))
    throw new ProtocolValidationError("response.result must be an object.");
  const result = value.result;
  if (request.operation === "parse") {
    assertKeys(
      result,
      [
        "pageCount",
        "pageNumbers",
        "totalPages",
        "emptyPages",
        "outputBytes",
        "outputPath",
        "cached",
      ],
      [],
      "parse result",
    );
    validateCoverage(result, request, "parse result");
    assertInteger(result.outputBytes, "parse result.outputBytes", 0, 256 * 1024 * 1024);
    if (result.outputPath !== request.outputPath)
      throw new ProtocolValidationError("Parse output path mismatch.");
  } else if (request.operation === "search") {
    assertKeys(
      result,
      [
        "pageCount",
        "pageNumbers",
        "totalPages",
        "queries",
        "hits",
        "pages",
        "emptyPages",
        "ocrPages",
        "cached",
      ],
      [],
      "search result",
    );
    const processed = validateCoverage(result, request, "search result");
    const limit = /** @type {{limit: number} | undefined} */ (request.window)?.limit ?? 0;
    const queryCount = /** @type {unknown[]} */ (request.queries).length;
    if (!Array.isArray(result.queries) || result.queries.length !== queryCount)
      throw new ProtocolValidationError("search result.queries does not match the request.");
    result.queries.forEach((/** @type {unknown} */ summary, /** @type {number} */ index) => {
      const label = `search result.queries[${index}]`;
      if (!isRecord(summary)) throw new ProtocolValidationError(`${label} must be an object.`);
      assertKeys(summary, ["total", "pages"], [], label);
      const total = assertInteger(summary.total, `${label}.total`, 0, Number.MAX_SAFE_INTEGER);
      const pages = assertPageList(
        summary.pages,
        `${label}.pages`,
        Math.min(total, processed.size),
        processed,
      );
      if (total > 0 && pages.length === 0)
        throw new ProtocolValidationError(`${label}.pages is missing matching pages.`);
    });
    if (!Array.isArray(result.hits) || result.hits.length > limit)
      throw new ProtocolValidationError("search result.hits is invalid.");
    /** @type {Set<number>} */
    const hitPages = new Set();
    result.hits.forEach((/** @type {unknown} */ hit, /** @type {number} */ index) => {
      if (!isRecord(hit))
        throw new ProtocolValidationError(`search result.hits[${index}] must be an object.`);
      validateHit(hit, `search result.hits[${index}]`, queryCount);
      const page = /** @type {number} */ (hit.pageNum);
      if (!processed.has(page))
        throw new ProtocolValidationError("search result.hits contains an unprocessed page.");
      hitPages.add(page);
    });
    if (!Array.isArray(result.pages) || result.pages.length !== hitPages.size)
      throw new ProtocolValidationError("search result.pages does not match the hits.");
    result.pages.forEach((/** @type {unknown} */ page, /** @type {number} */ index) => {
      const label = `search result.pages[${index}]`;
      if (!isRecord(page)) throw new ProtocolValidationError(`${label} must be an object.`);
      assertKeys(page, ["pageNum", "width", "height"], [], label);
      const pageNum = assertInteger(page.pageNum, `${label}.pageNum`, 1, MAX_PAGE_NUMBER);
      if (!hitPages.delete(pageNum))
        throw new ProtocolValidationError(`${label}.pageNum does not match a hit page.`);
      assertFinite(page.width, `${label}.width`);
      assertFinite(page.height, `${label}.height`);
    });
    assertPageList(result.ocrPages, "search result.ocrPages", processed.size, processed);
  } else {
    assertKeys(result, ["screenshotDir", "screenshots", "totalBytes"], [], "screenshot result");
    if (result.screenshotDir !== request.outputDir)
      throw new ProtocolValidationError("Screenshot output directory mismatch.");
    if (!Array.isArray(result.screenshots) || result.screenshots.length > 4)
      throw new ProtocolValidationError("screenshot result.screenshots is invalid.");
    if (result.screenshots.length !== /** @type {unknown[]} */ (request.pages).length) {
      throw new ProtocolValidationError("Screenshot result count does not match the request.");
    }
    let screenshotBytes = 0;
    const screenshotPages = new Set();
    result.screenshots.forEach((/** @type {unknown} */ item, /** @type {number} */ index) => {
      if (!isRecord(item))
        throw new ProtocolValidationError(
          `screenshot result.screenshots[${index}] must be an object.`,
        );
      assertKeys(
        item,
        ["pageNum", "width", "height", "outputPath", "bytes"],
        [],
        `screenshot result.screenshots[${index}]`,
      );
      assertInteger(item.pageNum, "screenshot pageNum", 1, MAX_PAGE_NUMBER);
      if (
        !(/** @type {number[]} */ (request.pages).includes(/** @type {number} */ (item.pageNum))) ||
        screenshotPages.has(item.pageNum)
      ) {
        throw new ProtocolValidationError("Screenshot result pages do not match the request.");
      }
      screenshotPages.add(item.pageNum);
      assertFinite(item.width, "screenshot width");
      assertFinite(item.height, "screenshot height");
      assertAbsolutePath(item.outputPath, "screenshot outputPath");
      if (
        !isInside(
          /** @type {string} */ (item.outputPath),
          /** @type {string} */ (result.screenshotDir),
        )
      ) {
        throw new ProtocolValidationError(
          "Screenshot output path is outside the published directory.",
        );
      }
      screenshotBytes += assertInteger(item.bytes, "screenshot bytes", 0, 25 * 1024 * 1024);
    });
    assertInteger(result.totalBytes, "screenshot result.totalBytes", 0, 64 * 1024 * 1024);
    if (result.totalBytes !== screenshotBytes)
      throw new ProtocolValidationError("Screenshot byte total mismatch.");
  }
  return value;
}

/** @param {unknown} value @param {number} maximum @param {string} label */
export function encodeFrame(value, maximum, label) {
  let payload;
  try {
    payload = Buffer.from(JSON.stringify(value), "utf8");
  } catch (error) {
    throw new ProtocolValidationError(
      `${label} is not JSON serializable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (payload.byteLength > maximum)
    throw new ProtocolValidationError(`${label} exceeds the ${maximum}-byte frame limit.`);
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.byteLength, 0);
  return Buffer.concat([header, payload]);
}

/** Reads exactly one framed JSON value and rejects trailing bytes. @param {NodeJS.ReadableStream & AsyncIterable<unknown>} stream @param {number} maximum @param {string} label */
export async function readSingleFrame(stream, maximum, label) {
  let header = Buffer.alloc(0);
  let payload = Buffer.alloc(0);
  let declared;
  for await (const rawChunk of stream) {
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : typeof rawChunk === "string"
        ? Buffer.from(rawChunk)
        : Buffer.from(/** @type {Uint8Array} */ (rawChunk));
    let offset = 0;
    if (header.byteLength < 4) {
      const count = Math.min(4 - header.byteLength, chunk.byteLength);
      header = Buffer.concat([header, chunk.subarray(0, count)]);
      offset += count;
      if (header.byteLength === 4) {
        declared = header.readUInt32BE(0);
        if (declared > maximum)
          throw new ProtocolValidationError(
            `${label} declares ${declared} bytes, above the ${maximum}-byte frame limit.`,
          );
      }
    }
    if (declared !== undefined && offset < chunk.byteLength) {
      const remaining = declared - payload.byteLength;
      const count = Math.min(remaining, chunk.byteLength - offset);
      if (count > 0) payload = Buffer.concat([payload, chunk.subarray(offset, offset + count)]);
      offset += count;
      if (offset < chunk.byteLength)
        throw new ProtocolValidationError(`${label} contains trailing data.`);
    }
  }
  if (header.byteLength !== 4)
    throw new ProtocolValidationError(`${label} ended before its frame header.`);
  if (declared === undefined || payload.byteLength !== declared)
    throw new ProtocolValidationError(`${label} ended before its declared payload.`);
  let value;
  try {
    value = JSON.parse(payload.toString("utf8"));
  } catch {
    // JSON parser diagnostics can quote the request, which may contain a password.
    throw new ProtocolValidationError(`${label} contains invalid JSON.`);
  }
  return value;
}

/** @param {NodeJS.WritableStream} stream @param {unknown} value @param {number} maximum @param {string} label */
export async function writeSingleFrame(stream, value, maximum, label) {
  const frame = encodeFrame(value, maximum, label);
  await new Promise((resolve, reject) => {
    const onError = (/** @type {unknown} */ error) => reject(error);
    stream.once("error", onError);
    stream.end(frame, () => {
      stream.removeListener("error", onError);
      resolve(undefined);
    });
  });
  return frame.byteLength - 4;
}
