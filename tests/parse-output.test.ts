import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";

import {
  projectDocumentPages,
  projectPage,
  recoverDocumentPages,
  streamParseOutput,
  writeParseOutputFile,
} from "../extensions/docparser/parse-output.mjs";

function sampleResult() {
  return {
    pages: [
      {
        pageNum: 1,
        width: 612,
        height: 792,
        text: "control:\u0000\n pair:😀 lone:\ud800 end",
        markdown: "upstream-only",
        textItems: [
          {
            text: 'quote:" slash:\\ tabs:\t 😀 \udc00',
            x: 1.25,
            y: 2,
            width: 3,
            height: 4,
            fontName: "Example",
            fontSize: 12,
            confidence: 0.9,
            fontHeight: 99,
            words: [{ text: "ignored" }],
            bytes: Buffer.from("ignored"),
          },
          {
            text: "optional-invalid",
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            fontName: 10,
            fontSize: Number.NaN,
            confidence: Number.POSITIVE_INFINITY,
          },
        ],
      },
    ],
    text: "aggregate 😀 \ud800 \u0001",
    images: [Buffer.alloc(100)],
    metadata: { ignored: true },
  };
}

async function streamToBuffer(result: unknown, format: "text" | "json", maximum = 1024 * 1024) {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  const metadata = await streamParseOutput(result, format, sink, maximum);
  sink.end();
  return { metadata, buffer: Buffer.concat(chunks) };
}

test("stable JSON projection has fixed order and exact JSON.stringify escaping", async () => {
  const source = sampleResult();
  const reference = {
    pages: source.pages.map((page, index) => projectPage(page, index)),
    text: source.text,
  };
  const expected = JSON.stringify(reference);
  const { metadata, buffer } = await streamToBuffer(source, "json");
  assert.equal(buffer.toString("utf8"), expected);
  assert.equal(metadata.bytes, Buffer.byteLength(expected));
  assert.equal(metadata.pageCount, 1);
  assert.deepEqual(JSON.parse(buffer.toString("utf8")), reference);
  assert.equal(buffer.includes(Buffer.from("markdown")), false);
  assert.equal(buffer.includes(Buffer.from("fontHeight")), false);
  assert.equal(buffer.includes(Buffer.from("images")), false);
  assert.match(buffer.toString("utf8"), /\\ud800/);
  assert.match(buffer.toString("utf8"), /\\udc00/);
  assert.equal(buffer.toString("utf8").includes("😀"), true);
});

function legacyPage(pageNum: number, lines: string[], confidence?: number) {
  return {
    pageNum,
    width: 10,
    height: 10,
    markdown: "",
    text: lines.join("\n"),
    textItems: lines.map((text) => ({ text, x: 0, y: 0, width: 1, height: 1, confidence })),
  };
}

test("repairs confirmed legacy documents without rewriting accents, symbols, or OCR text", () => {
  const legacy = "Ïîñîáèå ïî êðèïòîãðàôèè M× créé";
  const preserved = "créé à Å × résumé";
  const expected = "Пособие по криптографии M× créé";

  // One word alone does not prove the encoding.
  const alone = [legacyPage(1, ["Çàäà÷è", preserved])];
  assert.equal(recoverDocumentPages(alone).pages, alone);

  const brief = legacyPage(1, ["Çàäà÷è"]);
  const damaged = legacyPage(2, [legacy, preserved]);
  const recognized = legacyPage(3, [legacy], 0.95);
  const recovered = recoverDocumentPages([brief, damaged, recognized]);
  // A confirmed page vouches for the font on pages too brief to confirm it.
  assert.equal(recovered.pages[0].textItems[0].text, "Задачи");
  assert.equal(recovered.pages[1].textItems[0].text, expected);
  assert.equal(recovered.pages[1].textItems[1].text, preserved);
  assert.equal(recovered.pages[2].textItems[0].text, legacy);
  assert.equal(damaged.textItems[0].text, legacy);
  assert.deepEqual(
    recovered.pages.map((page) => page.text),
    ["Задачи", `${expected}\n${preserved}`, legacy],
  );
});

test("repairs short legacy words, T2A ё and quotes, initials, and abbreviations", () => {
  const confirming = "Ïîñîáèå ïîñâÿùåíî êâàíòîâîé êðèïòîãðàôèè";
  const lines = [
    confirming,
    "Ä.À.Êðîíáåðã, ÌÃÓ, ôàêóëüòåò ÂÌÊ",
    "è âñ¼ ðàâíî ïðè¼ìíîé",
    "÷òî",
    "â 60-å ãã. â áàçèñå ¾×¿ è i-é á) a × b",
  ];
  const recovered = recoverDocumentPages([legacyPage(1, lines)]);
  assert.deepEqual(
    recovered.pages[0].textItems.map((item) => item.text),
    [
      "Пособие посвящено квантовой криптографии",
      "Д.А.Кронберг, МГУ, факультет ВМК",
      "и всё равно приёмной",
      "что",
      "в 60-е гг. в базисе «×» и i-й б) a × b",
    ],
  );
});

test("legacy evidence repairs only the native prefix of a cached Vision page", async () => {
  const damaged = "Çàäà÷è";
  const mixed = legacyPage(1, [damaged, damaged]);
  mixed.textItems[1].confidence = 0.9;
  const raw = projectDocumentPages([{ ...mixed, nativeTextLength: damaged.length }]);
  const { pages } = recoverDocumentPages(raw, true);
  assert.equal(pages[0].text, `Задачи\n${damaged}`);
  assert.deepEqual(
    pages[0].textItems.map((item) => item.text),
    ["Задачи", damaged],
  );
  assert.equal(raw[0].text, mixed.text);
  const json = await streamToBuffer({ pages, text: pages[0].text }, "json");
  assert.doesNotMatch(json.buffer.toString(), /nativeTextLength/);
});

test("required non-finite values reject while invalid optional values are omitted", async () => {
  const source = sampleResult();
  const projected = projectPage(source.pages[0]);
  assert.deepEqual(projected.textItems[1], {
    text: "optional-invalid",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  });
  for (const field of ["pageNum", "width", "height"] as const) {
    const page = { ...source.pages[0], [field]: Number.NaN };
    await assert.rejects(streamToBuffer({ pages: [page], text: "" }, "json"), /must be finite/);
  }
  const invalidItem = { ...source.pages[0].textItems[0], x: Number.POSITIVE_INFINITY };
  await assert.rejects(
    streamToBuffer({ pages: [{ ...source.pages[0], textItems: [invalidItem] }], text: "" }, "json"),
    /must be finite/,
  );
});

test("byte accounting includes compact syntax and escaped UTF-8 bytes exactly", async () => {
  const source = sampleResult();
  const reference = JSON.stringify({
    pages: source.pages.map((page, index) => projectPage(page, index)),
    text: source.text,
  });
  const exactBytes = Buffer.byteLength(reference, "utf8");
  const exact = await streamToBuffer(source, "json", exactBytes);
  assert.equal(exact.metadata.bytes, exactBytes);
  await assert.rejects(streamToBuffer(source, "json", exactBytes - 1), /exceeds/);
});

test("JSON derives absent text by joining all pages, but preserves an explicit empty string", async () => {
  const page = sampleResult().pages[0];
  const pages = [page, { ...page, pageNum: 2, text: "" }, { ...page, pageNum: 3, text: "last" }];
  const expectedPages = pages.map((value, index) => projectPage(value, index));
  for (const [source, text] of [
    [{ pages }, `${page.text}\n\n\n\nlast`],
    [{ pages, text: "" }, ""],
  ] as const) {
    const { buffer } = await streamToBuffer(source, "json");
    assert.equal(buffer.toString(), JSON.stringify({ pages: expectedPages, text }));
  }
  const empty = await streamToBuffer({ pages: [] }, "json");
  assert.equal(empty.buffer.toString(), '{"pages":[],"text":""}');
  for (const text of [null, undefined, 0]) {
    await assert.rejects(
      streamToBuffer({ pages, text }, "json"),
      /Parse result text must be a string/,
    );
  }
});

test("JSON escapes long page and item strings exactly, including surrogate pairs at chunk boundaries", async () => {
  const boundary = "a".repeat(16 * 1024 - 1);
  const special = '\u0000\b\t\n\f\r"\\\u2028\u2029\ud800!\udfff';
  const text = `${boundary}😀${special.repeat(2000)}\ud800`;
  const page = {
    pageNum: 1,
    width: 10,
    height: 20,
    text,
    textItems: [
      {
        text,
        x: -0,
        y: Number.MIN_VALUE,
        width: 1.25,
        height: 10,
        fontName: `${boundary}😀${special}`,
        fontSize: 12,
        confidence: 0.9,
      },
    ],
  };
  const last = { ...page, pageNum: 2, text: "\udc00", textItems: [] };
  const pages = [page, last];
  const aggregate = `${text}\n\n${last.text}`;
  const expected = Buffer.from(
    JSON.stringify({
      pages: pages.map((value, index) => projectPage(value, index)),
      text: aggregate,
    }),
  );
  for (const source of [{ pages }, { pages, text: aggregate }]) {
    const { buffer, metadata } = await streamToBuffer(source, "json", expected.byteLength);
    assert.deepEqual(buffer, expected);
    assert.equal(metadata.bytes, expected.byteLength);
    assert.equal(metadata.pageCount, 2);
  }
  await assert.rejects(streamToBuffer({ pages }, "json", expected.byteLength - 1), /exceeds/);
});

test("text output marks pages, keeps surrogate pairs intact across chunks, and obeys its budget", async () => {
  const text = `${"x".repeat(16 * 1024 - 1)}😀${"y".repeat(20_000)}\ud800`;
  const source = {
    pages: [
      { pageNum: 3, text },
      { pageNum: 7, text: "second" },
    ],
  };
  const expected = Buffer.from(`--- page 3 ---\n${text}\n\n--- page 7 ---\nsecond`, "utf8");
  const output = await streamToBuffer(source, "text", expected.byteLength);
  assert.deepEqual(output.buffer, expected);
  assert.equal(output.metadata.bytes, expected.byteLength);
  assert.equal(output.metadata.pageCount, 2);
  await assert.rejects(streamToBuffer(source, "text", expected.byteLength - 1), /exceeds/);
});

test(
  "output rejects when a backpressured stream is destroyed before draining",
  { timeout: 1000 },
  async () => {
    const sink = new Writable({
      highWaterMark: 1,
      write() {
        this.destroy();
      },
    });
    const result = { pages: [{ pageNum: 1, text: "x".repeat(32 * 1024) }] };
    await assert.rejects(streamParseOutput(result, "text", sink), /stream closed/);
  },
);

test("document page projection keeps rotation and word boxes and rejects malformed entries", () => {
  const [page] = projectDocumentPages([
    {
      pageNum: 1,
      width: 10,
      height: 10,
      text: "a b",
      markdown: "dropped",
      textItems: [
        {
          text: "a b",
          x: 0,
          y: 0,
          width: 4,
          height: 1,
          rotation: 90,
          fontHeight: 2,
          words: [{ text: "a", x: 0, y: 0, width: 1, height: 1, extra: true }],
        },
      ],
    },
  ]);
  assert.deepEqual(page, {
    pageNum: 1,
    width: 10,
    height: 10,
    text: "a b",
    textItems: [
      {
        text: "a b",
        x: 0,
        y: 0,
        width: 4,
        height: 1,
        rotation: 90,
        words: [{ text: "a", x: 0, y: 0, width: 1, height: 1 }],
      },
    ],
  });
  assert.throws(() => projectDocumentPages([{ pageNum: 1, width: 1, height: 1 }]), /textItems/);
  assert.throws(
    () =>
      projectDocumentPages([
        {
          pageNum: 1,
          width: 1,
          height: 1,
          text: "",
          textItems: [{ text: "a", x: 0, y: 0, width: 1, height: 1, words: [{ text: 1 }] }],
        },
      ]),
    /words\[0\]\.text/,
  );
});

test("partial parse files publish atomically and clean only their own partial on failure", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "parse-output-atomic-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const partial = join(directory, "parsed.partial");
  const output = join(directory, "parsed.json");
  const source = sampleResult();
  const metadata = await writeParseOutputFile(source, "json", partial, output);
  assert.equal((await readFile(output)).byteLength, metadata.bytes);
  await assert.rejects(readFile(partial), /ENOENT/);

  const failedPartial = join(directory, "failed.partial");
  const failedOutput = join(directory, "failed.json");
  await assert.rejects(
    writeParseOutputFile(source, "json", failedPartial, failedOutput, 10),
    /exceeds/,
  );
  await assert.rejects(readFile(failedPartial), /ENOENT/);
  await assert.rejects(readFile(failedOutput), /ENOENT/);
  assert.equal((await readFile(output)).byteLength, metadata.bytes);
});
