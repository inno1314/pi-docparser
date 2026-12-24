import assert from "node:assert/strict";
import test from "node:test";

import {
  boundedLevenshtein,
  compileSearchQuery,
  roundRobinWindow,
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
  options: Partial<SearchOptions> & { window?: { offset: number; limit: number } } = {},
) {
  return searchPages(pages, queries, { ...glob, window: { offset: 0, limit: 50 }, ...options });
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

test("native columns respect spanning headings and keep cross-line boxes and pagination", () => {
  const section = page([
    item("A heading across the page", 25, 10, 510),
    item("A keeper checks", 25, 24, 160),
    item("A driver checks", 305, 23, 140),
    item("the front gate", 25, 40, 130),
    item("the rear door", 305, 39, 130),
    item("Next paragraph", 25, 106, 170),
    item("Another paragraph", 305, 105, 150),
    item("Notes spanning both columns", 25, 127, 490),
    item("First final line", 25, 140, 180),
    item("First appendix line", 305, 139, 165),
    item("Second final line", 25, 155, 175),
    item("Last appendix line", 305, 154, 150),
    item("Page 3", 25, 780, 40),
  ]);
  const result = search(
    [section],
    ["keeper checks the front", "checks A driver", "rear door Another", "columns First final"],
  );
  assert.deepEqual(
    result.queries.map((q) => q.total),
    [1, 0, 1, 1],
  );
  assert.deepEqual(
    result.hits[0].rects?.map((rect) => rect.y),
    [24, 40],
  );
  assert.equal(result.hits[1].x, 305);
  const hits = search([section], ["paragraph"], { window: { offset: 1, limit: 1 } });
  assert.equal(hits.hits[0].y, 105);
  assert.match(
    hits.hits[0].after,
    /Notes spanning both columns First final line Second final line First appendix/,
  );
});

test("three columns of staggered prose do not mix the next column into a sentence", () => {
  const items = [0, 1, 2].flatMap((n) => [
    item(`Left line ${n}`, 10, 20 + n * 18, 140),
    item(`Middle line ${n}`, 210, 22 + n * 18, 150),
    item(`Right line ${n}`, 410, 19 + n * 18, 155),
  ]);
  const result = search(
    [page(items)],
    ["line 0 Left line 1", "line 0 Middle line 1", "line 0 Right line 1", "line 0 Middle line 0"],
  );
  assert.deepEqual(
    result.queries.map((q) => q.total),
    [1, 1, 1, 0],
  );
});

test("a mixed page interleaves native headings, scanned paragraphs and the native footer by position", () => {
  const mixed = page([
    item("Section four", 30, 10, 180),
    item("Notes and dates", 30, 80, 150),
    item("Archive footer", 30, 700, 110),
    item("Greenhouse", 30, 40, 130, { confidence: 0.91 }),
    item("Morning round", 30, 110, 210, { confidence: 0.98 }),
  ]);
  const results = search(
    [mixed],
    [
      "Section four Greenhouse",
      "Greenhouse Notes",
      "dates Morning",
      "round Archive",
      "footer Greenhouse",
    ],
  );
  assert.deepEqual(
    results.queries.map((q) => q.total),
    [1, 1, 1, 1, 0],
  );
  assert.equal(results.hits[3].source, "ocr");
  assert.deepEqual(
    results.hits[3].rects?.map((rect) => rect.y),
    [110, 700],
  );
  const footer = search([mixed], ["Archive footer"], { match: "exact" }).hits[0];
  assert.equal(footer.source, "text");
  assert.match(footer.before, /Morning round\n$/);
});

test("columns of numbers and short labels still read across rows for native text and OCR", () => {
  for (const options of [{}, { confidence: 0.92 }]) {
    const entries = [0, 1, 2, 3].flatMap((n) => [
      item(`Reference ${n}`, 10, 30 + n * 20, 80, options),
      item(`${10 + n}.21`, 130, 30 + n * 20, 45, options),
      item(`Lot ${n}`, 290, 30 + n * 20, 55, options),
    ]);
    const result = search([page(entries)], ["Reference 1 11.21 Lot 1", "Reference 1 Reference 2"]);
    assert.deepEqual(
      result.queries.map((q) => q.total),
      [1, 0],
    );
  }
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

test("exact matches literal punctuation, case, and Unicode without folding", () => {
  const pages = [lines("AB-123 AB123 AB—123 ab-123 XAB-123Y C++ C a+b abc Ё й é ﬁ")];
  const queries = ["AB-123", "C++", "a+b", "е", "и", "e", "fi"];
  const options = { match: "exact", caseSensitive: true } as const;
  const result = search(pages, queries, options);
  assert.deepEqual(
    result.queries.map(({ total }) => total),
    [2, 1, 1, 0, 0, 0, 0],
  );
  assert.deepEqual(
    result.hits.map(({ text }) => text),
    ["AB-123", "C++", "a+b", "AB-123"],
  );

  const insensitive = search(pages, [...queries, "ё"], { ...options, caseSensitive: false });
  assert.deepEqual(
    insensitive.queries.map(({ total }) => total),
    [3, 1, 1, 0, 0, 0, 0, 1],
  );
  assert.throws(() => compileSearchQuery(" \t", { ...glob, ...options }), /must not be blank/);
});

test("exact uses geometric separators but preserves raw text and page boundaries", () => {
  const pages = [
    page([
      item("AB", 10, 10, 12),
      item("-123", 22, 10, 24),
      item("x  y\t", 55, 10, 30),
      item("z\u00AD-", 10, 30, 18),
      item("last", 10, 50, 24),
    ]),
    page([item("next", 10, 10, 24)], 2),
  ];
  const queries = [
    "AB-123 x",
    "  y\tz",
    " y z",
    "z\u00AD-\nlast",
    "z-last",
    "last\nnext",
    "AB-123  ",
  ];
  const result = search(pages, queries, { match: "exact", caseSensitive: true });
  assert.deepEqual(
    result.queries.map(({ total }) => total),
    [1, 1, 0, 1, 0, 0, 0],
  );
  assert.deepEqual(
    result.hits.map(({ text }) => text),
    ["AB-123 x", "  y\tz", "z\u00AD-\nlast"],
  );
  assert.equal(result.hits[1].after, "\u00AD-\nlast");
  assert.deepEqual(result.hits[2].rects, [
    { x: 10, y: 30, width: 18, height: 10 },
    { x: 10, y: 50, width: 24, height: 10 },
  ]);
});

test("exact counts non-overlapping occurrences and preserves combining marks", () => {
  const result = search([lines("aaaaa e\u0301 é")], ["aa", "e", "é"], {
    match: "exact",
    caseSensitive: true,
  });
  assert.deepEqual(
    result.queries.map(({ total }) => total),
    [2, 1, 1],
  );
  assert.equal(result.hits[1].text, "e");
  assert.equal(result.hits[1].after, "\u0301 é");
});

test("regex uses the reconstructed display and ignores blank matches", () => {
  const result = search(
    [lines("годы  2025 и 1999, Ёж пере-", "нос")],
    ["\\d{4}", "^годы 2025", "перенос", "\\s+|(?=\\d)"],
    { match: "regex" },
  );
  assert.deepEqual(
    result.hits.map((hit) => hit.text),
    ["2025", "годы 2025", "перенос", "1999"],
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

test("fuzzy ranges interleave with exact ranges without replacing overlaps", () => {
  const result = search(
    [lines("alphx alphx stop alphx alpha alpha stop alphx alphx")],
    ["alpha alpha"],
    { fuzzy: true },
  );
  assert.deepEqual(
    result.hits.map(({ text, fuzzy }) => [text, fuzzy]),
    [
      ["alphx alphx", true],
      ["alpha alpha", undefined],
      ["alphx alphx", true],
    ],
  );
});

test("a fuzzy overlap discarded for an exact match does not consume the next phrase", () => {
  const result = search([lines("test test tast tast")], ["test test"], { fuzzy: true });
  assert.deepEqual(
    result.hits.map((hit) => hit.text),
    ["test test", "tast tast"],
  );
});

test("folded expansions cannot repeat a source span across pages of excerpts", () => {
  const result = search([lines("ﬀ f")], ["f"], {
    match: "substring",
    window: { offset: 1, limit: 1 },
  });
  assert.equal(result.queries[0].total, 2);
  assert.equal(result.hits[0].text, "f");
});

test("excerpt boundaries keep Unicode code points intact", () => {
  const pair = String.fromCodePoint(0x10400);
  const text = "a".repeat(199) + pair;
  const left = "b".repeat(79);
  const right = "c".repeat(79);
  const [hit] = search([lines(pair + left + text + right + pair)], [text], {
    match: "exact",
    caseSensitive: true,
  }).hits;
  assert.equal(hit.before, "…" + left);
  assert.equal(hit.text, "a".repeat(199) + "…");
  assert.equal(hit.after, right + "…");
});

test("summary and all hit windows count every query on every page", () => {
  const pages = [
    page([item("alpha alpha", 10, 10, 100)], 4),
    page([item("beta", 10, 10, 30, { confidence: 0.9 })], 5),
    lines("alpha gamma"),
    page([item("gamma gamma", 10, 10, 80)], 2),
    page([], 3),
  ];
  const queries = ["alpha", "beta", "gamma", "alpha"];
  const summary = searchPages(pages, queries, glob);
  assert.deepEqual(summary, {
    queries: [
      { total: 3, pages: [1, 4] },
      { total: 1, pages: [5] },
      { total: 3, pages: [1, 2] },
      { total: 3, pages: [1, 4] },
    ],
    hits: [],
    pages: [],
    emptyPages: [3],
    ocrPages: [5],
  });

  const full = search(pages, queries);
  assert.deepEqual(
    full.hits.map(({ query, pageNum }) => [query, pageNum]),
    [
      [0, 1],
      [1, 5],
      [2, 1],
      [3, 1],
      [0, 4],
      [2, 2],
      [3, 4],
      [0, 4],
      [2, 2],
      [3, 4],
    ],
  );
  assert.ok(full.hits[4].x < full.hits[7].x);
  assert.ok(full.hits[5].x < full.hits[8].x);

  const continued: typeof full.hits = [];
  for (const [offset, limit] of [
    [0, 2],
    [2, 1],
    [3, 5],
    [8, 2],
    [10, 2],
    [11, 2],
  ]) {
    const result = search(pages, queries, { window: { offset, limit } });
    assert.deepEqual(result.queries, summary.queries);
    assert.deepEqual(result.hits, full.hits.slice(offset, offset + limit));
    continued.push(...result.hits);
  }
  assert.deepEqual(continued, full.hits);
});

test("a single-query window preserves repaired text and geometry while counting later pages", () => {
  const withSoftHyphen = page(
    [item("\t\u2009cafe\u0301\u00AD  ", 10, 10, 60), item("\u200Bﬁle\t\ta𐐀 \t ", 10, 30, 60)],
    2,
  );
  const split = page([item("CAFÉ", 10, 10, 24), item("-", 34, 10, 6), item("file", 10, 30, 30)], 3);
  const trailing = page([item("cafefile", 10, 10, 48)], 4);
  const result = search([trailing, split, lines("caféﬁle"), withSoftHyphen], ["cafefile"], {
    window: { offset: 1, limit: 2 },
  });
  assert.deepEqual(result.queries, [{ total: 4, pages: [1, 2, 3, 4] }]);
  assert.deepEqual(
    result.hits.map(({ text, after }) => [text, after]),
    [
      ["cafe\u0301ﬁle", " a𐐀"],
      ["CAFÉfile", ""],
    ],
  );
  assert.deepEqual(result.hits[0].rects, [
    { x: 10, y: 10, width: 50, height: 10 },
    { x: 16.67, y: 30, width: 20, height: 10 },
  ]);
  assert.deepEqual(result.hits[1].rects, [
    { x: 10, y: 10, width: 24, height: 10 },
    { x: 10, y: 30, width: 30, height: 10 },
  ]);
  assert.deepEqual(
    result.pages.map(({ pageNum }) => pageNum),
    [2, 3],
  );
});

test("round-robin windows cross partial rounds and exhausted groups", () => {
  const counts = [3, 1, 0, 2];
  assert.deepEqual(roundRobinWindow(counts, 0, 2), { skipped: [0, 0, 0, 0], order: [0, 1] });
  assert.deepEqual(roundRobinWindow(counts, 2, 2), { skipped: [1, 1, 0, 0], order: [3, 0] });
  assert.deepEqual(roundRobinWindow(counts, 4, 2), { skipped: [2, 1, 0, 1], order: [3, 0] });
  assert.deepEqual(roundRobinWindow(counts, 6, 2), { skipped: counts, order: [] });
  assert.deepEqual(roundRobinWindow(counts, 20, 2), { skipped: counts, order: [] });
  assert.deepEqual(roundRobinWindow(counts, 1, 0), { skipped: [1, 0, 0, 0], order: [] });
  assert.deepEqual(roundRobinWindow([0, 0], 5, 2), { skipped: [0, 0], order: [] });
  assert.deepEqual(roundRobinWindow([], 5, 2), { skipped: [], order: [] });

  const deep = 1_000_000_000_000;
  assert.deepEqual(roundRobinWindow([deep + 3, 1, deep + 2], 2 * deep + 2, 4), {
    skipped: [deep + 1, 1, deep],
    order: [2, 0, 2, 0],
  });
});

test("a deep document window selects only the remaining hit pages", () => {
  const pages = [lines("alpha ".repeat(1_000)), page([item("beta alpha beta", 10, 10, 90)], 2)];
  const result = search(pages, ["alpha", "beta"], { window: { offset: 1_002, limit: 2 } });
  assert.deepEqual(result.queries, [
    { total: 1_001, pages: [1, 2] },
    { total: 2, pages: [2] },
  ]);
  assert.deepEqual(
    result.hits.map(({ query, pageNum }) => [query, pageNum]),
    [[0, 2]],
  );
  assert.deepEqual(result.pages, [{ pageNum: 2, width: 600, height: 800 }]);
});

test("pages without text are reported and page sizes are returned for hit pages", () => {
  const result = search(
    [page([], 1), page([item("  ", 0, 0, 1)], 2), page([item("ключ", 10, 10, 24)], 3)],
    ["ключ"],
  );
  assert.deepEqual(result.emptyPages, [1, 2]);
  assert.deepEqual(result.pages, [{ pageNum: 3, width: 600, height: 800 }]);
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

test("boundedLevenshtein respects maxCost and computes distance", () => {
  const middle = "подготовка".repeat(48);
  assert.equal(boundedLevenshtein(`a${middle}bc`, middle, 3), 3);
  assert.equal(boundedLevenshtein(middle, `a${middle}bc`, 3), 3);
  assert.equal(boundedLevenshtein(`a${middle}bc`, `${middle}def`, 3), 4);
  assert.equal(boundedLevenshtein("same", "some", 0), 1);
  assert.equal(boundedLevenshtein("", "x", 1), 1);
  assert.equal(boundedLevenshtein("fodhelper", "fodhelper", 2), 0);
  assert.equal(boundedLevenshtein("fodhelper", "fodhelpr", 2), 1);
  assert.equal(boundedLevenshtein("fodhelper", "fodhxxypr", 2), 3);
});
