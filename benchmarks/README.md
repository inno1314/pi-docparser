# DocParser benchmark

Run this from a development checkout with Node 22.19+ and the locked dependencies (`pnpm install --frozen-lockfile`). The fixtures are included. No model, personal files or OCR server are needed. The runner loads real tools in an in-memory Pi session. It does not install plugins or switch the running OMP session.

```sh
bun run bench                              # current checkout, all suites
bun run bench --suite register --runs 3     # search, cache, tokens, PNG; no Office or OCR
bun run bench --suite pdf                   # native text, reading order, scans, mixed text
bun run bench --suite office                # Word, spreadsheet, presentation
bun run bench --compare benchmarks/.local/v5
```

`--compare` loads executable code. Use only a trusted checkout of upstream 4.0.0, 5.1 or 6.x with its dependencies available. This machine's `.local/v5` is a private copy of the previous installation, not part of the repository. To reconstruct the same source baseline in a fresh clone, extract the 5.1.0 tree below the project so it can resolve the same dependencies:

```sh
test ! -e benchmarks/.local/v5 && mkdir -p benchmarks/.local/v5 && \
  git archive cc367e9 | tar -xf - -C benchmarks/.local/v5
npm install --prefix benchmarks/.local/v5 --omit=dev --ignore-scripts --legacy-peer-deps --package-lock=false
```

Office cases need LibreOffice. Scan and mixed cases use Apple Vision on macOS 14+ and Tesseract elsewhere. For Tesseract, set `TESSDATA_PREFIX` to a directory containing `eng.traineddata` and `rus.traineddata`. OCR is disabled for native-text cases. Keep the engine, machine, fonts and LibreOffice version fixed for comparisons.

Each run prints tables and writes a timestamped JSON file to `benchmarks/results/`. Use `--out PATH.json` to keep a named result. Existing reports are never overwritten. Compare only reports with the same suite, corpus digest and scoring rules. Each report includes source hashes, platform, raw trials and per-page/per-query diagnostics. Reports may contain text from the fixtures. Do not add private documents to the tracked corpus.

## Comparing with the original plugin

[Upstream 4.0.0](https://github.com/maxedapps/pi-docparser/tree/931a0995067062c91bd81798ef226d120c31bd84) is the parent of the fork's first change. It uses the same Pi version but pins LiteParse 2.10.1. The paths used for local runs are ignored by Git.

```sh
# Once per fresh checkout:
test ! -e benchmarks/.local/upstream-base && mkdir -p benchmarks/.local/upstream-base && \
  git archive 931a0995067062c91bd81798ef226d120c31bd84 | tar -xf - -C benchmarks/.local/upstream-base
npm install --prefix benchmarks/.local/upstream-base --omit=dev --ignore-scripts --legacy-peer-deps --package-lock=false
mkdir -p benchmarks/.local/tessdata
for lang in eng rus; do
  curl -fsSL "https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/$lang.traineddata" \
    -o "benchmarks/.local/tessdata/$lang.traineddata"
done

bun run bench --compare benchmarks/.local/upstream-base
```

When 4.0.0 is selected, `comparison: "literal-phrases"` restricts **both** candidates to plain input strings. It omits regex, glob wildcards and fuzzy cases rather than scoring unsupported patterns as misses. Upstream gets one `phrase` per call with the same case flag as the corresponding 6.x query. Both run their own matching and OCR pipelines. Upstream uses Tesseract; 6.x uses Vision on supported Macs. For local Tesseract data, `TESSDATA_PREFIX` takes priority over `benchmarks/.local/tessdata`. File-level tool failures appear under `failures` and the successful counterpart under `unpaired`; only files both processed contribute to the paired scores.

The register timing in this mode uses just `Inspection` with OCR off, expecting pages 7, 101 and 120. The second call (`warm` in the raw samples) is a repeat, **not** a page-cache hit in 4.0.0. Do not compare these times with the two-query workload below. The separate workflow shows the effect of the default 100-page budget on a term found only on page 120, followed by an explicit full search and a cross-line phrase probe. No summary or offset costs are invented for the original version.

## Recorded comparisons

[Reading order and punctuation versus v6.1.0](./baselines/macos-arm64-6.1.0-vs-reading-order.json) compares the tagged release with the updated layout handling and LiteParse 2.23.4. No fixture, expected result or scoring rule changed. The 544 character edits on the two-column page and 48 on the mixed page dropped to zero. Preserving punctuation eliminated the remaining eight edits and three missed queries. All 13 reference pages matched after whitespace and NFC normalization. This set contains one multi-column document and one mixed page, not a representative sample of every layout.

Seven paired runs on the 120-page register measured a cost: median cold search increased from 144.5 to 159.7 ms and repeated search from 64.3 to 66.8 ms. Both candidates identify as 6.1.0. Compare `sourceSha256` and `liteparse` to tell them apart. To repeat the run, extract `v6.1.0` and install its pinned LiteParse inside the baseline as in the example below, substituting `v6.1.0` for `42ba8df` and choosing a fresh directory.

[Before and after the performance changes](./baselines/macos-arm64-42ba8df-vs-optimized.json) compares commit `42ba8df` (LiteParse 2.10.1) with the optimized worker (LiteParse 2.12.0). Both identify as DocParser 6.0.0. Use the `sourceSha256` and `liteparse` fields to distinguish them. The run alternated candidates for seven pairs on Apple M4 with Node 26.7.0. The quality set yielded identical scores per page and query. The 120-page register measures end-to-end calls with OCR off, including worker startup. It does not measure OCR speed.

```sh
# Reproduce with the old parser installed only inside the baseline.
test ! -e benchmarks/.local/base42 && mkdir -p benchmarks/.local/base42 && \
  git archive 42ba8df package.json extensions bin native assets skills | tar -xf - -C benchmarks/.local/base42
npm install --prefix benchmarks/.local/base42 --omit=dev --ignore-scripts --legacy-peer-deps --package-lock=false
bun run bench --compare benchmarks/.local/base42 --runs 7
```

[Original 4.0.0 versus 6.0.0 on Apple M4](./baselines/macos-arm64-4.0.0-vs-6.0.0.json) used 44 shared phrase queries on all 11 quality documents. It excludes 38 pattern or fuzzy queries. Both candidates found the page-120 identifier with `maxPages: 120`. Only the fork warned about the 20 unsearched pages at the default limit. The multiline probe matched only in 6.0. The register timings use OCR off, so they do not measure the OCR slowdown reported in [upstream PR #5](https://github.com/maxedapps/pi-docparser/pull/5).

[5.1.0 versus 6.0.0 on Apple M4](./baselines/macos-arm64-5.1.0-vs-6.0.0.json) used five pairs per version, Apple Vision and LibreOffice 26.2.5.2. This is a local reference measurement, not a threshold for other hardware. The 120-page register is separate from the 13 annotated quality pages.

Both versions matched all page counts for 79 of 82 queries. Two misses involved a mathematical minus and one involved a nonbreaking hyphen. The extracted text contained ASCII hyphens instead. The two-column page alone accounted for 544 of 600 character edits: neighboring columns were interleaved. The mixed page placed its footer before the scanned body. Inspect `versions[].samples[].pages` for the expected and extracted text on mismatches.

For the comparison, each version used its smallest supported counts response and its native way to obtain three batches of five excerpts. The JSON includes raw token counts, repeated excerpts and timings. It does not measure model reasoning or the cost of the system prompt. The 5.1 response includes the resolved document path, so workspace path length can shift its token count.

## What the numbers mean

- **Quality set:** 11 original documents, 13 physical pages. `corpus/pdf` includes a Cyrillic lecture, confusable identifiers, a PDF with a misleading legacy character map, bilingual columns, a table, two image-only scans and a scan with a selectable footer. `corpus/office` contains a memo, a two-slide presentation and a spreadsheet. The independent `truth.json` in each folder gives the intended reading order, query counts per physical page and selected glyph boxes. No expected values are taken from the parser.
- **CER and WER:** sum the page-level Levenshtein edits and divide by the total reference code points or words. Normalize NFC and collapse whitespace; preserve case, punctuation, accents, numbers and reading order. Missed pages count as deletions. Transposed columns or a footer placed first can cause many errors even when every letter was recognized. Look at `scan` separately for OCR. These are error rates, lower is better.
- **Search:** for each (document, query, page), true positives are the lesser of observed and expected counts. Extra instances are false positives, missing instances are false negatives. Precision, recall and F1 use the pooled counts. `queries` in the console counts cases with correct counts on every page, including negative queries. This measures counts and location by page, not every word's geometric accuracy. A case must fit in one 200-hit quality call or the run fails. For literal queries 5.1 uses an escaped case-sensitive regex, 6.0 uses `exact`. All other queries use the same matching options.
- **Box IoU:** area of intersection divided by area of union with each annotated native-text glyph box. Only three labels are annotated. Use the best overlap on the expected page, zero if absent. This is a geometry probe, not an OCR accuracy estimate.
- **Performance set:** a separate 120-page register with 240 occurrences of `dispatch` and three of `inspection`. It does not inflate the quality scores with repeated text. A timed trial measures the full tool call, including process startup and search, once with an empty private page cache and once with a verified hit. The OS disk cache is not cleared. The runner alternates version order between trials and reports medians (default five pairs, `--runs` accepts 1-50). Peak memory is the maximum Node worker RSS reported by `process.resourceUsage()`, excluding the host and separate OCR or LibreOffice processes. The measurement hook is preloaded only during these trials.
- **Response cost:** `o200k_base` tokens in the returned text, not the full chat bill. The same 240-hit query is measured with defaults and the smallest summary available (`maxResults: 1` versus `output: "summary"`). To obtain three successive windows of five, 5.1 requests 5, 10 and 15; 6.0 requests 5 at offsets 0, 5 and 10. Repetitions use physical page and coordinates. `after200` counts excerpts fetched starting at offset 200; `null` means unsupported. A screenshot check verifies PNG dimensions on page 120 at 144 DPI.

The production tools and CI do not depend on these reports. A tool failure or broken measurement invariant fails the run. A low score is reported, not silently filtered or treated as a build failure.

`sectionCached` records whether `document_parse` reused pages 30 through 60 after a search of the first 100 pages in `register.pdf`. This probe runs outside the timed trials.

Schema 3 also reports the resolved LiteParse version, not just the plugin version. In all-mode comparisons each timed search pair is followed by a fuzzy summary with a deliberate typo (one excerpt on 5.1), text extraction of pages 30 through 60 and full JSON extraction. The timer stops before checking the saved file. The runner validates the matching pages, all 31 text markers and the 120-page JSON. Check the cache flags before comparing extractions. Peak RSS still refers to the first two searches only. Older reports lack the follow-up timings.

To compare against a checkout with a different pinned version of LiteParse, install that version inside the baseline checkout. Otherwise a copy beneath this repository can resolve the current parser from the parent directory.

## Maintaining the library

The PDFs and JPG can be rebuilt with `python3 benchmarks/generate-pdf.py --font /path/to/DejaVuSans.ttf` and `python3 benchmarks/generate-register.py` using ReportLab, Pillow and fontTools. Initial builds used ReportLab 5.0.1, Pillow 12.3.0 and fontTools 4.69.1. See [DejaVu license](corpus/pdf/DejaVu-LICENSE.txt). Office files are fixed original fixtures. Keep them unchanged for longitudinal comparisons.

To add a case, place the file beside its suite's `truth.json` and append an entry like the following. Label every page manually, check the rendering, and include at least one near-miss query. A box is optional and refers to a query with exactly one expected occurrence, in PDF points measured from the top left.

```json
{
  "file": "example.pdf",
  "kind": "native",
  "pages": ["Invoice A-17", "Total 19.50"],
  "queries": [
    { "text": "A-17", "match": "exact", "expected": [1, 0] },
    { "text": "A17", "match": "exact", "expected": [0, 0] }
  ]
}
```
