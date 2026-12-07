// @ts-check

/**
 * Keyword search over parsed pages.
 *
 * Each page becomes one display stream: text items in parser order, joined
 * with a space on the same row, glued when the gap is narrower than a space,
 * and joined with a line break otherwise. Line-break hyphenation is removed.
 * Every display code unit maps back to its text item and offset, so a match
 * resolves to word boxes (native text) or a proportional slice of the item
 * (OCR lines). Glob and substring queries run on a folded copy of the stream
 * (case, ё/е, diacritics, compatibility forms, dashes, quotes).
 */

/**
 * @typedef {{ x: number, y: number, width: number, height: number }} SearchRect
 * @typedef {SearchRect & { text: string }} SearchWord
 * @typedef {SearchWord & { confidence?: number, rotation?: number, words?: SearchWord[] }} SearchItem
 * @typedef {{ pageNum: number, width: number, height: number, textItems: SearchItem[] }} SearchPage
 * @typedef {"glob" | "substring" | "regex"} SearchMatchMode
 * @typedef {{ match: SearchMatchMode, caseSensitive: boolean, fuzzy: boolean }} SearchOptions
 * @typedef {{ pattern?: RegExp, literal?: string }} FuzzyToken
 * @typedef {{ regex: RegExp, folded: boolean, fuzzyTokens?: FuzzyToken[] }} CompiledQuery
 * @typedef {{ start: number, end: number, fuzzy: boolean }} DisplayRange
 * @typedef {{ text: string, starts: Int32Array, ends: Int32Array }} FoldedStream
 */

export const SEARCH_MATCH_MODES = /** @type {const} */ (["glob", "substring", "regex"]);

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
const COMBINING_MARK = /\p{M}/u;
const LINE_BREAK_HYPHENS = new Set(["-", "\u2010", "\u2011"]);
const DASHES = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/u;
const DOUBLE_QUOTES = /[\u00AB\u00BB\u201C-\u201F\u2033\u301D\u301E\uFF02]/u;
const SINGLE_QUOTES = /[\u2018-\u201B\u2032]/u;
const REGEX_SYNTAX = /[\\^$.*+?()[\]{}|/]/gu;
const FOLD_CACHE_MAX = 4096;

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
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMinimum = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      current[j] = cost;
      if (cost < rowMinimum) rowMinimum = cost;
    }
    if (rowMinimum > maxCost) return maxCost + 1;
    previous = current;
  }
  return previous[b.length];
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

/** @param {string} text */
function firstVisibleChar(text) {
  for (const char of text) {
    if (!WHITESPACE.test(char) && !IGNORABLE.test(char)) return char;
  }
  return undefined;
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

/** @param {string} text @param {FuzzyToken[]} tokens @returns {Array<{start: number, end: number}>} */
function fuzzyTokenRanges(text, tokens) {
  const words = [...text.matchAll(/[\p{L}\p{N}]+/gu)];
  /** @type {Array<{start: number, end: number}>} */
  const ranges = [];
  for (let index = 0; index + tokens.length <= words.length; ) {
    let exact = true;
    let matched = true;
    for (let offset = 0; offset < tokens.length; offset += 1) {
      const word = words[index + offset][0];
      const token = tokens[offset];
      if (token.pattern) {
        if (!token.pattern.test(word)) matched = false;
      } else if (word !== token.literal) {
        exact = false;
        if (!isFuzzyWordMatch(word, /** @type {string} */ (token.literal))) matched = false;
      }
      if (!matched) break;
    }
    if (matched && !exact) {
      const last = words[index + tokens.length - 1];
      ranges.push({
        start: /** @type {number} */ (words[index].index),
        end: /** @type {number} */ (last.index) + last[0].length,
      });
      index += tokens.length;
    } else index += 1;
  }
  return ranges;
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
  constructor(page) {
    this.page = page;
    /** @type {string[]} */
    const units = [];
    /** @type {number[]} */
    const items = [];
    /** @type {number[]} */
    const offsets = [];
    let pending = 0;
    let softHyphen = false;
    /** @type {SearchItem | undefined} */
    let previous;

    readingOrder(page.textItems).forEach((index) => {
      const item = page.textItems[index];
      const first = firstVisibleChar(item.text);
      if (first === undefined) return;
      if (previous) {
        let separator = itemSeparator(previous, item);
        if (separator === 2 && LETTER.test(first)) {
          const last = units.at(-1) ?? "";
          if (softHyphen) {
            separator = 0;
            pending = 0;
          } else if (LINE_BREAK_HYPHENS.has(last) && LETTER.test(units.at(-2) ?? "")) {
            // A lowercase continuation is a split word; an uppercase one is a compound.
            if (LOWERCASE_LETTER.test(first)) {
              units.pop();
              items.pop();
              offsets.pop();
            }
            separator = 0;
            pending = 0;
          }
        }
        if (separator > pending) pending = separator;
      }
      softHyphen = false;
      let offset = 0;
      for (const char of item.text) {
        const at = offset;
        offset += char.length;
        if (WHITESPACE.test(char)) {
          if (pending < 1) pending = 1;
          continue;
        }
        if (IGNORABLE.test(char)) {
          if (char === "\u00AD") softHyphen = true;
          continue;
        }
        if (pending && units.length > 0) {
          units.push(pending === 2 ? "\n" : " ");
          items.push(-1);
          offsets.push(-1);
        }
        pending = 0;
        softHyphen = false;
        for (let unit = 0; unit < char.length; unit += 1) {
          units.push(char[unit]);
          items.push(index);
          offsets.push(at + unit);
        }
      }
      previous = item;
    });

    this.display = units.join("");
    this.items = Int32Array.from(items);
    this.offsets = Int32Array.from(offsets);
    /** @type {[FoldedStream | undefined, FoldedStream | undefined]} */
    this.foldedStreams = [undefined, undefined];
  }

  /** @param {boolean} caseSensitive @returns {FoldedStream} */
  folded(caseSensitive) {
    const slot = caseSensitive ? 1 : 0;
    const existing = this.foldedStreams[slot];
    if (existing) return existing;
    const display = this.display;
    let text = "";
    /** @type {number[]} */
    const starts = [];
    /** @type {number[]} */
    const ends = [];
    for (let index = 0; index < display.length; ) {
      const char = String.fromCodePoint(/** @type {number} */ (display.codePointAt(index)));
      const end = index + char.length;
      if (composesShortI(text, char)) {
        text = withShortI(text);
        ends[ends.length - 1] = end;
      } else {
        const folded = char === " " || char === "\n" ? char : foldChar(char, caseSensitive);
        for (let unit = 0; unit < folded.length; unit += 1) {
          starts.push(index);
          ends.push(end);
        }
        text += folded;
      }
      index = end;
    }
    const stream = { text, starts: Int32Array.from(starts), ends: Int32Array.from(ends) };
    this.foldedStreams[slot] = stream;
    return stream;
  }

  /**
   * Returns non-overlapping display ranges in stream order.
   * @param {CompiledQuery} query
   * @param {boolean} caseSensitive
   * @returns {DisplayRange[]}
   */
  find(query, caseSensitive) {
    const stream = query.folded ? this.folded(caseSensitive) : undefined;
    const text = stream ? stream.text : this.display;
    /** @type {DisplayRange[]} */
    const ranges = [];
    /** @param {number} start @param {number} end @param {boolean} fuzzy */
    const add = (start, end, fuzzy) => {
      const range = this.toDisplay(stream, start, end);
      if (range) ranges.push({ ...range, fuzzy });
    };
    const regex = query.regex;
    regex.lastIndex = 0;
    for (let match = regex.exec(text); match; match = regex.exec(text)) {
      if (match[0].length === 0) {
        const code = text.codePointAt(regex.lastIndex) ?? 0;
        regex.lastIndex += code > 0xffff ? 2 : 1;
        continue;
      }
      add(match.index, match.index + match[0].length, false);
    }
    if (!query.fuzzyTokens) return ranges;

    const exact = ranges.slice();
    for (const range of fuzzyTokenRanges(text, query.fuzzyTokens)) {
      const display = this.toDisplay(stream, range.start, range.end);
      if (!display) continue;
      if (exact.some((hit) => hit.start < display.end && display.start < hit.end)) continue;
      ranges.push({ ...display, fuzzy: true });
    }
    return ranges.sort((a, b) => a.start - b.start);
  }

  /**
   * Maps a stream range to a trimmed display range.
   * @param {FoldedStream | undefined} stream
   * @param {number} start
   * @param {number} end
   */
  toDisplay(stream, start, end) {
    const display = this.display;
    let from = stream ? stream.starts[start] : start;
    let to = stream ? stream.ends[end - 1] : end;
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
    /** @type {Map<number, {from: number, to: number}>} */
    const spans = new Map();
    for (let index = range.start; index < range.end; index += 1) {
      const item = this.items[index];
      if (item < 0) continue;
      const offset = this.offsets[index];
      const span = spans.get(item);
      if (span) span.to = offset + 1;
      else spans.set(item, { from: offset, to: offset + 1 });
    }

    /** @type {SearchRect[]} */
    const rects = [];
    let approximate = false;
    /** @type {number | undefined} */
    let confidence;
    for (const [index, span] of spans) {
      const item = this.page.textItems[index];
      const box = itemRangeBox(item, span.from, span.to);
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
    const flat = (/** @type {string} */ value) => value.replace(/\n/gu, " ");
    let text = display.slice(range.start, range.end);
    if (text.length > MATCH_TEXT_MAX_CHARS) text = `${text.slice(0, MATCH_TEXT_MAX_CHARS)}…`;
    const beforeStart = Math.max(0, range.start - CONTEXT_CHARS);
    let before = display.slice(beforeStart, range.start);
    if (beforeStart > 0) {
      const cut = before.search(/\s/u);
      before = `…${cut >= 0 ? before.slice(cut + 1) : before}`;
    }
    const afterEnd = Math.min(display.length, range.end + CONTEXT_CHARS);
    let after = display.slice(range.end, afterEnd);
    if (afterEnd < display.length) {
      const cut = after.search(/\s\S*$/u);
      after = `${cut >= 0 ? after.slice(0, cut) : after}…`;
    }

    /** @type {import("./types.ts").NativeSearchHit} */
    const hit = {
      query,
      pageNum: this.page.pageNum,
      text: flat(text),
      before: flat(before),
      after: flat(after),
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
 * Splits `limit` across queries so frequent queries cannot crowd out rare ones.
 * @param {number[]} available
 * @param {number} limit
 */
export function fairShare(available, limit) {
  const allocation = available.map(() => 0);
  let remaining = limit;
  let active = available.map((_, index) => index).filter((index) => available[index] > 0);
  while (remaining > 0 && active.length > 0) {
    const share = Math.max(1, Math.floor(remaining / active.length));
    for (const index of active) {
      const granted = Math.min(share, available[index] - allocation[index], remaining);
      allocation[index] += granted;
      remaining -= granted;
      if (remaining === 0) break;
    }
    active = active.filter((index) => allocation[index] < available[index]);
  }
  return allocation;
}

/**
 * Searches every page for every query. Totals and page lists are complete;
 * detailed hits are bounded by `maxResults` and shared fairly between queries.
 * @param {SearchPage[]} pages
 * @param {string[]} queries
 * @param {SearchOptions & { maxResults: number }} options
 */
export function searchPages(pages, queries, options) {
  const compiled = queries.map((query) => compileSearchQuery(query, options));
  const summaries = queries.map(() => ({ total: 0, pages: /** @type {number[]} */ ([]) }));
  /** @type {Array<Array<DisplayRange & { page: number }>>} */
  const kept = queries.map(() => []);
  /** @type {number[]} */
  const emptyPages = [];
  /** @type {number[]} */
  const ocrPages = [];

  pages.forEach((page, pageIndex) => {
    if (page.textItems.some((item) => item.confidence !== undefined)) ocrPages.push(page.pageNum);
    const text = new PageText(page);
    if (!text.display) {
      emptyPages.push(page.pageNum);
      return;
    }
    compiled.forEach((query, queryIndex) => {
      const ranges = text.find(query, options.caseSensitive);
      if (ranges.length === 0) return;
      const summary = summaries[queryIndex];
      summary.total += ranges.length;
      summary.pages.push(page.pageNum);
      const bucket = kept[queryIndex];
      for (const range of ranges) {
        if (bucket.length >= options.maxResults) break;
        bucket.push({ ...range, page: pageIndex });
      }
    });
  });

  const allocation = fairShare(
    kept.map((bucket) => bucket.length),
    options.maxResults,
  );
  const selected = kept
    .flatMap((bucket, query) =>
      bucket.slice(0, allocation[query]).map((ref) => ({ ...ref, query })),
    )
    .sort((a, b) => a.page - b.page || a.start - b.start || a.query - b.query);

  /** @type {import("./types.ts").NativeSearchHit[]} */
  const hits = [];
  /** @type {Array<{pageNum: number, width: number, height: number}>} */
  const pageSizes = [];
  /** @type {PageText | undefined} */
  let current;
  for (const ref of selected) {
    if (current?.page !== pages[ref.page]) {
      const page = pages[ref.page];
      current = new PageText(page);
      pageSizes.push({
        pageNum: page.pageNum,
        width: round(page.width),
        height: round(page.height),
      });
    }
    hits.push(current.hit(ref, ref.query));
  }
  const total = summaries.reduce((sum, summary) => sum + summary.total, 0);
  return {
    queries: summaries,
    hits,
    pages: pageSizes,
    emptyPages,
    ocrPages,
    truncatedByCount: total > hits.length,
  };
}

/** @param {unknown} value @param {string} label */
function record(value, label) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} must be an object.`);
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {unknown} value @param {string} label */
function finite(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`${label} must be finite.`);
  return value;
}

/** @param {unknown} value @param {string} label */
function string(value, label) {
  if (typeof value !== "string") throw new Error(`${label} must be a string.`);
  return value;
}

/** @param {unknown} value @param {string} label @returns {SearchWord} */
function projectWord(value, label) {
  const word = record(value, label);
  return {
    text: string(word.text, `${label}.text`),
    x: finite(word.x, `${label}.x`),
    y: finite(word.y, `${label}.y`),
    width: finite(word.width, `${label}.width`),
    height: finite(word.height, `${label}.height`),
  };
}

/**
 * Projects parser pages (or a cached copy) to the fields search uses.
 * Throws on malformed input.
 * @param {unknown} value
 * @returns {SearchPage[]}
 */
export function projectSearchPages(value) {
  if (!Array.isArray(value)) throw new Error("pages must be an array.");
  return value.map((rawPage, pageIndex) => {
    const page = record(rawPage, `page ${pageIndex}`);
    if (!Array.isArray(page.textItems)) throw new Error(`page ${pageIndex}.textItems is invalid.`);
    return {
      pageNum: finite(page.pageNum, `page ${pageIndex}.pageNum`),
      width: finite(page.width, `page ${pageIndex}.width`),
      height: finite(page.height, `page ${pageIndex}.height`),
      textItems: page.textItems.map((rawItem, itemIndex) => {
        const label = `page ${pageIndex} item ${itemIndex}`;
        const item = record(rawItem, label);
        /** @type {SearchItem} */
        const projected = projectWord(item, label);
        if (item.confidence !== undefined)
          projected.confidence = finite(item.confidence, `${label}.confidence`);
        if (item.rotation !== undefined && item.rotation !== 0)
          projected.rotation = finite(item.rotation, `${label}.rotation`);
        if (Array.isArray(item.words) && item.words.length > 0)
          projected.words = item.words.map((word, wordIndex) =>
            projectWord(word, `${label}.words[${wordIndex}]`),
          );
        return projected;
      }),
    };
  });
}
