// @ts-check

import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { finished } from "node:stream/promises";

const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const CHUNK_CODE_UNITS = 16 * 1024;

const CP1251_DECODER = new TextDecoder("windows-1251", { fatal: true });
// Do not match accented fragments inside a valid word, or symbols such as M×.
// ¼ is ё in LaTeX T2A fonts, whose other Cyrillic letters share CP1251 codes.
const LEGACY_WORD = /(?<![\p{L}\p{M}×÷¨¸¼])[\u00c0-\u00ff¨¸¼]+(?![\p{L}\p{M}×÷¨¸¼])/gu;
const ENCODING_SIGNATURE = /[ÐÞðþÿ]|.[×÷]./u;
const CYRILLIC_VOWEL = /[аеёиоуыэюя]/iu;
const CYRILLIC_WORD = /^(?:[А-ЯЁ]?[а-яё]+|[А-ЯЁ]+)$/u;
const ABBREVIATION = /^[А-ЯЁ]{2,5}$/u;
const SINGLE_LETTER_WORD = /^[авикосуя]$/iu;
// Accented letters joined to ASCII letters mark intact Western European text.
const LATIN_PROSE = /[A-Za-z][\u00c0-\u00ff]|[\u00c0-\u00ff][A-Za-z]/u;
// T2A puts « and » at the codes Latin-1 reads as ¾ and ¿.
const T2A_QUOTES = /¾([^¾¿\r\n]{1,80})¿/gu;

/** @param {string} word */
function decodeCp1251(word) {
  return CP1251_DECODER.decode(Buffer.from(word.replaceAll("¼", "¸"), "latin1"));
}

/** Decodes a word only when the result alone looks like a Russian word. @param {string} word */
function decodeLegacyWord(word) {
  const decoded = decodeCp1251(word);
  if (word.length === 1) return SINGLE_LETTER_WORD.test(decoded) ? decoded : word;
  return CYRILLIC_VOWEL.test(decoded) && CYRILLIC_WORD.test(decoded) ? decoded : word;
}

/**
 * Decodes a word in a confirmed document, which also admits vowelless
 * abbreviations (ВМК, гг.), initials (Д.), list markers (б)), and ordinal
 * suffixes (i-й).
 * @param {string} word
 * @param {string} line
 * @param {number} offset
 */
function decodeLegacyWordInLine(word, line, offset) {
  const decoded = decodeCp1251(word);
  if (!CYRILLIC_WORD.test(decoded)) return word;
  const next = line[offset + word.length];
  if (next === ".") return decoded;
  if (word.length === 1) {
    return SINGLE_LETTER_WORD.test(decoded) || next === ")" || line[offset - 1] === "-"
      ? decoded
      : word;
  }
  return CYRILLIC_VOWEL.test(decoded) || ABBREVIATION.test(decoded) ? decoded : word;
}

/**
 * Latin-1 → CP1251 always produces Cyrillic for these bytes, so round-tripping
 * alone proves nothing. Require two different word-shaped runs and a byte
 * pattern unusual in intact Latin prose on the same native page.
 * @param {string} text
 */
function confirmsCp1251(text) {
  let first = "";
  let distinct = false;
  let signature = false;
  for (const [word] of text.matchAll(LEGACY_WORD)) {
    if (word.length < 4 || decodeLegacyWord(word) === word) continue;
    if (!first) first = word;
    else if (word !== first) distinct = true;
    if (ENCODING_SIGNATURE.test(word)) signature = true;
    if (distinct && signature) return true;
  }
  return false;
}

/**
 * Decodes the legacy words of one line of a confirmed document. Accented
 * Latin prose on the line (créé à Å) is kept unless the line also holds a long
 * legacy word. `decisions` records, per legacy word, its decoding or `false`
 * once any occurrence was kept.
 * @param {string} line
 * @param {Map<string, string | false>} decisions
 */
function repairLine(line, decisions) {
  if (
    LATIN_PROSE.test(line) &&
    !line.match(LEGACY_WORD)?.some((word) => word.length >= 4 && decodeLegacyWord(word) !== word)
  ) {
    for (const word of line.match(LEGACY_WORD) ?? []) decisions.set(word, false);
    return line;
  }
  return line
    .replace(LEGACY_WORD, (word, /** @type {number} */ offset) => {
      const decoded = decodeLegacyWordInLine(word, line, offset);
      const previous = decisions.get(word);
      decisions.set(word, decoded !== word && previous !== false ? decoded : false);
      return decoded;
    })
    .replace(T2A_QUOTES, "«$1»");
}

/** @param {string} text @param {Map<string, string | false>} decisions */
function repairConfirmedText(text, decisions) {
  return text.replace(/[^\r\n]+/gu, (line) => repairLine(line, decisions));
}

/**
 * Items are repaired with their own line context first. Words still undecoded,
 * such as a short word set in its own text item, follow the page's decision
 * for the same word unless the item itself is accented Latin prose.
 * @param {DocumentItem} item
 * @param {Map<string, string | false>} pageDecisions
 */
function repairNativeItem(item, pageDecisions) {
  /** @type {Map<string, string | false>} */
  const decisions = new Map();
  const repaired = repairConfirmedText(item.text, decisions);
  const usePage = !LATIN_PROSE.test(item.text);
  /** @param {string} word */
  const decode = (word) => decisions.get(word) || (usePage && pageDecisions.get(word)) || word;
  const text = usePage ? repaired.replace(LEGACY_WORD, decode) : repaired;
  if (text === item.text) return item;
  const words = item.words?.map((word) => {
    const text = word.text.replace(LEGACY_WORD, decode).replace(T2A_QUOTES, "«$1»");
    return text === word.text ? word : { ...word, text };
  });
  return { ...item, text, words };
}

/** Only Vision records the boundary between native text and appended OCR.
 * Other mixed text must be left alone. @param {DocumentPage} page */
function nativeText(page) {
  if (page.nativeTextLength !== undefined) return page.text.slice(0, page.nativeTextLength);
  return page.textItems.every((item) => item.confidence === undefined) ? page.text : "";
}

/**
 * Repair the assembled selection, regardless of which pages came from disk.
 * Cache the original projection, so later evidence can repair a short page
 * without parsing it again or decoding already repaired text a second time.
 * @param {DocumentPage[]} pages
 * @param {boolean} [legacy]
 */
export function recoverDocumentPages(pages, legacy = false) {
  if (!legacy && !pages.some((page) => confirmsCp1251(nativeText(page)))) {
    return { pages, legacy: false };
  }
  let repaired = pages;
  for (const [index, page] of pages.entries()) {
    const original = nativeText(page);
    if (!original) continue;
    /** @type {Map<string, string | false>} */
    const decisions = new Map();
    const text = repairConfirmedText(original, decisions);
    if (text === original) continue;
    if (repaired === pages) repaired = pages.slice();
    repaired[index] = {
      ...page,
      text: text + page.text.slice(original.length),
      textItems: page.textItems.map((item) =>
        item.confidence === undefined ? repairNativeItem(item, decisions) : item,
      ),
    };
  }
  return { pages: repaired, legacy: true };
}

/** @param {unknown} value @param {string} label */
function requiredString(value, label) {
  if (typeof value !== "string") throw new Error(`${label} must be a string.`);
  return value;
}

/** @param {unknown} value @param {string} label */
function requiredFinite(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`${label} must be finite.`);
  return value;
}

/** @param {unknown} value */
function optionalString(value) {
  return typeof value === "string" ? value : undefined;
}

/** @param {unknown} value */
function optionalFinite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** @typedef {{text: string, x: number, y: number, width: number, height: number, fontName?: string, fontSize?: number, confidence?: number}} ProjectedTextItem */

/** Project one text item with fixed field order. @param {unknown} value @param {string} label */
export function projectTextItem(value, label = "text item") {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} must be an object.`);
  const item = /** @type {Record<string, unknown>} */ (value);
  /** @type {ProjectedTextItem} */
  const projected = {
    text: requiredString(item.text, `${label}.text`),
    x: requiredFinite(item.x, `${label}.x`),
    y: requiredFinite(item.y, `${label}.y`),
    width: requiredFinite(item.width, `${label}.width`),
    height: requiredFinite(item.height, `${label}.height`),
  };
  const fontName = optionalString(item.fontName);
  const fontSize = optionalFinite(item.fontSize);
  const confidence = optionalFinite(item.confidence);
  if (fontName !== undefined) projected.fontName = fontName;
  if (fontSize !== undefined) projected.fontSize = fontSize;
  if (confidence !== undefined) projected.confidence = confidence;
  return projected;
}

/** Project one page with fixed field order. @param {unknown} value @param {number} index */
export function projectPage(value, index = 0) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`page ${index} must be an object.`);
  const page = /** @type {Record<string, unknown>} */ (value);
  if (!Array.isArray(page.textItems)) throw new Error(`page ${index}.textItems must be an array.`);
  return {
    pageNum: requiredFinite(page.pageNum, `page ${index}.pageNum`),
    width: requiredFinite(page.width, `page ${index}.width`),
    height: requiredFinite(page.height, `page ${index}.height`),
    text: requiredString(page.text, `page ${index}.text`),
    textItems: page.textItems.map((item, itemIndex) =>
      projectTextItem(item, `page ${index}.textItems[${itemIndex}]`),
    ),
  };
}

/**
 * @typedef {{ text: string, x: number, y: number, width: number, height: number }} WordBox
 * @typedef {ProjectedTextItem & { rotation?: number, words?: WordBox[] }} DocumentItem
 * @typedef {{ pageNum: number, width: number, height: number, text: string, textItems: DocumentItem[], nativeTextLength?: number }} DocumentPage
 */

/** @param {unknown} value @param {string} label @returns {WordBox} */
function projectWordBox(value, label) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} must be an object.`);
  const word = /** @type {Record<string, unknown>} */ (value);
  return {
    text: requiredString(word.text, `${label}.text`),
    x: requiredFinite(word.x, `${label}.x`),
    y: requiredFinite(word.y, `${label}.y`),
    width: requiredFinite(word.width, `${label}.width`),
    height: requiredFinite(word.height, `${label}.height`),
  };
}

/** Keep word geometry for search and the native/OCR boundary for text recovery.
 * @param {unknown} value @param {number} [index] @returns {DocumentPage} */
export function projectDocumentPage(value, index = 0) {
  /** @type {DocumentPage} */
  const page = projectPage(value, index);
  const rawPage = /** @type {{textItems: Record<string, unknown>[], nativeTextLength?: number}} */ (
    value
  );
  if (rawPage.nativeTextLength !== undefined) {
    const length = rawPage.nativeTextLength;
    if (!Number.isInteger(length) || length < 0 || length > page.text.length)
      throw new Error(`page ${index}.nativeTextLength is invalid.`);
    page.nativeTextLength = length;
  }
  for (const [itemIndex, item] of page.textItems.entries()) {
    const raw = rawPage.textItems[itemIndex];
    const rotation = optionalFinite(raw.rotation);
    if (rotation) item.rotation = rotation;
    if (Array.isArray(raw.words) && raw.words.length > 0) {
      item.words = raw.words.map((word, wordIndex) =>
        projectWordBox(word, `page ${index}.textItems[${itemIndex}].words[${wordIndex}]`),
      );
    }
  }
  return page;
}

/** @param {unknown} value @returns {DocumentPage[]} */
export function projectDocumentPages(value) {
  if (!Array.isArray(value)) throw new Error("pages must be an array.");
  return value.map(projectDocumentPage);
}

/** @param {string} text */
function* plainChunks(text) {
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(text.length, offset + CHUNK_CODE_UNITS);
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
    }
    yield text.slice(offset, end);
    offset = end;
  }
}

/** @param {string} value @param {boolean} [quoted] */
function* jsonStringChunks(value, quoted = true) {
  if (value.length <= CHUNK_CODE_UNITS) {
    const encoded = JSON.stringify(value);
    yield quoted ? encoded : encoded.slice(1, -1);
    return;
  }
  // Serialize bounded, surrogate-safe slices. The surrounding quotes belong
  // to the entire string, not to its individual slices.
  if (quoted) yield '"';
  for (const chunk of plainChunks(value)) yield JSON.stringify(chunk).slice(1, -1);
  if (quoted) yield '"';
}

/** @param {import("node:stream").Writable} stream */
function waitForDrain(stream) {
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve(undefined);
    };
    const onError = (/** @type {unknown} */ error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => onError(new Error("Parse output stream closed."));
    const cleanup = () => {
      stream.off("drain", onDrain);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}

/** @param {Iterable<string>} chunks @param {import("node:stream").Writable} stream @param {number} maximum */
async function writeChunks(chunks, stream, maximum) {
  let pending = "";
  let bytes = 0;
  const write = (/** @type {string} */ chunk) => {
    bytes += Buffer.byteLength(chunk, "utf8");
    if (bytes > maximum) throw new Error(`Parsed artifact exceeds the ${maximum}-byte limit.`);
    if (stream.closed) throw stream.errored ?? new Error("Parse output stream closed.");
    return stream.write(chunk, "utf8");
  };
  for (const chunk of chunks) {
    // A full slice can be one unit short when it ends before a surrogate pair.
    if (chunk.length >= CHUNK_CODE_UNITS - 1) {
      if (pending && !write(pending)) await waitForDrain(stream);
      if (!write(chunk)) await waitForDrain(stream);
    } else {
      pending += chunk;
      if (pending.length < CHUNK_CODE_UNITS) continue;
      if (!write(pending)) await waitForDrain(stream);
    }
    pending = "";
  }
  if (pending && !write(pending)) await waitForDrain(stream);
  return bytes;
}

/** @param {unknown} value @param {number} index */
function parsePage(value, index) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`page ${index} must be an object.`);
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {unknown[]} pages */
function* textChunks(pages) {
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = parsePage(pages[pageIndex], pageIndex);
    const pageNum = requiredFinite(page.pageNum, `page ${pageIndex}.pageNum`);
    const heading = `${pageIndex > 0 ? "\n\n" : ""}--- page ${pageNum} ---\n`;
    const text = requiredString(page.text, `page ${pageIndex}.text`);
    if (text.length < CHUNK_CODE_UNITS - heading.length) {
      yield heading + text;
    } else {
      yield heading;
      yield* plainChunks(text);
    }
  }
}

/** @param {unknown[]} pages @param {string | undefined} text */
function* jsonChunks(pages, text) {
  /** @type {string[] | undefined} */
  const pageTexts = text === undefined ? [] : undefined;

  yield '{"pages":[';
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = parsePage(pages[pageIndex], pageIndex);
    if (!Array.isArray(page.textItems))
      throw new Error(`page ${pageIndex}.textItems must be an array.`);
    const pageNum = requiredFinite(page.pageNum, `page ${pageIndex}.pageNum`);
    const width = requiredFinite(page.width, `page ${pageIndex}.width`);
    const height = requiredFinite(page.height, `page ${pageIndex}.height`);
    const pageText = requiredString(page.text, `page ${pageIndex}.text`);
    pageTexts?.push(pageText);
    yield `${pageIndex > 0 ? "," : ""}{"pageNum":${pageNum},"width":${width},"height":${height},"text":`;
    yield* jsonStringChunks(pageText);
    yield ',"textItems":[';
    for (let itemIndex = 0; itemIndex < page.textItems.length; itemIndex += 1) {
      const item = projectTextItem(
        page.textItems[itemIndex],
        `page ${pageIndex}.textItems[${itemIndex}]`,
      );
      if (itemIndex > 0) yield ",";
      if (item.text.length + (item.fontName?.length ?? 0) <= CHUNK_CODE_UNITS) {
        yield JSON.stringify(item);
      } else {
        yield "{";
        let separator = "";
        for (const [key, value] of Object.entries(item)) {
          yield `${separator}"${key}":`;
          if (typeof value === "string") yield* jsonStringChunks(value);
          else yield String(value);
          separator = ",";
        }
        yield "}";
      }
    }
    yield "]}";
  }
  yield '],"text":';
  if (pageTexts) {
    yield '"';
    for (let pageIndex = 0; pageIndex < pageTexts.length; pageIndex += 1) {
      if (pageIndex > 0) yield "\\n\\n";
      yield* jsonStringChunks(pageTexts[pageIndex], false);
    }
    yield '"';
  } else {
    yield* jsonStringChunks(/** @type {string} */ (text));
  }
  yield "}";
}

/**
 * Stream a stable compact parse result. Text output starts each page with a
 * `--- page N ---` line so the saved text keeps page numbers.
 * @param {unknown} parseResult @param {"text" | "json"} outputFormat @param {import("node:stream").Writable} stream @param {number} [maximum]
 */
export async function streamParseOutput(
  parseResult,
  outputFormat,
  stream,
  maximum = DEFAULT_MAX_BYTES,
) {
  if (!Number.isInteger(maximum) || maximum < 0)
    throw new Error("Output byte limit must be a non-negative integer.");
  if (typeof parseResult !== "object" || parseResult === null || Array.isArray(parseResult))
    throw new Error("Parse result must be an object.");
  const result = /** @type {Record<string, unknown>} */ (parseResult);
  if (!Array.isArray(result.pages)) throw new Error("Parse result pages must be an array.");
  const pages = result.pages;
  if (outputFormat === "text") {
    const bytes = await writeChunks(textChunks(pages), stream, maximum);
    return { bytes, pageCount: pages.length };
  }
  if (outputFormat !== "json") throw new Error("Unsupported parse output format.");
  const text = "text" in result ? requiredString(result.text, "Parse result text") : undefined;
  const bytes = await writeChunks(jsonChunks(pages, text), stream, maximum);
  return { bytes, pageCount: pages.length };
}

/** Writes a partial file and atomically publishes it on success. @param {unknown} parseResult @param {"text" | "json"} outputFormat @param {string} partialPath @param {string} outputPath @param {number} [maximum] */
export async function writeParseOutputFile(
  parseResult,
  outputFormat,
  partialPath,
  outputPath,
  maximum = DEFAULT_MAX_BYTES,
) {
  const stream = createWriteStream(partialPath, { flags: "wx" });
  const completion = finished(stream);
  void completion.catch(() => undefined);
  try {
    const metadata = await streamParseOutput(parseResult, outputFormat, stream, maximum);
    stream.end();
    await completion;
    await rename(partialPath, outputPath);
    return metadata;
  } catch (error) {
    stream.destroy();
    await completion.catch(() => undefined);
    await rm(partialPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
