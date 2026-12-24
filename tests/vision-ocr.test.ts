import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

import {
  isVisionOcrAvailable,
  mergeVisionPage,
  visionRecognitionLanguages,
} from "../extensions/docparser/vision-ocr.mjs";

test("Vision OCR language mapping accepts Tesseract codes and native BCP-47 identifiers", () => {
  assert.deepEqual(visionRecognitionLanguages(undefined), []);
  assert.deepEqual(visionRecognitionLanguages("eng+rus+jpn"), ["en-US", "ru-RU", "ja-JP"]);
  assert.deepEqual(visionRecognitionLanguages("de-DE,fr-FR"), ["de-DE", "fr-FR"]);
});

test("Vision OCR availability is platform-safe", async () => {
  const available = await isVisionOcrAvailable();
  assert.equal(typeof available, "boolean");
  if (process.platform !== "darwin") assert.equal(available, false);
});

test("Vision adds only new lines when a PDF splits one line into native words", () => {
  const text = "Квантовая теория информации";
  const words = [
    { text: "информации", x: 78, y: 10, width: 45, height: 10 },
    { text: "Квантовая", x: 10, y: 10, width: 36, height: 10 },
    { text: "теория", x: 50, y: 10, width: 24, height: 10 },
  ];
  const target = { width: 200, height: 100, text, textItems: words.slice() };
  const vision = {
    width: 400,
    height: 200,
    text: `${text}\nТолько на скане`,
    textItems: [
      { text, x: 20, y: 20, width: 226, height: 20, confidence: 0.99 },
      { text: "Только на скане", x: 20, y: 60, width: 130, height: 20, confidence: 0.98 },
    ],
  };
  mergeVisionPage(target, vision);
  assert.equal(target.text, vision.text);
  assert.deepEqual(target.textItems, [
    ...words,
    { text: "Только на скане", x: 10, y: 30, width: 65, height: 10, confidence: 0.98 },
  ]);
});

test("repeated boxes, gaps, blank spans and adjacent lines cannot hide scanned text", () => {
  const native = [
    { text: "A", x: 0, y: 10, width: 35, height: 10 },
    { text: "A", x: 10, y: 10, width: 30, height: 10 },
    { text: "B", x: 90, y: 10, width: 30, height: 10 },
    { text: " ", x: 40, y: 10, width: 50, height: 10 },
    { text: "Adjacent", x: 40, y: 16, width: 50, height: 10 },
  ];
  const target = { width: 200, height: 100, text: "A B\nAdjacent", textItems: native };
  const scan = { text: "A 125.40 B", x: 10, y: 10, width: 100, height: 10, confidence: 0.92 };
  mergeVisionPage(target, { width: 200, height: 100, text: scan.text, textItems: [scan] });
  assert.equal(target.text, "A B\nAdjacent\nA 125.40 B");
  assert.deepEqual(target.textItems.at(-1), scan);
});

test("native fragments covering exactly 60% of a line suppress the duplicate", () => {
  const target = {
    width: 100,
    height: 100,
    text: "AB CD",
    textItems: [
      { text: "AB", x: 0, y: 15, width: 30, height: 10 },
      { text: "CD", x: 70, y: 10, width: 30, height: 10 },
    ],
  };
  const changed = mergeVisionPage(target, {
    width: 100,
    height: 100,
    text: "AB CD",
    textItems: [{ text: "AB CD", x: 0, y: 10, width: 100, height: 10, confidence: 0.96 }],
  });
  assert.equal(changed, false);
  assert.equal(target.text, "AB CD");
  assert.equal(target.textItems.length, 2);
});

test(
  "parallel Vision failures return a single error and no partial page results",
  {
    skip: process.platform !== "darwin" ? "Apple Vision is macOS-only" : false,
  },
  () => {
    const images = Array.from({ length: 8 }, (_, index) => ({
      pageNum: index + 1,
      path: resolve(`assets/diagnostic.pdf/missing-${index}.png`),
    }));
    const result = spawnSync(resolve("bin/vision-ocr-darwin-universal"), {
      input: JSON.stringify({ images, numWorkers: 8 }),
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.match(/Vision OCR failed:/g)?.length, 1);
    assert.match(result.stderr, /Unable to decode OCR image: .*missing-\d\.png/);
  },
);
