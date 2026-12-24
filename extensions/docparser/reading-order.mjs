// @ts-check

/** @typedef {import("./parse-output.mjs").DocumentItem} Item */
/** @typedef {Pick<Item,"x"|"y"|"width"|"height">} Rect */
/** @typedef {{items:Item[], top:number, bottom:number, paired:boolean}} Row */

/** @param {Rect} a @param {Rect} b */
export function rowOverlap(a, b) {
  const minimumHeight = Math.min(a.height, b.height);
  const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return minimumHeight > 0 ? overlap >= minimumHeight * 0.5 : Math.abs(a.y - b.y) < 1;
}

/** 0: within a word, 1: between words, 2: new line. @param {Item} previous @param {Item} item */
export function itemSeparator(previous, item) {
  if (!rowOverlap(previous, item)) return 2;
  const minimumHeight = Math.max(0, Math.min(previous.height, item.height));
  const gap = item.x - (previous.x + previous.width);
  if (gap < -Math.max(minimumHeight, 1)) return 2;
  return gap <= minimumHeight * 0.1 ? 0 : 1;
}

/** @param {number | undefined} rotation */
export function isHorizontal(rotation) {
  const degrees = (((rotation ?? 0) % 360) + 360) % 360;
  return degrees < 2 || degrees > 358;
}

/**
 * The common single-column case needs no sorting. A cached plain-text read
 * only needs the boxes if a page might need reflow. Short cells and numbers
 * alone are not evidence of parallel paragraphs.
 * @param {Item[]} items
 */
export function needsGeometry(items) {
  if (items.length < 2) return false;
  // At least two lines must reach each side. A single right-aligned page
  // number or heading should not force loading the geometry of a whole page.
  let left = Infinity;
  let right = -Infinity;
  let secondLeft = Infinity;
  let secondRight = -Infinity;
  for (const item of items) {
    if (item.confidence !== undefined) return true;
    if (!prose(item)) continue;
    secondLeft = Math.min(secondLeft, Math.max(left, item.x));
    secondRight = Math.max(secondRight, Math.min(right, item.x));
    left = Math.min(left, item.x);
    right = Math.max(right, item.x);
    if (secondRight - secondLeft > 5 * item.height) return true;
  }
  return false;
}

/** Require evidence of continuous text, rather than a code or a price.
 * @param {Item} item */
function prose(item) {
  return (
    item.width >= 5 * item.height &&
    item.text.length >= 6 &&
    (item.text.length >= 12 || /\s/u.test(item.text)) &&
    /\p{L}/u.test(item.text)
  );
}

/** @param {Item[]} items */
function physicalRows(items) {
  /** @type {Row[]} */
  const rows = [];
  for (const item of items.slice().sort((a, b) => a.y - b.y)) {
    const row = rows.at(-1);
    if (row && rowOverlap(row.items[0], item)) {
      row.items.push(item);
      row.bottom = Math.max(row.bottom, item.y + item.height);
    } else rows.push({ items: [item], top: item.y, bottom: item.y + item.height, paired: false });
  }
  for (const row of rows) {
    if (row.items.length === 1) continue;
    row.items.sort((a, b) => a.x - b.x);
    row.paired = row.items.some((item, index) => {
      if (!index) return false;
      const prev = row.items[index - 1];
      return item.x - (prev.x + prev.width) >= Math.min(prev.height, item.height);
    });
  }
  return rows;
}

/**
 * A gutter has to stay clear through the body, not just between two words.
 * Use the union of horizontal projections so indented lines still belong to
 * their column. Reject short aligned fields (tables, lists of prices).
 * @param {Item[]} items @param {number} height
 */
function columns(items, height) {
  if (items.length < 4) return;
  const byX = Array.from(items.keys()).sort((a, b) => items[a].x - items[b].x);
  let right = -Infinity;
  let lastColumn = 0;
  // Retain original row order within each column, even across font changes.
  const columnOf = new Uint32Array(items.length);
  for (const index of byX) {
    const item = items[index];
    if (right !== -Infinity && item.x - right >= height) lastColumn++;
    columnOf[index] = lastColumn;
    right = Math.max(right, item.x + item.width);
  }
  if (!lastColumn || (lastColumn + 1) * 2 > items.length) return;
  /** @type {Item[][]} */
  const groups = Array.from({ length: lastColumn + 1 }, () => []);
  for (let i = 0; i < items.length; i++) groups[columnOf[i]].push(items[i]);
  let latestTop = -Infinity;
  let earliestBottom = Infinity;
  for (const column of groups) {
    if (column.length < 2) return;
    let proseLines = 0;
    let lastY = -Infinity;
    for (const item of column) {
      if (item.y - lastY < height / 2 || !prose(item)) continue;
      lastY = item.y;
      if (++proseLines === 2) break;
    }
    if (proseLines < 2) return;
    latestTop = Math.max(latestTop, column[0].y);
    const last = column[column.length - 1];
    earliestBottom = Math.min(earliestBottom, last.y + last.height);
  }
  // An indented section starting below the preceding one is not a column.
  if (latestTop < earliestBottom) return groups;
}

/**
 * Separate headings/footers from parallel text. A row spanning the gutter
 * ends the section. Include intervening short lines and paragraph breaks
 * between paired rows rather than alternating columns at every paragraph.
 * @param {Item[]} items
 */
export function readingOrder(items) {
  if (!needsGeometry(items) || items.some((item) => !isHorizontal(item.rotation))) return items;
  const rows = physicalRows(items);
  const heights = items.map((item) => item.height).sort((a, b) => a - b);
  const height = Math.max(1, heights[heights.length >> 1]);
  let left = Infinity;
  let right = -Infinity;
  for (const item of items) {
    left = Math.min(left, item.x);
    right = Math.max(right, item.x + item.width);
  }
  const span = (right - left) * 0.6;
  /** @param {Row} row */
  const spanning = (row) => !row.paired && row.items.some((item) => item.width >= span);
  const ocr = items.some((item) => item.confidence !== undefined);
  /** @type {Item[]} */
  const ordered = [];
  let foundColumns = false;
  for (let start = 0; start < rows.length; ) {
    let end = start + 1;
    while (end < rows.length) {
      const current = rows[end];
      const previous = rows[end - 1];
      const gap = current.top - previous.bottom;
      if (spanning(current) || spanning(previous)) break;
      if (gap > height * 1.5 && (!previous.paired || !current.paired)) break;
      end++;
    }
    const block =
      end === start + 1 ? rows[start].items : rows.slice(start, end).flatMap((row) => row.items);
    const groups = columns(block, height);
    if (groups) {
      for (const group of groups) for (const item of group) ordered.push(item);
      foundColumns = true;
    } else {
      for (const item of block) ordered.push(item);
    }
    start = end;
  }
  // Preserve native layout (including table padding) when the geometry is
  // inconclusive. OCR and native items, however, may come from separate passes.
  // The parser's plain text may still alternate columns even if the source
  // items happen to be in reading order already.
  if (foundColumns || (ocr && ordered.some((item, index) => item !== items[index]))) return ordered;
  return items;
}

/** @param {import("./parse-output.mjs").DocumentPage} page */
export function inReadingOrder(page) {
  const textItems = readingOrder(page.textItems);
  if (textItems === page.textItems) return page;
  const parts = [];
  /** @type {Item | undefined} */
  let previous;
  for (const item of textItems) {
    if (!item.text) continue;
    if (previous) {
      const separator = itemSeparator(previous, item);
      if (separator === 2) {
        parts.push(
          item.y < previous.y || item.y - previous.y - previous.height > 1.5 * previous.height
            ? "\n\n"
            : "\n",
        );
      } else if (separator === 1 && !/\s$/u.test(previous.text) && !/^\s/u.test(item.text)) {
        parts.push(" ");
      }
    }
    parts.push(item.text);
    previous = item;
  }
  return { ...page, textItems, text: parts.join("") };
}
