import assert from "node:assert/strict";
import test from "node:test";
import { aggregate, scoreQuery, textErrors, type TruthQuery } from "../benchmarks/metrics.ts";

test("error rates weight by reference length and retain OCR punctuation, accents and case", () => {
  const sample = aggregate([
    {
      file: "pages",
      kind: "scan",
      pages: [
        textErrors("ёж", "еж"),
        textErrors("А Б В Г Д", "А\nБ В   Г Д"),
        textErrors("Z!", "z"),
      ],
      queries: [],
    },
  ]);
  assert.equal(sample.cer, 3 / 13);
  assert.equal(sample.wer, 2 / 7);
  assert.equal(sample.exactPages, 1);
  assert.equal(textErrors("é", "e\u0301").characterErrors, 0);
  assert.equal(textErrors("ab", "a𐐀b").characterErrors, 1);
  assert.equal(textErrors("пустой лист", "").wordErrors, 2);
});

test("a repeated hit cannot compensate for a missing page; false positives on absent terms count", () => {
  const query: TruthQuery = { text: "rate", match: "glob", expected: [1, 1] };
  const hit = { pageNum: 1, x: 0, y: 0, width: 20, height: 10 };
  const repeated = scoreQuery(query, [hit, hit]);
  const extra = scoreQuery({ ...query, expected: [0, 0] }, [hit]);
  const score = aggregate([
    { file: "pages", kind: "native", pages: [], queries: [repeated, extra] },
  ]);
  assert.equal(score.precision, 1 / 3);
  assert.equal(score.recall, 1 / 2);
  assert.equal(score.f1, 2 / 5);
  assert.equal(score.correct, 0);
  assert.equal(score.meanIoU, null);
});

test("box overlap penalizes missed and wrong-page hits as zero", () => {
  const query: TruthQuery = { text: "rate", match: "glob", expected: [1, 0], box: [10, 5, 20, 10] };
  const hit = { pageNum: 1, x: 20, y: 5, width: 20, height: 10 };
  assert.equal(scoreQuery(query, [hit]).iou, 1 / 3);
  assert.equal(scoreQuery(query, [{ ...hit, pageNum: 2 }]).iou, 0);
  assert.equal(scoreQuery(query, []).iou, 0);
});
