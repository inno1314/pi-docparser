import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus, release, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Candidate, ToolFailure } from "./measure.ts";
import { aggregate, type Reference, type Sample } from "./metrics.ts";

const { values } = parseArgs({
  options: {
    compare: { type: "string" },
    out: { type: "string" },
    runs: { type: "string", default: "5" },
    suite: { type: "string", default: "all" },
    help: { type: "boolean" },
  },
});
if (values.help) {
  console.log(
    "bun run bench [--suite all|register|pdf|office] [--runs 5] [--compare PATH_TO_TRUSTED_PLUGIN] [--out NEW_REPORT.json]",
  );
  process.exit(0);
}
const runs = Number(values.runs);
assert.ok(Number.isInteger(runs) && runs >= 1 && runs <= 50, "--runs must be 1-50");
const suite = values.suite;
assert.ok(["all", "register", "pdf", "office"].includes(suite), "Unknown --suite");
const corpus = join(import.meta.dirname, "corpus");
const hash = createHash("sha256");
const docs: Reference[] = [];
const timed = suite === "all" || suite === "register";
if (timed) hash.update(await readFile(join(corpus, "register.pdf")));
for (const group of ["pdf", "office"]) {
  if (suite !== "all" && suite !== group) continue;
  const references: Reference[] = JSON.parse(
    await readFile(join(corpus, group, "truth.json"), "utf8"),
  );
  assert.ok(references.length, `No ${group} fixtures`);
  hash.update(JSON.stringify(references));
  for (const doc of references) {
    assert.ok(doc.file === basename(doc.file) && doc.pages.length && doc.queries.length, doc.file);
    doc.file = `${group}/${doc.file}`;
    assert.ok(!docs.some((d) => d.file === doc.file), `Duplicate fixture ${doc.file}`);
    for (const q of doc.queries) {
      assert.equal(q.expected.length, doc.pages.length, `${doc.file}: ${q.text}`);
      assert.ok(q.expected.every((count) => Number.isSafeInteger(count) && count >= 0));
      if (q.box) {
        assert.equal(
          q.expected.reduce((a, b) => a + b, 0),
          1,
        );
        assert.ok(q.box[2] > 0 && q.box[3] > 0);
      }
    }
    hash.update(await readFile(join(corpus, doc.file)));
    docs.push(doc);
  }
}
const scan = docs.some((d) => d.kind === "scan" || d.kind === "mixed");
const engine = process.platform === "darwin" ? "vision" : "tesseract";
const compareUpstream =
  values.compare !== undefined &&
  JSON.parse(await readFile(resolve(values.compare, "package.json"), "utf8")).version === "4.0.0";
if (scan && (engine === "tesseract" || compareUpstream)) {
  const directory = process.env.TESSDATA_PREFIX ?? join(import.meta.dirname, ".local/tessdata");
  for (const code of ["rus", "eng"]) {
    await access(join(directory, `${code}.traineddata`)).catch(() => {
      throw new Error(
        "Set TESSDATA_PREFIX to local rus and eng data, or choose --suite register or office.",
      );
    });
  }
  process.env.TESSDATA_PREFIX = resolve(directory);
}

// The upstream tool accepts only a literal phrase. Keep the same subset on both sides.
let excludedQueries = 0;
if (compareUpstream) {
  for (const doc of docs) {
    const literal = doc.queries.filter(
      (q) => q.match !== "regex" && !q.fuzzy && !(q.match === "glob" && /[?*]/.test(q.text)),
    );
    excludedQueries += doc.queries.length - literal.length;
    doc.queries = literal;
  }
}

interface Trial {
  cold: { ms: number; workerPeakMiB: number };
  warm: { ms: number; workerPeakMiB: number };
  followup?: {
    fuzzyMs: number;
    section: { ms: number; cached: boolean };
    json: { ms: number; cached: boolean };
  };
}
function median(times: number[]) {
  const sorted = times.slice().sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

async function measure(candidate: Candidate, root: string) {
  const sourceHash = createHash("sha256");
  const source = join(root, "extensions/docparser");
  for (const name of (await readdir(source)).sort()) {
    if (/\.(mjs|ts)$/.test(name))
      sourceHash.update(name).update(await readFile(join(source, name)));
  }
  const samples: Sample[] = [];
  const failures: { file: string; reason: string }[] = [];
  const ocr = candidate.upstream ? "tesseract" : engine;
  for (const doc of docs) {
    console.log(`${candidate.version}: ${doc.file}`);
    try {
      samples.push(await candidate.quality(doc, ocr));
    } catch (error) {
      if (!compareUpstream || !(error instanceof ToolFailure)) throw error;
      console.error(`${candidate.version}: ${doc.file}: ${error.message}`);
      failures.push({ file: doc.file, reason: error.message });
    }
  }
  return {
    version: candidate.version,
    liteparse: createRequire(join(root, "package.json"))("@llamaindex/liteparse/package.json")
      .version as string,
    sourceSha256: sourceHash.digest("hex"),
    ocr: scan ? ocr : null,
    ...(timed
      ? {
          workflow: compareUpstream ? await candidate.phraseWorkflow() : await candidate.workflow(),
        }
      : {}),
    samples,
    failures,
    trials: [] as Trial[],
  };
}

function pairedQuality(all: Sample[], failed: Set<string>) {
  if (!docs.length) return;
  const samples = all.filter((s) => !failed.has(s.file));
  assert.ok(samples.length, "No documents could be scored by both versions.");
  const grouped: Record<string, Sample[]> = {};
  for (const sample of samples) (grouped[sample.kind] ??= []).push(sample);
  return {
    quality: aggregate(samples),
    byKind: Object.fromEntries(
      Object.entries(grouped).map(([name, group]) => [name, aggregate(group)]),
    ),
    samples,
    ...(failed.size ? { unpaired: all.filter((s) => failed.has(s.file)) } : {}),
  };
}

const scratch = await mkdtemp(join(tmpdir(), "pi-docparser-benchmark-"));
const candidates: Candidate[] = [];
try {
  const workspace = join(scratch, "workspace");
  // Use one stable working directory and source paths for both versions.
  await symlink(corpus, workspace, "junction");
  const roots = values.compare ? [resolve(values.compare)] : [];
  roots.push(resolve(import.meta.dirname, ".."));
  const results = [];
  for (const [i, root] of roots.entries()) {
    const dir = join(scratch, `plugin-${i}`);
    await mkdir(dir);
    process.env.PI_DOCPARSER_CACHE_DIR = join(dir, "quality-cache");
    const candidate = await Candidate.load(root, workspace, dir);
    candidates.push(candidate);
    results.push(await measure(candidate, root));
  }
  if (timed) {
    const indices = Array.from(candidates.keys());
    for (let i = 0; i < runs; i++) {
      for (const index of indices)
        results[index].trials.push(await candidates[index].registerTrial(i, compareUpstream));
      indices.reverse();
    }
  }
  const failed = new Set(results.flatMap((result) => result.failures.map((f) => f.file)));
  if (compareUpstream)
    console.log(
      `Common phrases: ${excludedQueries} pattern queries excluded; ${failed.size} unpaired files.`,
    );
  const versions = results.map((result) => {
    const { trials, samples, ...rest } = result;
    const metrics = { ...rest, ...pairedQuality(samples, failed) };
    if (!timed) return { ...metrics, register: undefined };
    const cold = trials.map((t) => t.cold.ms);
    const warm = trials.map((t) => t.warm.ms);
    const peak = Math.max(
      ...trials.map((t) => Math.max(t.cold.workerPeakMiB, t.warm.workerPeakMiB)),
    );
    const followups = trials.flatMap((t) => (t.followup ? [t.followup] : []));
    return {
      ...metrics,
      register: {
        medianColdMs: median(cold),
        medianWarmMs: median(warm),
        followup: followups.length
          ? {
              medianFuzzyMs: median(followups.map((t) => t.fuzzyMs)),
              medianSectionMs: median(followups.map((t) => t.section.ms)),
              medianJsonMs: median(followups.map((t) => t.json.ms)),
              sectionCached: followups.every((t) => t.section.cached),
              jsonCached: followups.every((t) => t.json.cached),
            }
          : undefined,
        workerPeakMiB: peak,
        trials,
      },
    };
  });
  const report = {
    schema: 3,
    comparison: compareUpstream ? "literal-phrases" : "all-modes",
    excludedQueries,
    recordedAt: new Date().toISOString(),
    suite,
    corpusSha256: hash.digest("hex"),
    platform: {
      os: process.platform,
      release: release(),
      arch: process.arch,
      cpu: cpus()[0]?.model,
      node: process.version,
      ocr: compareUpstream ? undefined : scan ? engine : null,
      tokenizer: "o200k_base",
    },
    versions,
  };
  const output = values.out
    ? resolve(values.out)
    : join(import.meta.dirname, "results", `${report.recordedAt.replaceAll(":", "-")}.json`);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  const percent = (n: number | null) => (n === null ? "n/a" : `${(n * 100).toFixed(2)}%`);
  for (const version of versions) {
    console.log(
      `\nDocParser ${version.version} (${version.sourceSha256.slice(0, 8)}) / LiteParse ${version.liteparse}`,
    );
    if (version.quality)
      console.table(
        Object.entries({ ...version.byKind, all: version.quality }).map(([kind, m]) => ({
          kind,
          pages: m.pages,
          CER: percent(m.cer),
          WER: percent(m.wer),
          queries: `${m.correct}/${m.queries}`,
          precision: percent(m.precision),
          recall: percent(m.recall),
          F1: percent(m.f1),
          IoU: percent(m.meanIoU),
        })),
      );
    if (version.register) {
      const { medianColdMs, medianWarmMs, workerPeakMiB } = version.register;
      console.log(
        `120-page search, ${runs} pairs: median cold ${medianColdMs.toFixed(1)} ms, repeated ${medianWarmMs.toFixed(1)} ms; max worker RSS ${workerPeakMiB.toFixed(1)} MiB`,
      );
      if (version.register.followup) {
        const { medianFuzzyMs, medianSectionMs, medianJsonMs, sectionCached, jsonCached } =
          version.register.followup;
        console.log(
          `Median follow-ups: fuzzy summary ${medianFuzzyMs.toFixed(1)} ms, pp. 30-60 text ${medianSectionMs.toFixed(1)} ms (cached: ${sectionCached}), full JSON ${medianJsonMs.toFixed(1)} ms (cached: ${jsonCached})`,
        );
      }
      if (compareUpstream) console.log(version.workflow);
      else console.table([version.workflow]);
    }
  }
  console.log(`Report: ${output}`);
} finally {
  for (const candidate of candidates) await candidate.dispose();
  await rm(scratch, { recursive: true, force: true });
}
