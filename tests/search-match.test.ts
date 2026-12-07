import assert from "node:assert/strict";
import test from "node:test";

import {
  boundedLevenshtein,
  compileSearchQuery,
  fairShare,
  projectSearchPages,
  searchPages,
  type SearchItem,
  type SearchOptions,
  type SearchPage,
} from "../extensions/docparser/search-match.mjs";

const glob: SearchOptions = { match: "glob", caseSensitive: false, fuzzy: false };

function item(text: string, x: number, y: number, width: number, extra: Partial<SearchItem> = {}) {
  return { text, x, y, width, height: 10, ...extra };
}

/** One item per line, 20pt apart, so every item starts a new line. */
function lines(...texts: string[]): SearchPage {
  return page(texts.map((text, index) => item(text, 10, 10 + index * 20, text.length * 6)));
}

function page(textItems: SearchItem[], pageNum = 1): SearchPage {
  return { pageNum, width: 600, height: 800, textItems };
}

function search(
  pages: SearchPage[],
  queries: string[],
  options: Partial<SearchOptions> & { maxResults?: number } = {},
) {
  return searchPages(pages, queries, { ...glob, maxResults: 50, ...options });
}

test("glob matches whole words with * and ? wildcards", () => {
  const result = search(
    [lines("Квантовая криптография и квантовой связи. Квант.")],
    ["квант*", "квант", "кванто?ой", "крипто"],
  );
  assert.deepEqual(
    result.queries.map((summary) => summary.total),
    [3, 1, 1, 0],
  );
  assert.deepEqual(
    result.hits.filter((hit) => hit.query === 0).map((hit) => hit.text),
    ["Квантовая", "квантовой", "Квант"],
  );
});

test("a lone * matches exactly one word and wildcard-only globs are rejected", () => {
  const result = search([lines("протокол обмена ключами, протокол ключ")], ["протокол * ключ*"]);
  assert.deepEqual(
    result.hits.map((hit) => hit.text),
    ["протокол обмена ключами"],
  );
  assert.throws(() => compileSearchQuery("* ?", glob), /at least one letter or digit/);
});

test("folding treats ё as е, ignores case and accents, but keeps й distinct from и", () => {
  const result = search([lines("Ёлка ЕЛКА café мой мои")], ["елка", "cafe", "мой"]);
  assert.deepEqual(
    result.queries.map((summary) => summary.total),
    [2, 1, 1],
  );
  assert.equal(result.hits.find((hit) => hit.query === 2)?.text, "мой");
  assert.equal(search([lines("Ёлка")], ["елка"], { caseSensitive: true }).queries[0].total, 0);
});

test("decomposed й, ligatures, and soft hyphens inside words still match", () => {
  const result = search(
    [lines("мои\u0306 ﬁle crypto\u00ADgraphy")],
    ["мой", "file", "cryptography"],
  );
  assert.deepEqual(
    result.queries.map((summary) => summary.total),
    [1, 1, 1],
  );
});

test("words hyphenated across lines are joined, with one box per line", () => {
  const result = search([lines("триггер устанавлива-", "ется в ноль")], ["устанавливается"]);
  assert.equal(result.queries[0].total, 1);
  const [hit] = result.hits;
  assert.equal(hit.text, "устанавливается");
  assert.equal(hit.rects?.length, 2);
  assert.equal(hit.y, 10);
  assert.equal(hit.height, 30);
});

test("capitalized continuations keep their hyphen and hyphenated queries match joined words", () => {
  const result = search(
    [lines("город Санкт-", "Петербург и веб-", "сайт")],
    ["Санкт-Петербург", "веб-сайт"],
  );
  assert.deepEqual(
    result.hits.map((hit) => hit.text),
    ["Санкт-Петербург", "вебсайт"],
  );
});

test("phrases match across lines and punctuation between glob words", () => {
  const result = search([lines("Критический", "путь: алгоритм")], ["критический путь алгоритм"]);
  assert.equal(result.queries[0].total, 1);
  assert.equal(result.hits[0].text, "Критический путь: алгоритм");
});

test("letter-spaced glyph items form one word and separated items stay separate words", () => {
  const glyphs = [..."Квант"].map((char, index) => item(char, 10 + index * 6, 10, 6));
  const spaced = [item("ключ", 10, 40, 24), item("слово", 40, 40, 30)];
  const result = search([page([...glyphs, ...spaced])], ["квант", "ключслово", "ключ слово"]);
  assert.deepEqual(
    result.queries.map((summary) => summary.total),
    [1, 0, 1],
  );
  const [hit] = result.hits;
  assert.equal(hit.x, 10);
  assert.equal(hit.width, 30);
  assert.equal(hit.approximate, undefined);
});

test("native word boxes give exact boxes; OCR lines give labeled estimates", () => {
  const words = [
    { text: "Hello", x: 10, y: 10, width: 40, height: 10 },
    { text: "Pi", x: 56, y: 10, width: 14, height: 10 },
    { text: "world", x: 76, y: 10, width: 44, height: 10 },
  ];
  const native = search([page([item("Hello Pi world", 10, 10, 110, { words })])], ["pi"]);
  assert.deepEqual(
    [native.hits[0].x, native.hits[0].width, native.hits[0].source],
    [56, 14, "text"],
  );
  assert.equal(native.hits[0].approximate, undefined);

  const ocr = search([page([item("Hello Pi world", 10, 10, 140, { confidence: 0.87 })])], ["pi"]);
  const [hit] = ocr.hits;
  assert.equal(hit.source, "ocr");
  assert.equal(hit.confidence, 0.87);
  assert.equal(hit.approximate, true);
  assert.equal(hit.x, 70);
  assert.equal(hit.width, 20);
  assert.deepEqual(ocr.ocrPages, [1]);
});

test("a match that leaves out attached punctuation keeps the exact word box", () => {
  const words = [
    { text: "протоколы", x: 10, y: 10, width: 60, height: 10 },
    { text: "BB84,", x: 76, y: 10, width: 30, height: 10 },
  ];
  const result = search([page([item("протоколы BB84, B92", 10, 10, 120, { words })])], ["bb84"]);
  assert.deepEqual([result.hits[0].x, result.hits[0].width], [76, 30]);
  assert.equal(result.hits[0].approximate, undefined);
});

test("OCR lines of two columns are read column by column", () => {
  const ocr = { confidence: 0.9 };
  // Vision-style order: rows interleave the left and right columns.
  const interleaved = page([
    item("левая колонка устанавлива-", 10, 10, 150, ocr),
    item("правая колонка", 300, 10, 90, ocr),
    item("ется в ноль", 10, 25, 70, ocr),
    item("продолжение справа", 300, 25, 110, ocr),
  ]);
  const result = search([interleaved], ["устанавливается", "колонка ется"]);
  assert.deepEqual(
    result.queries.map((summary) => summary.total),
    [1, 0],
  );
  assert.equal(result.hits[0].after, " в ноль правая колонка продолжение справа");
});

test("substring matches inside words; glob does not", () => {
  const pages = [lines("квантовой fodhelper.exe,269")];
  assert.equal(search(pages, ["вант"]).queries[0].total, 0);
  const substring = search(pages, ["вант", "fodhelper.exe"], { match: "substring" });
  assert.deepEqual(
    substring.hits.map((hit) => hit.text),
    ["вант", "fodhelper.exe"],
  );
});

test("regex runs on the original text and reports invalid patterns", () => {
  const result = search([lines("годы 2025 и 1999, Ёж")], ["\\d{4}", "^годы"], { match: "regex" });
  assert.deepEqual(
    result.hits.map((hit) => hit.text),
    ["годы", "2025", "1999"],
  );
  assert.equal(search([lines("Ёж")], ["еж"], { match: "regex" }).queries[0].total, 0);
  assert.throws(
    () => compileSearchQuery("(", { ...glob, match: "regex" }),
    /Invalid regular expression/,
  );
});

test("fuzzy is opt-in, labels hits, and never relaxes numbers or short words", () => {
  const pages = [lines("криптогрофия 2024 кот")];
  assert.equal(search(pages, ["криптография"]).queries[0].total, 0);
  const result = search(pages, ["криптография", "2025", "кит"], { fuzzy: true });
  assert.deepEqual(
    result.queries.map((summary) => summary.total),
    [1, 0, 0],
  );
  assert.equal(result.hits[0].fuzzy, true);
  assert.throws(() => compileSearchQuery("x", { ...glob, match: "regex", fuzzy: true }), /glob/);
});

test("totals cover every match while maxResults is shared fairly between queries", () => {
  const pages = [1, 2, 3, 4].map((pageNum) =>
    page([item("alpha alpha alpha", 10, 10, 100)], pageNum),
  );
  pages.push(page([item("beta", 10, 10, 30)], 5));
  const result = search(pages, ["alpha", "beta"], { maxResults: 4 });
  assert.deepEqual(result.queries, [
    { total: 12, pages: [1, 2, 3, 4] },
    { total: 1, pages: [5] },
  ]);
  assert.equal(result.hits.length, 4);
  assert.equal(result.hits.filter((hit) => hit.query === 1).length, 1);
  assert.equal(result.truncatedByCount, true);
  assert.deepEqual(fairShare([10, 1, 0, 3], 7), [3, 1, 0, 3]);
});

test("pages without text are reported and page sizes are returned for hit pages", () => {
  const result = search([page([], 1), page([item("  ", 0, 0, 1)], 2), lines("ключ")], ["ключ"]);
  assert.deepEqual(result.emptyPages, [1, 2]);
  assert.deepEqual(result.pages, [{ pageNum: 1, width: 600, height: 800 }]);
});

test("hits carry bounded context and match text", () => {
  const filler = "слово ".repeat(30);
  const result = search([lines(`${filler}ключ ${filler}`)], ["ключ"]);
  const [hit] = result.hits;
  assert.ok(hit.before.startsWith("…слово"));
  assert.ok(hit.before.endsWith("слово "));
  assert.ok(hit.after.startsWith(" слово"));
  assert.ok(hit.after.endsWith("слово…"));
  assert.ok(hit.before.length <= 82 && hit.after.length <= 82);

  const long = search([lines("x".repeat(5_000))], ["x*"]);
  assert.equal(long.hits[0].text.length, 201);
});

test("cached page projections are validated", () => {
  const projected = projectSearchPages([
    {
      pageNum: 1,
      width: 10,
      height: 10,
      text: "ignored",
      textItems: [{ text: "a", x: 0, y: 0, width: 1, height: 1, fontName: "F", words: [] }],
    },
  ]);
  assert.deepEqual(projected[0].textItems, [{ text: "a", x: 0, y: 0, width: 1, height: 1 }]);
  assert.throws(() => projectSearchPages([{ pageNum: 1, width: 1, height: 1 }]), /textItems/);
});

test("boundedLevenshtein respects maxCost and computes distance", () => {
  assert.equal(boundedLevenshtein("fodhelper", "fodhelper", 2), 0);
  assert.equal(boundedLevenshtein("fodhelper", "fodhelpr", 2), 1);
  assert.equal(boundedLevenshtein("fodhelper", "fodhxxypr", 2), 3);
});
