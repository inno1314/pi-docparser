// @ts-check

/**
 * Keyword search over parsed pages.
 *
 * Geometry determines the separators between items in reading order. Exact
 * searches preserve literal item text; other modes use a reconstructed
 * display with whitespace and line-break hyphenation repaired. Glob and
 * substring search a folded copy of that display. For detailed hits, code
 * units map back to item offsets to recover their boxes.
 */

/**
 * @typedef {{ x: number, y: number, width: number, height: number }} SearchRect
 * @typedef {SearchRect & { text: string }} SearchWord
 * @typedef {SearchWord & { confidence?: number, rotation?: number, words?: SearchWord[] }} SearchItem
 * @typedef {{ pageNum: number, width: number, height: number, textItems: SearchItem[] }} SearchPage
 * @typedef {"glob" | "substring" | "exact" | "regex"} SearchMatchMode
 * @typedef {{ match: SearchMatchMode, caseSensitive: boolean, fuzzy: boolean }} SearchOptions
 * @typedef {{ offset: number, limit: number }} HitWindow
 * @typedef {{ pattern?: RegExp, literal?: string }} FuzzyToken
 * @typedef {{ regex: RegExp, folded: boolean, fuzzyTokens?: FuzzyToken[] }} CompiledQuery
 * @typedef {{ start: number, end: number, fuzzy: boolean }} DisplayRange
 * @typedef {{ text: string, starts?: Int32Array, ends?: Int32Array }} FoldedStream
 * @typedef {{ start: number, end: number, item: number, offset: number }} ItemSpan
 */

export const SEARCH_MATCH_MODES = /** @type {const} */ (["glob", "substring", "exact", "regex"]);

const CONTEXT_CHARS = 80;
const MATCH_TEXT_MAX_CHARS = 200;
const BAND_GAP_RATIO = 1.5;
const MAX_HIT_RECTS = 8;
const GLUE_GAP_RATIO = 0.1;

const WORD = "[\\p{L}\\p{N}]";
const NON_WORD = "[^\\p{L}\\p{N}]";
const WORD_CHAR = /[\p{L}\p{N}]/u;
const LETTER = /^\p{L}/u;
const LOWERCASE_LETTER = /^\p{Ll}/u;
const WHITESPACE = /\s/u;
const IGNORABLE = /[\p{Cc}\p{Cf}]/u;
// The reconstructed display preserves single interior spaces.
const NEEDS_REPAIR = /[\p{Cc}\p{Cf}]|[^\S ]|^ | $| {2}/u;
const FOLD_EXCEPTIONS = /[^\n -~А-Яа-яЁё]+/gu;
const COMBINING_MARK = /\p{M}/u;
const LINE_BREAK_HYPHENS = new Set(["-", "\u2010", "\u2011"]);
const DASHES = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/u;
const DOUBLE_QUOTES = /[\u00AB\u00BB\u201C-\u201F\u2033\u301D\u301E\uFF02]/u;
const SINGLE_QUOTES = /[\u2018-\u201B\u2032]/u;
const REGEX_SYNTAX = /[\\^$.*+?()[\]{}|/]/gu;
const FOLD_CACHE_MAX = 4096;
const FUZZY_CACHE_MAX = 4096;

/** @type {[Map<string, string>, Map<string, string>]} */
const foldCaches = [new Map(), new Map()];

/**
 * Folds one code point for matching. `й` keeps its breve; `ё` becomes `е`.
 * @param {string} char
 * @param {boolean} caseSensitive
 */
export function foldChar(char, caseSensitive) {
  const cache = foldCaches[caseSensitive ? 1 : 0];
  let folded = cache.get(char);
  if (folded !== undefined) return folded;
  if (DASHES.test(char)) folded = "-";
  else if (DOUBLE_QUOTES.test(char)) folded = '"';
  else if (SINGLE_QUOTES.test(char)) folded = "'";
  else {
    const cased = caseSensitive ? char : char.toLowerCase();
    if (cased === "й" || cased === "Й") folded = cased;
    else if (cased === "ё") folded = "е";
    else if (cased === "Ё") folded = "Е";
    else {
      folded = cased.normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFKC");
      if (!caseSensitive) folded = folded.toLowerCase();
    }
  }
  if (cache.size < FOLD_CACHE_MAX) cache.set(char, folded);
  return folded;
}

/** @param {string} folded @param {string} char */
function composesShortI(folded, char) {
  return char === "\u0306" && (folded.endsWith("и") || folded.endsWith("И"));
}

/** @param {string} folded */
function withShortI(folded) {
  return folded.slice(0, -1) + (folded.endsWith("и") ? "й" : "Й");
}

/** @param {string} text @param {boolean} caseSensitive */
function foldPlain(text, caseSensitive) {
  // Printable ASCII and these Cyrillic letters always map one-to-one.
  const cased = caseSensitive ? text.replace(/Ё/gu, "Е") : text.toLowerCase();
  return cased.replace(/ё/gu, "е");
}

/** @param {number} length */
function identityMapping(length) {
  const starts = [];
  const ends = [];
  for (let unit = 0; unit < length; unit++) {
    starts.push(unit);
    ends.push(unit + 1);
  }
  return { starts, ends };
}

/** Folds a query the same way page text is folded. @param {string} text @param {boolean} caseSensitive */
export function foldText(text, caseSensitive) {
  let folded = "";
  for (const char of text) {
    if (composesShortI(folded, char)) folded = withShortI(folded);
    else if (WHITESPACE.test(char)) folded += " ";
    else if (!IGNORABLE.test(char)) folded += foldChar(char, caseSensitive);
  }
  return folded;
}

/** @param {string} value */
function escapeRegex(value) {
  return value.replace(REGEX_SYNTAX, "\\$&");
}

/**
 * Splits a folded glob into word tokens. `joins[i]` is true when a bare
 * hyphen separates tokens i and i+1, which may then also match as one word.
 * @param {string} folded
 */
function parseGlob(folded) {
  /** @type {string[]} */
  const tokens = [];
  /** @type {boolean[]} */
  const joins = [];
  let token = "";
  let separator = "";
  for (const char of folded) {
    if (char === "*" || char === "?" || WORD_CHAR.test(char)) {
      if (!token && tokens.length > 0) joins.push(/^-+$/u.test(separator));
      if (!token) separator = "";
      token += char;
    } else {
      if (token) tokens.push(token);
      token = "";
      separator += char;
    }
  }
  if (token) tokens.push(token);
  return { tokens, joins };
}

/** @param {string} token */
function globTokenPattern(token) {
  if (/^[*?]+$/u.test(token)) return token.includes("*") ? `${WORD}+` : `${WORD}{${token.length}}`;
  let pattern = "";
  let previousStar = false;
  for (const char of token) {
    if (char === "*") {
      if (!previousStar) pattern += `${WORD}*`;
      previousStar = true;
      continue;
    }
    previousStar = false;
    pattern += char === "?" ? WORD : escapeRegex(char);
  }
  return pattern;
}

/** Edit distance with an early exit once every path exceeds `maxCost`. @param {string} a @param {string} b @param {number} maxCost */
export function boundedLevenshtein(a, b, maxCost) {
  if (Math.abs(a.length - b.length) > maxCost) return maxCost + 1;
  if (a === b) return 0;
  // A path outside the diagonal band already needs more edits than allowed.
  // Keep the previous diagonal in a scalar so the band fits in one row.
  const over = maxCost + 1;
  /** @type {number[]} */
  const row = [];
  for (let j = 0; j <= Math.min(b.length, maxCost); j++) row.push(j);
  for (let i = 1; i <= a.length; i++) {
    const first = Math.max(1, i - maxCost);
    const last = Math.min(b.length, i + maxCost);
    let diagonal = row[first - 1];
    let rowMinimum = first === 1 ? i : over;
    row[first - 1] = rowMinimum;
    for (let j = first; j <= last; j++) {
      const above = j === i + maxCost ? over : row[j];
      row[j] = Math.min(row[j - 1] + 1, above + 1, diagonal + Number(a[i - 1] !== b[j - 1]));
      diagonal = above;
      if (row[j] < rowMinimum) rowMinimum = row[j];
    }
    if (rowMinimum > maxCost) return over;
  }
  return Math.min(row[b.length], over);
}

/** Letter-only words of four or more letters may differ by a length-scaled edit budget. @param {string} candidate @param {string} query */
export function isFuzzyWordMatch(candidate, query) {
  if (Math.min(candidate.length, query.length) < 4) return false;
  if (/\p{N}/u.test(candidate) || /\p{N}/u.test(query)) return false;
  const length = Math.max(candidate.length, query.length);
  const maxCost = length <= 6 ? 1 : length <= 12 ? 2 : 3;
  return boundedLevenshtein(candidate, query, maxCost) <= maxCost;
}

/**
 * Compiles one query. Throws an Error with a user-facing message when the
 * query cannot be searched.
 * @param {string} query
 * @param {SearchOptions} options
 * @returns {CompiledQuery}
 */
export function compileSearchQuery(query, options) {
  if (options.fuzzy && options.match !== "glob") {
    throw new Error('fuzzy matching is available only with match: "glob".');
  }
  if (options.match === "regex") {
    try {
      return { regex: new RegExp(query, options.caseSensitive ? "gmu" : "gimu"), folded: false };
    } catch (error) {
      throw new Error(
        `Invalid regular expression ${JSON.stringify(query)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (options.match === "exact") {
    if (!query.trim()) throw new Error("Search query must not be blank.");
    return {
      regex: new RegExp(escapeRegex(query), options.caseSensitive ? "gu" : "giu"),
      folded: false,
    };
  }
  const folded = foldText(query, options.caseSensitive).trim();
  if (options.match === "substring") {
    if (!folded) throw new Error("Search query must not be blank.");
    const pattern = folded
      .split(/\s+/u)
      .map((piece) => [...piece].map((char) => (char === "-" ? "-?" : escapeRegex(char))).join(""))
      .join("\\s+");
    return { regex: new RegExp(pattern, "gu"), folded: true };
  }

  const { tokens, joins } = parseGlob(folded);
  if (!tokens.some((token) => WORD_CHAR.test(token))) {
    throw new Error(
      `Glob query ${JSON.stringify(query)} needs at least one letter or digit besides * and ?.`,
    );
  }
  let pattern = globTokenPattern(tokens[0]);
  for (let index = 1; index < tokens.length; index += 1) {
    pattern += joins[index - 1] ? `${NON_WORD}*` : `${NON_WORD}+`;
    pattern += globTokenPattern(tokens[index]);
  }
  return {
    regex: new RegExp(`(?<!${WORD})${pattern}(?!${WORD})`, "gu"),
    folded: true,
    fuzzyTokens: options.fuzzy
      ? tokens.map((token) =>
          /[*?]/u.test(token)
            ? { pattern: new RegExp(`^${globTokenPattern(token)}$`, "u") }
            : { literal: token },
        )
      : undefined,
  };
}

/** @param {SearchRect} a @param {SearchRect} b */
function rowOverlap(a, b) {
  const minimumHeight = Math.min(a.height, b.height);
  const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return minimumHeight > 0 ? overlap >= minimumHeight * 0.5 : Math.abs(a.y - b.y) < 1;
}

/**
 * 0: glue (same word), 1: space, 2: line break.
 * @param {SearchItem} previous
 * @param {SearchItem} item
 */
function itemSeparator(previous, item) {
  if (!rowOverlap(previous, item)) return 2;
  const minimumHeight = Math.max(0, Math.min(previous.height, item.height));
  const gap = item.x - (previous.x + previous.width);
  if (gap < -Math.max(minimumHeight, 1)) return 2;
  return gap <= minimumHeight * GLUE_GAP_RATIO ? 0 : 1;
}

/** @param {number | undefined} rotation */
function isHorizontal(rotation) {
  const degrees = (((rotation ?? 0) % 360) + 360) % 360;
  return degrees < 2 || degrees > 358;
}

/** @param {number} value */
function round(value) {
  return Math.round(value * 100) / 100;
}

/** @param {SearchRect | undefined} a @param {SearchRect} b @returns {SearchRect} */
function union(a, b) {
  if (!a) return { x: b.x, y: b.y, width: b.width, height: b.height };
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

/** @param {SearchRect} rect */
function roundedRect(rect) {
  return {
    x: round(rect.x),
    y: round(rect.y),
    width: round(rect.width),
    height: round(rect.height),
  };
}

/**
 * Locates [from, to) of item.text through word boxes. A match that leaves out
 * only attached punctuation keeps the whole word box, since clipping by
 * character count would cut into the letters; other partial words are
 * interpolated. Returns undefined when the words cannot be aligned to the text.
 * @param {SearchItem} item
 * @param {number} from
 * @param {number} to
 */
function wordRangeBox(item, from, to) {
  /** @type {SearchRect | undefined} */
  let rect;
  let approximate = false;
  let cursor = 0;
  for (const word of item.words ?? []) {
    if (!word.text) continue;
    const start = item.text.indexOf(word.text, cursor);
    if (start < 0) return undefined;
    const end = start + word.text.length;
    cursor = end;
    if (end <= from) continue;
    if (start >= to) break;
    let left = word.x;
    let right = word.x + word.width;
    const firstLetter = word.text.search(/[\p{L}\p{N}]/u);
    const trailing = word.text.match(/[\p{L}\p{N}][^\p{L}\p{N}]*$/u);
    const lettersStart = firstLetter < 0 ? start : start + firstLetter;
    const lettersEnd = trailing ? end - trailing[0].length + 1 : end;
    if (from > lettersStart || to < lettersEnd) {
      approximate = true;
      const length = end - start;
      left = word.x + (word.width * (Math.max(from, start) - start)) / length;
      right = word.x + (word.width * (Math.min(to, end) - start)) / length;
    }
    rect = union(rect, { x: left, y: word.y, width: right - left, height: word.height });
  }
  return rect ? { rect, approximate } : undefined;
}

/** @param {SearchItem} item @param {number} from @param {number} to */
function itemRangeBox(item, from, to) {
  const contentStart = Math.max(0, item.text.search(/\S/u));
  const contentEnd = item.text.trimEnd().length;
  const whole = { x: item.x, y: item.y, width: item.width, height: item.height };
  if (from <= contentStart && to >= contentEnd) return { rect: whole, approximate: false };
  if (!isHorizontal(item.rotation)) return { rect: whole, approximate: true };
  const located = item.words?.length ? wordRangeBox(item, from, to) : undefined;
  if (located) return located;
  const span = Math.max(1, contentEnd - contentStart);
  const left = Math.min(1, Math.max(0, (from - contentStart) / span));
  const right = Math.min(1, Math.max(left, (to - contentStart) / span));
  return {
    rect: {
      x: item.x + item.width * left,
      y: item.y,
      width: item.width * (right - left),
      height: item.height,
    },
    approximate: true,
  };
}

function cacheFuzzyWordMatches() {
  /** @type {Map<string, Map<string, boolean>>} */
  const literals = new Map();
  let entries = 0;
  /** @type {typeof isFuzzyWordMatch} */
  return (candidate, query) => {
    if (candidate.length < 4 || query.length < 4 || Math.abs(candidate.length - query.length) > 3) {
      return false;
    }
    let cached = literals.get(query);
    const result = cached?.get(candidate);
    if (result !== undefined) return result;
    const matched = isFuzzyWordMatch(candidate, query);
    if (entries < FUZZY_CACHE_MAX) {
      if (!cached) literals.set(query, (cached = new Map()));
      cached.set(candidate, matched);
      entries++;
    }
    return matched;
  };
}

/** @param {string} text @param {FuzzyToken[]} tokens @param {typeof isFuzzyWordMatch} wordMatches */
function* fuzzyTokenRanges(text, tokens, wordMatches) {
  // Retain only the words in the current candidate phrase.
  const length = tokens.length;
  /** @type {RegExpMatchArray[]} */
  const words = [];
  let head = 0;
  let size = 0;
  for (const word of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    words[(head + size) % length] = word;
    size += 1;
    if (size < length) continue;
    let exact = true;
    let matched = true;
    for (let offset = 0; offset < length; offset += 1) {
      const value = words[(head + offset) % length][0];
      const token = tokens[offset];
      if (token.pattern) {
        if (!token.pattern.test(value)) matched = false;
      } else if (value !== token.literal) {
        exact = false;
        if (!wordMatches(value, /** @type {string} */ (token.literal))) matched = false;
      }
      if (!matched) break;
    }
    if (matched && !exact) {
      yield {
        start: /** @type {number} */ (words[head].index),
        end: /** @type {number} */ (word.index) + word[0].length,
      };
    }
    // A phrase rejected for overlapping an exact match must not consume
    // the beginning of the next possible fuzzy phrase.
    head = (head + 1) % length;
    size -= 1;
  }
}

/**
 * Splits item indices into groups separated by empty gaps of at least
 * `minimumGap` along one axis, in axis order.
 * @param {SearchItem[]} items
 * @param {number[]} block
 * @param {"x" | "y"} axis
 * @param {number} minimumGap
 */
function splitAtGaps(items, block, axis, minimumGap) {
  const extent = axis === "x" ? "width" : "height";
  const sorted = block.slice().sort((a, b) => items[a][axis] - items[b][axis]);
  /** @type {number[][]} */
  const groups = [[sorted[0]]];
  let end = items[sorted[0]][axis] + items[sorted[0]][extent];
  for (const index of sorted.slice(1)) {
    const item = items[index];
    if (item[axis] - end >= minimumGap) groups.push([index]);
    else /** @type {number[]} */ (groups.at(-1)).push(index);
    end = Math.max(end, item[axis] + item[extent]);
  }
  return groups;
}

/**
 * Parser order for native text. OCR lines follow it in reading order: blocks
 * split at empty vertical gutters (columns, left to right) first, then at wide
 * horizontal gaps (top to bottom); leaves read row by row. Without this, OCR
 * of a two-column page interleaves lines from both columns.
 * @param {SearchItem[]} items
 */
function readingOrder(items) {
  /** @type {number[]} */
  const order = [];
  /** @type {number[]} */
  const ocr = [];
  items.forEach((item, index) => (item.confidence === undefined ? order : ocr).push(index));
  if (ocr.length === 0) return order;
  const heights = ocr.map((index) => items[index].height).sort((a, b) => a - b);
  const lineHeight = Math.max(1, heights[heights.length >> 1]);
  /** @type {number[][]} */
  const stack = [ocr];
  while (stack.length > 0) {
    const block = /** @type {number[]} */ (stack.pop());
    const columns = block.length > 1 ? splitAtGaps(items, block, "x", lineHeight) : [block];
    const groups =
      columns.length > 1 ? columns : splitAtGaps(items, block, "y", lineHeight * BAND_GAP_RATIO);
    if (groups.length > 1) {
      for (let index = groups.length - 1; index >= 0; index -= 1) stack.push(groups[index]);
      continue;
    }
    /** @type {number[][]} */
    const rows = [];
    for (const index of block.slice().sort((a, b) => items[a].y - items[b].y)) {
      const row = rows.at(-1);
      if (row && rowOverlap(items[row[0]], items[index])) row.push(index);
      else rows.push([index]);
    }
    for (const row of rows) order.push(...row.sort((a, b) => items[a].x - items[b].x));
  }
  return order;
}

export class PageText {
  /** @param {SearchPage} page */
  constructor(page, exact = false, mapItems = true) {
    this.page = page;
    this.exact = exact;
    /** @type {string[]} */
    const chunks = [];
    /** @type {ItemSpan[]} */
    const spans = [];
    let length = 0;
    /** @param {string} text @param {number} [item] @param {number} [offset] */
    const append = (text, item, offset = 0) => {
      const end = length + text.length;
      chunks.push(text);
      if (mapItems && item !== undefined) spans.push({ start: length, end, item, offset });
      length = end;
    };
    let pending = 0;
    let softHyphen = false;
    /** @type {SearchItem | undefined} */
    let previous;
    const visible = /[^\s\p{Cc}\p{Cf}]+/gu;

    for (const index of readingOrder(page.textItems)) {
      const item = page.textItems[index];
      const text = item.text;
      if (!text) continue;
      if (exact) {
        if (previous && !WHITESPACE.test(previous.text.at(-1) ?? "") && !WHITESPACE.test(text[0])) {
          const separator = itemSeparator(previous, item);
          if (separator) append(separator === 2 ? "\n" : " ");
        }
        append(text, index);
        previous = item;
        continue;
      }

      visible.lastIndex = 0;
      const repair = NEEDS_REPAIR.test(text);
      let run = repair ? visible.exec(text) : null;
      if (repair && !run) continue;
      if (previous) {
        let separator = itemSeparator(previous, item);
        if (separator === 2) {
          const last = /** @type {string} */ (chunks.at(-1));
          const hyphenated =
            LINE_BREAK_HYPHENS.has(last.at(-1) ?? "") &&
            LETTER.test(last.at(-2) ?? chunks.at(-2)?.at(-1) ?? "");
          if (softHyphen || hyphenated) {
            const first = String.fromCodePoint(
              /** @type {number} */ (text.codePointAt(run?.index ?? 0)),
            );
            if (LETTER.test(first)) {
              // A lowercase continuation is a split word; an uppercase one is a compound.
              if (!softHyphen && LOWERCASE_LETTER.test(first)) {
                if (last.length === 1) chunks.pop();
                else chunks[chunks.length - 1] = last.slice(0, -1);
                length--;
                const span = spans.at(-1);
                if (span?.start === length) spans.pop();
                else if (span) span.end = length;
              }
              separator = 0;
              pending = 0;
            }
          }
        }
        if (separator > pending) pending = separator;
      }
      softHyphen = false;
      if (!repair) {
        if (pending && length > 0) append(pending === 2 ? "\n" : " ");
        append(text, index);
        pending = 0;
      } else {
        let cursor = 0;
        while (run) {
          if (run.index > cursor && pending < 1 && WHITESPACE.test(text.slice(cursor, run.index))) {
            pending = 1;
          }
          if (pending && length > 0) append(pending === 2 ? "\n" : " ");
          append(run[0], index, run.index);
          pending = 0;
          cursor = visible.lastIndex;
          run = visible.exec(text);
        }
        if (cursor < text.length) {
          const tail = text.slice(cursor);
          if (WHITESPACE.test(tail)) pending = 1;
          softHyphen = tail.includes("\u00AD");
        }
      }
      previous = item;
    }

    this.display = chunks.join("");
    this.spans = spans;
    /** @type {[FoldedStream | undefined, FoldedStream | undefined]} */
    this.foldedStreams = [undefined, undefined];
  }

  /** @param {boolean} caseSensitive @returns {FoldedStream} */
  folded(caseSensitive) {
    const slot = caseSensitive ? 1 : 0;
    const existing = this.foldedStreams[slot];
    if (existing) return existing;
    const display = this.display;
    const runs = display.matchAll(FOLD_EXCEPTIONS);
    let next = runs.next();
    if (next.done) return (this.foldedStreams[slot] = { text: foldPlain(display, caseSensitive) });

    let text = "";
    let index = 0;
    /** @type {{ starts: number[], ends: number[] } | undefined} */
    let mapping;
    /** @param {number} end */
    const appendPlain = (end) => {
      if (index === end) return;
      text += foldPlain(display.slice(index, end), caseSensitive);
      if (mapping) {
        for (let unit = index; unit < end; unit++) {
          mapping.starts.push(unit);
          mapping.ends.push(unit + 1);
        }
      }
      index = end;
    };
    for (; !next.done; next = runs.next()) {
      const run = next.value;
      appendPlain(/** @type {number} */ (run.index));
      for (const char of run[0]) {
        const end = index + char.length;
        if (composesShortI(text, char)) {
          text = withShortI(text);
          const { ends } = (mapping ??= identityMapping(index));
          ends[ends.length - 1] = end;
        } else {
          const folded = foldChar(char, caseSensitive);
          // Astral characters map both UTF-16 units to one source span.
          if (char.length !== 1 || folded.length !== 1) mapping ??= identityMapping(index);
          if (mapping) {
            for (let unit = 0; unit < folded.length; unit++) {
              mapping.starts.push(index);
              mapping.ends.push(end);
            }
          }
          text += folded;
        }
        index = end;
      }
    }
    appendPlain(display.length);
    return (this.foldedStreams[slot] = mapping
      ? { text, starts: Int32Array.from(mapping.starts), ends: Int32Array.from(mapping.ends) }
      : { text });
  }

  /**
   * Yields ranges in stream order without retaining earlier matches.
   * @param {CompiledQuery} query
   * @param {boolean} caseSensitive
   * @param {typeof isFuzzyWordMatch} [wordMatches]
   * @returns {Generator<DisplayRange, void>}
   */
  *find(query, caseSensitive, wordMatches = isFuzzyWordMatch) {
    const stream = query.folded ? this.folded(caseSensitive) : undefined;
    const text = stream ? stream.text : this.display;
    const exact = this.patternRanges(text, query.regex, stream);
    if (!query.fuzzyTokens) {
      yield* exact;
      return;
    }

    let next = exact.next();
    let acceptedEnd = 0;
    for (const range of fuzzyTokenRanges(text, query.fuzzyTokens, wordMatches)) {
      const display = this.toDisplay(stream, range.start, range.end);
      if (!display || display.start < acceptedEnd) continue;
      while (!next.done && next.value.end <= display.start) {
        acceptedEnd = next.value.end;
        yield next.value;
        next = exact.next();
      }
      if (next.done || display.end <= next.value.start) {
        acceptedEnd = display.end;
        yield { ...display, fuzzy: true };
      }
    }
    while (!next.done) {
      yield next.value;
      next = exact.next();
    }
  }

  /** @param {string} text @param {RegExp} regex @param {FoldedStream | undefined} stream */
  *patternRanges(text, regex, stream) {
    const cursor = new RegExp(regex);
    for (let match = cursor.exec(text); match; match = cursor.exec(text)) {
      if (!match[0]) {
        cursor.lastIndex += (text.codePointAt(cursor.lastIndex) ?? 0) > 0xffff ? 2 : 1;
        continue;
      }
      const start = match.index;
      const end = cursor.lastIndex;
      const range = this.exact ? { start, end } : this.toDisplay(stream, start, end);
      if (!range) continue;
      // One source character can produce several folded characters (ﬀ → ff).
      // Resume at the next source span, not partway through that expansion.
      if (stream?.starts) {
        while (stream.starts[cursor.lastIndex] < range.end) cursor.lastIndex++;
      } else if (stream && range.end > cursor.lastIndex) {
        cursor.lastIndex = range.end;
      }
      yield { ...range, fuzzy: false };
    }
  }

  /**
   * Maps a stream range to a trimmed display range.
   * @param {FoldedStream | undefined} stream
   * @param {number} start
   * @param {number} end
   */
  toDisplay(stream, start, end) {
    const display = this.display;
    let from = stream?.starts ? stream.starts[start] : start;
    let to = stream?.ends ? stream.ends[end - 1] : end;
    while (to < display.length && COMBINING_MARK.test(display[to])) to += 1;
    while (from < to && WHITESPACE.test(display[from])) from += 1;
    while (to > from && WHITESPACE.test(display[to - 1])) to -= 1;
    return from < to ? { start: from, end: to } : undefined;
  }

  /**
   * Builds the wire hit for a display range.
   * @param {DisplayRange} range
   * @param {number} query
   */
  hit(range, query) {
    const items = this.spans;
    let start = 0;
    let end = items.length;
    while (start < end) {
      const middle = start + ((end - start) >> 1);
      if (items[middle].end <= range.start) start = middle + 1;
      else end = middle;
    }

    /** @type {SearchRect[]} */
    const rects = [];
    let approximate = false;
    /** @type {number | undefined} */
    let confidence;
    while (start < items.length && items[start].start < range.end) {
      let span = items[start++];
      const index = span.item;
      const from = span.offset + Math.max(0, range.start - span.start);
      while (
        start < items.length &&
        items[start].item === index &&
        items[start].start < range.end
      ) {
        span = items[start++];
      }
      const to = span.offset + Math.min(range.end, span.end) - span.start;
      const item = this.page.textItems[index];
      const box = itemRangeBox(item, from, to);
      approximate ||= box.approximate;
      if (item.confidence !== undefined)
        confidence = Math.min(confidence ?? item.confidence, item.confidence);
      const last = rects.at(-1);
      if (last && rowOverlap(last, box.rect)) rects[rects.length - 1] = union(last, box.rect);
      else rects.push(box.rect);
    }
    /** @type {SearchRect | undefined} */
    let bounds;
    for (const rect of rects) bounds = union(bounds, rect);
    const box = roundedRect(/** @type {SearchRect} */ (bounds));

    const display = this.display;
    const excerpt = (/** @type {string} */ value) =>
      this.exact ? value : value.replace(/\n/gu, " ");
    // Move an excerpt boundary inwards if it would split a surrogate pair.
    const splitsPair = (/** @type {number} */ i) => (display.codePointAt(i - 1) ?? 0) > 0xffff;
    let textEnd = Math.min(range.end, range.start + MATCH_TEXT_MAX_CHARS);
    if (splitsPair(textEnd)) textEnd--;
    const text = display.slice(range.start, textEnd) + (textEnd < range.end ? "…" : "");
    let beforeStart = Math.max(0, range.start - CONTEXT_CHARS);
    if (splitsPair(beforeStart)) beforeStart++;
    let before = display.slice(beforeStart, range.start);
    if (beforeStart > 0) {
      const cut = before.search(/\s/u);
      before = `…${cut >= 0 ? before.slice(cut + 1) : before}`;
    }
    let afterEnd = Math.min(display.length, range.end + CONTEXT_CHARS);
    if (splitsPair(afterEnd)) afterEnd--;
    let after = display.slice(range.end, afterEnd);
    if (afterEnd < display.length) {
      const cut = after.search(/\s\S*$/u);
      after = `${cut >= 0 ? after.slice(0, cut) : after}…`;
    }

    /** @type {import("./types.ts").NativeSearchHit} */
    const hit = {
      query,
      pageNum: this.page.pageNum,
      text: excerpt(text),
      before: excerpt(before),
      after: excerpt(after),
      ...box,
      source: confidence === undefined ? "text" : "ocr",
    };
    if (rects.length > 1) hit.rects = rects.slice(0, MAX_HIT_RECTS).map(roundedRect);
    if (confidence !== undefined) hit.confidence = round(confidence);
    if (approximate) hit.approximate = true;
    if (range.fuzzy) hit.fuzzy = true;
    return hit;
  }
}

/**
 * Selects a slice of the round-robin stream without visiting skipped hits.
 * @param {number[]} counts
 * @param {number} offset
 * @param {number} limit
 */
export function roundRobinWindow(counts, offset, limit) {
  let round = 0;
  let last = 0;
  for (const count of counts) last = Math.max(last, count);
  last = Math.min(last, offset);
  // A full round prefix of length r contains min(r, count) hits per group.
  while (round < last) {
    const middle = round + Math.ceil((last - round) / 2);
    let prefix = 0;
    for (const count of counts) {
      prefix += Math.min(middle, count);
      if (prefix > offset) break;
    }
    if (prefix <= offset) round = middle;
    else last = middle - 1;
  }

  let prefix = 0;
  const skipped = counts.map((count) => {
    const before = Math.min(count, round);
    prefix += before;
    return before;
  });
  /** @type {number[]} */
  const order = [];
  /** @type {number[]} */
  const active = [];
  let start = 0;
  counts.forEach((count, index) => {
    if (count <= round) return;
    active.push(index);
    if (prefix < offset) {
      skipped[index] += 1;
      prefix += 1;
      start += 1;
    }
  });

  while (order.length < limit && active.length > 0) {
    for (let index = start; index < active.length && order.length < limit; index += 1) {
      order.push(active[index]);
    }
    if (order.length === limit) break;
    round += 1;
    let next = 0;
    for (const index of active) {
      if (counts[index] > round) active[next++] = index;
    }
    active.length = next;
    start = 0;
  }
  return { skipped, order };
}

/**
 * Counts every match, and builds details only for the requested window.
 * @param {SearchPage[]} pages
 * @param {string[]} queries
 * @param {SearchOptions & { window?: HitWindow }} options
 */
export function searchPages(pages, queries, options) {
  const { window, caseSensitive } = options;
  const exact = options.match === "exact";
  const compiled = queries.map((query) => compileSearchQuery(query, options));
  const wordMatches = options.fuzzy ? cacheFuzzyWordMatches() : undefined;
  const summaries = queries.map(() => ({ total: 0, pages: /** @type {number[]} */ ([]) }));
  // A single query is already in window order as its matches are counted.
  const direct =
    queries.length === 1 &&
    window &&
    Number.isInteger(window.offset) &&
    window.offset >= 0 &&
    Number.isInteger(window.limit) &&
    window.limit > 0
      ? window
      : undefined;
  /** @type {Array<Array<{pageIndex: number, count: number}>> | undefined} */
  const matchesByPage = window?.limit && !direct ? queries.map(() => []) : undefined;
  /** @type {number[]} */
  const emptyPages = [];
  /** @type {number[]} */
  const ocrPages = [];
  /** @type {import("./types.ts").NativeSearchHit[]} */
  const hits = [];
  /** @type {Array<{pageNum: number, width: number, height: number}>} */
  const pageSizes = [];
  /** @type {SearchPage | undefined} */
  let lastHitPage;
  /** @param {SearchPage} page */
  const recordHitPage = (page) => {
    if (page === lastHitPage) return;
    pageSizes.push({ pageNum: page.pageNum, width: round(page.width), height: round(page.height) });
    lastHitPage = page;
  };
  const reuse = !!matchesByPage && pages.length === 1;
  /** @type {PageText | undefined} */
  let onlyPage;

  if (pages.some((page, index) => index > 0 && page.pageNum < pages[index - 1].pageNum)) {
    pages = pages.slice().sort((a, b) => a.pageNum - b.pageNum);
  }
  pages.forEach((page, pageIndex) => {
    if (page.textItems.some((item) => item.confidence !== undefined)) ocrPages.push(page.pageNum);
    const capture = direct && hits.length < direct.limit ? direct : undefined;
    const text = new PageText(page, exact, !!capture || reuse);
    if (reuse) onlyPage = text;
    if (exact ? !/\S/u.test(text.display) : !text.display) {
      emptyPages.push(page.pageNum);
      return;
    }
    compiled.forEach((query, queryIndex) => {
      let count = 0;
      const summary = summaries[queryIndex];
      const ranges = text.find(query, caseSensitive, wordMatches);
      if (capture) {
        for (const range of ranges) {
          if (summary.total + count >= capture.offset && hits.length < capture.limit) {
            hits.push(text.hit(range, queryIndex));
            recordHitPage(page);
          }
          count += 1;
        }
      } else {
        while (!ranges.next().done) count += 1;
      }
      if (count === 0) return;
      summary.total += count;
      summary.pages.push(page.pageNum);
      matchesByPage?.[queryIndex].push({ pageIndex, count });
    });
  });

  if (window && matchesByPage) {
    const { skipped, order } = roundRobinWindow(
      summaries.map((summary) => summary.total),
      window.offset,
      window.limit,
    );
    const slots = queries.map(() => /** @type {number[]} */ ([]));
    order.forEach((query, slot) => slots[query].push(slot));
    /** @type {Array<{pageIndex: number, query: number, skip: number, first: number, take: number}>} */
    const selected = [];
    slots.forEach((positions, query) => {
      let skip = skipped[query];
      let first = 0;
      for (const { pageIndex, count } of matchesByPage[query]) {
        if (first === positions.length) break;
        if (skip >= count) {
          skip -= count;
          continue;
        }
        const take = Math.min(count - skip, positions.length - first);
        selected.push({ pageIndex, query, skip, first, take });
        first += take;
        skip = 0;
      }
    });

    // Visit each selected page once, but place hits in their round-robin slots.
    selected.sort((a, b) => a.pageIndex - b.pageIndex);
    /** @type {PageText | undefined} */
    let current = onlyPage;
    for (const { pageIndex, query, skip, first, take } of selected) {
      const page = pages[pageIndex];
      if (current?.page !== page) current = new PageText(page, exact);
      recordHitPage(page);
      let remaining = skip;
      let slot = first;
      for (const range of current.find(compiled[query], caseSensitive, wordMatches)) {
        if (remaining > 0) {
          remaining -= 1;
          continue;
        }
        hits[slots[query][slot++]] = current.hit(range, query);
        if (slot === first + take) break;
      }
    }
  }

  return { queries: summaries, hits, pages: pageSizes, emptyPages, ocrPages };
}
