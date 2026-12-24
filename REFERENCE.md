# DocParser reference

See the [README](./README.md) for installation and examples of what to ask your agent.

DocParser uses [`@llamaindex/liteparse`](https://github.com/run-llama/liteparse) 2.23.4, a Rust/PDFium-based local parser. On macOS 14 or newer, automatic OCR prefers the bundled Apple Vision helper after native-text extraction. Other systems and failed automatic Vision attempts fall back to LiteParse/Tesseract. Tesseract may download missing language data unless local `.traineddata` files are supplied. Configuring `ocrServerUrl` sends OCR work to that server.

## What this package provides

### Extension tools

This package registers three tools:

| Tool                  | Purpose                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `document_parse`      | Parse a local document to `text` or stable `json`, save the full result to a temp file, and optionally save screenshots. |
| `document_search`     | Find text in a file or folder. Get counts and pages alone, or a window of excerpts with positions.                       |
| `document_screenshot` | Render up to four document pages as PNGs, return bounded image blocks, and save every PNG to a temp folder.              |

Use `document_parse` for extraction, `document_search` for citations/source locations, and `document_screenshot` when visual layout, charts, signatures, dense tables, or page appearance matter.

### Skill

Ships a `parse-document` skill that teaches agents to:

- prefer `document_parse` over raw `lit` CLI commands
- choose text vs JSON output deliberately
- request small, explicit page ranges
- search before screenshotting when looking for known text
- use saved output paths for selective follow-up

## Requirements and compatibility

- Node.js 22.19 or newer. When the host runs under Bun, the worker still needs a separate Node.js executable on `PATH`. Use `PI_DOCPARSER_NODE_PATH` to supply its absolute path.
- Pi installed and working; Pi 0.83 is the development and test baseline
- local machine access to readable regular files you want to parse
- LibreOffice for many Office, presentation, and spreadsheet conversion paths

The Pi core peer ranges follow Pi's `"*"` package policy. That avoids pinning the host's core packages; it does not promise compatibility with every historical Pi version.

Office files, including PPTX presentations, are accepted directly. The worker converts them to PDF with a job-owned LibreOffice profile before parsing, searching, or rendering screenshots. Call the document tool directly; agents do not need to run LibreOffice themselves.

The Node floor, safer defaults and hard limits, removal of all-page screenshot behavior, bounded result details, and stable projected JSON are 4.0.0 breaking changes.

### Migrating to 6.0

| Earlier calls                             | 6.0                                             |
| ----------------------------------------- | ----------------------------------------------- |
| `targetPages: "2,100"` on parse or search | `pages: "2,100"` on any of the three tools      |
| `maxResults: 5`                           | `output: "hits", limit: 5`                      |
| Requesting one excerpt only to see counts | `output: "summary"` without `limit` or `offset` |
| Escaping a part number for regex          | `match: "exact"` for a literal substring        |

Old parameter names are rejected. `screenshotPages` on `document_parse` still selects additional PNGs independently. The saved JSON format is unchanged. Tool `details` now carry `contractVersion: 6` and `coverage`. Search consumers should use `nextOffset` rather than `truncatedByCount` and sort returned excerpts by `ordinal` across documents. Screenshot `inlineIndex` identifies the one-based image block or is `null` for saved-only PNGs.

## Example model tool calls

These are representative tool calls Pi may make internally. Prefer small page ranges and repeat with the next bounded range when needed.

### Extract plain text

```text
document_parse({
  path: "./docs/contract.pdf",
  pages: "1-10"
})
```

Useful for summarizing, quoting, reviewing, or answering questions where layout coordinates are not needed.

### Extract JSON with bounding boxes

```text
document_parse({
  path: "./reports/financial-report.pdf",
  format: "json",
  pages: "1-3"
})
```

Useful when an agent needs page structure, text coordinates, or bounding boxes.

### Find documents and matching pages

```text
document_search({
  path: "./lectures",
  queries: ["квант*", "протокол BB84", "секретн* ключ*"],
  output: "summary",
  maxPages: 300
})
```

The summary counts all matches on searchable pages, per query and document. It lists matching page ranges, skipped files and coverage gaps without sending excerpts or coordinates. A page list is not a histogram. Each query counts independently, so two queries can match the same text.

A directory search includes subfolders, skips hidden entries, Office lock files and symbolic links, and accepts at most 100 supported documents and 10,000 directory entries. Use `.` explicitly for the current folder. A file that fails is reported separately from files with no matches. If all files fail, the call fails.

### Get excerpts and positions

```text
document_search({
  path: "./lectures/quantum-cryptography.pdf",
  queries: ["протокол BB84"],
  pages: "32-48",
  limit: 5
})
```

`output: "hits"` (default) includes the same counts and page lists plus excerpts. In OMP, repeat `--queries` for each phrase:

```sh
document_search ./lectures --queries 'квант*' --queries 'протокол BB84' --output summary
document_search ./lectures/quantum-cryptography.pdf --pages 32-48 --queries 'протокол BB84' --limit 5
```

- `limit` caps excerpts across **all** files and queries together. It does not stop searching or counting. `offset` skips that many excerpts, starting at 0. Both options are invalid for `summary`.
- Results take one match per file/query pair each round, in sorted path order then query order. Each pair follows page and text order. This is not a relevance ranking.
- To continue, pass the printed `offset` with the same documents, queries in the same order, matching options and page settings. Changing `limit` is fine. Excerpts stop at a whole record within 48 KiB, so use the reported offset rather than adding the requested limit. No `Next` means no more excerpts. If files or coverage change, start over. A later folder window can require a second pass over the contributing files.
- `⟦…⟧` marks the match. Positions are `(x,y,width,height)` in PDF points from the top left. `~` marks an estimate, for example part of an OCR line. `ocr` indicates recognized text and `fuzzy` an approximate spelling.
- Text lists show at most 60 ranges per page list and 30 unmatched file names. An explicit note identifies omissions. Narrow `pages` or `path` for more detail. Structured results keep the lists and set `listsTruncated`.

### Choose how to match

| `match`          | Use for                                              | Behavior                                                                                                                                                                                                 |
| ---------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `glob` (default) | Words and phrases, e.g. `квант*`, `протокол * ключ*` | Whole words. `*` and `?` match zero or more and one letter or digit respectively. A separate `*` matches one word in a phrase. Punctuation between words is ignored.                                     |
| `substring`      | Normalized fragments inside words                    | Treats a hyphen in the query as optional. `AB-123` can also find `AB123`.                                                                                                                                |
| `exact`          | Literal text such as `C++`, `a+b` or `AB-123`        | Case-sensitive by default. Keeps punctuation, accents, internal whitespace and line-break hyphens. `AB-123` also matches inside `XAB-123Y`, not `AB123`.                                                 |
| `regex`          | JavaScript patterns without enclosing slashes        | Runs on reconstructed lines with `gmu` and, by default, `i`. Whitespace and line-break hyphenation have already been processed. `\\b` is ASCII-only; use Unicode letter or digit classes for boundaries. |

Search works on extracted text or OCR, one physical page at a time. Even `exact` uses the reading order and geometric separators between text items, not the original PDF bytes. `caseSensitive` defaults to false except in `exact` and only changes case matching. `glob` and `substring` also normalize accents, `ё/е` (but not `й/и`), ligatures, dashes, quotes and line-break hyphenation. `fuzzy: true` is for `glob` only. It tolerates small spelling errors in wildcard-free words of at least four letters, never numbers.

### Reading order and punctuation

Text output, JSON items and search use the same reading order. DocParser reads parallel blocks of horizontal prose down each column, from left to right. Short tabular cells stay in row order. On pages with both native and recognized text, the position of each line determines where it belongs. Columns are inferred from whitespace and line geometry, not from language. Use `document_screenshot` to check ambiguous layouts.

Native PDF extraction preserves typographic punctuation. For example, `QUAY-52` and `QUAY‑52` are distinct in `exact` and `regex`, but `substring` matches both. Use `[-−]` in a regex when either a hyphen or a mathematical minus is acceptable. OCR can still misread similar marks.

### Check coverage before claiming absence

`complete` means the requested pages were available, not that OCR is infallible. For example, a complete search of `pages: "32-48"` says nothing about page 49. Without `pages`, the first 100 pages of each file are processed by default. A reached page limit with further or unknown pages, missing page numbers, textless pages or skipped files can make coverage `partial`. `unavailable` means there was nothing to check. Follow the reported gaps, turn on OCR if disabled or inspect the affected pages visually. A limited excerpt list or shortened parse preview does not change coverage.

### Page cache

`document_search` and `document_parse` share text, OCR results and positions by physical page. After searching the first 100 pages, parsing `pages: "30-60"` reuses those 31 pages. Extending the search to `maxPages: 150` extracts only pages 101 through 150 if they exist. Explicit ranges, sparse selections and the default first pages use the same entries.

Changing the file or extraction settings such as OCR language, engine, DPI or small-text handling starts a separate cache. Changing the query, format, page budget or selection does not invalidate other pages. `cached: true` in the tool details means no fresh extraction was needed. A partial hit reports `false` even though the cached pages were reused. Office files still need conversion when any requested page is missing. Screenshots are rendered separately.

The worker uses Node's built-in SQLite in a private per-user directory (`$TMPDIR/pi-docparser-cache-<uid>`, mode `0700`; override with `PI_DOCPARSER_CACHE_DIR`). One transaction stores all new pages for a request. Oversized pages skip caching. On writes, cleanup removes entries unused for seven days and evicts the least recently used entries above 256 MiB of payloads. Reads refresh the timestamp. Documents opened with a password are never cached. If the cache is unavailable the worker extracts text normally. You can delete the cache directory at any time.

The first request after upgrading from the per-file JSON cache extracts pages again. Older cache files are not read by this version. Remove the old cache directory before upgrading if you want to reclaim its space.

### Render pages for visual inspection

```text
document_screenshot({
  path: "./reports/financial-report.pdf",
  pages: "4",
  dpi: 150
})
```

Omitting `pages` renders page 1. A call may name at most four explicit pages; `all` and `*` are rejected. Use bounded repeated calls for more pages.

### Parse and save screenshots together

```text
document_parse({
  path: "./reports/financial-report.pdf",
  pages: "1-4",
  screenshotPages: "2,4"
})
```

The parse result and screenshots are separate artifacts. If optional screenshot rendering fails, the completed parse output remains available and the tool returns a warning.

### Parse a password-protected document

```text
document_parse({
  path: "./docs/protected.pdf",
  pages: "1-5",
  password: "user-provided-password"
})
```

### Use offline/custom OCR data

```text
document_parse({
  path: "./scans/report.pdf",
  pages: "1-5",
  ocr: "auto",
  ocrEngine: "tesseract",
  ocrLanguage: "eng",
  tessdataPath: "/path/to/tessdata"
})
```

`tessdataPath` points LiteParse/Tesseract at locally supplied `.traineddata` files. This is useful for air-gapped environments, predictable offline operation, or custom language packs. Without supplied local language data, built-in OCR may download missing data.

## Stable JSON contract

`format: "json"` writes a project-owned, stable `{ pages, text }` projection rather than the raw upstream LiteParse object:

```json
{
  "pages": [
    {
      "pageNum": 1,
      "width": 612,
      "height": 792,
      "text": "...",
      "textItems": [
        {
          "text": "Revenue",
          "x": 72,
          "y": 120,
          "width": 48,
          "height": 12,
          "fontName": "Helvetica",
          "fontSize": 12,
          "confidence": 0.99
        }
      ]
    }
  ],
  "text": "..."
}
```

Every page contains `pageNum`, `width`, `height`, `text`, and `textItems`. Every text item contains `text`, `x`, `y`, `width`, and `height`; `fontName`, `fontSize`, and `confidence` are optional. Upstream-only fields such as `markdown`, `images`, `imageErrorCount`, and metadata are not exposed implicitly. The artifact is compact JSON and field order is stable.

Removed LiteParse v1 options are not supported:

- `preciseBoundingBox`
- `preserveLayoutAlignmentAcrossPages`

Use JSON `textItems`, `document_search`, `document_screenshot`, or a narrower `pages` selection instead.

## Defaults and limits

Requests are rejected rather than silently clamped.

| Behavior                                   | Default                                      | Limit                                                             |
| ------------------------------------------ | -------------------------------------------- | ----------------------------------------------------------------- |
| Pages parsed/searched (`maxPages`)         | 100                                          | 1–1000                                                            |
| OCR workers (`numWorkers`)                 | `min(4, max(1, availableParallelism() - 1))` | 1–8                                                               |
| OCR/rendering DPI (`dpi`)                  | 150                                          | 72–300                                                            |
| Excerpts per response (`limit`, hits only) | 50                                           | 1–200                                                             |
| Excerpts to skip (`offset`, hits only)     | 0                                            | Non-negative safe integer                                         |
| Search queries (`queries`)                 | —                                            | 1–20 per call; each nonblank, 1 KiB UTF-8                         |
| Documents per folder search                | —                                            | 100; at most 10,000 folder entries scanned                        |
| Page-selection input                       | —                                            | 16 KiB UTF-8, 1000 tokens, 1000 pages of pre-dedup expansion work |
| Page number                                | —                                            | 1–4,294,967,295                                                   |
| Screenshot selection                       | page 1 for `document_screenshot`             | at most 4 explicit pages; no `all` or `*`                         |

`maxPages` counts pages actually parsed or explicitly selected, not the highest sparse page number. For example, `pages: "2,100"` selects two pages. `document_parse.screenshotPages` is optional and creates no screenshots when omitted; when supplied, it follows the same explicit four-page limit.

Parse and search report coverage and the known page count (for example `Coverage: partial | 100/607 pages | maxPages=100`). If the total cannot be determined, an exhausted `maxPages` budget still produces a warning.

Safety budgets:

- parsed text or JSON artifact: 256 MiB
- saved screenshot: 25 MiB per PNG and 64 MiB per screenshot job
- inline screenshot images: 3 MiB per PNG and 12 MiB raw total per tool result
- worker request/response: 64 KiB/1 MiB, with a 64 KiB retained stderr tail
- native operation timeout: a 10-minute deadline starting when the job reaches the front of the queue, with a separate 2-minute timeout for LibreOffice conversion

A PNG omitted from inline image blocks because of the inline limits is still saved, and its path is returned for follow-up inspection.

## Isolation, cancellation, and failures

All parse, search, and screenshot native work shares one fair FIFO per extension activation. Each active operation runs in a fresh child process, so LiteParse/PDFium/Tesseract native crashes, aborts, or fatal worker out-of-memory failures become tool failures instead of bringing down the Pi process. The parent process does not import LiteParse's native module.

Queued cancellation removes the job before a worker starts. Active cancellation and the internal 10-minute timeout terminate the worker process tree and wait for teardown before another native job starts. Cancellation, timeout, native crash, protocol failure, and ordinary parse errors are reported distinctly. If process teardown cannot be confirmed, the executor fails closed and rejects later jobs for that activation.

On Windows, descendant cleanup after an instantaneous native worker crash is best effort because the root may exit before the process tree can be addressed. This does not weaken containment of the Pi process itself.

## Output paths and previews

Successful full outputs are written to OS temporary directories and returned in the tool result:

- `document_parse`: `.../pi-document-parse-*/parsed.txt` or `parsed.json`
- optional parse screenshots: `.../pi-document-parse-*/screenshots/page_<n>.png`
- `document_screenshot`: `.../pi-document-screenshot-*/screenshots/page_<n>.png`

`document_parse` returns only a 20-line/2 KiB preview plus the saved path. Use `read` on that path for the full content. Text output starts every page with a `--- page N ---` line, so excerpts keep their page numbers. `document_screenshot` returns eligible bounded image blocks and paths for every saved PNG; use the paths for images omitted from inline content. Outputs remain temporary by default—copy them to a chosen persistent location when the user requests durable artifacts.

## Supported inputs

This package supports LiteParse's local formats, including:

- PDF
- DOC / DOCX / DOCM / ODT / RTF / Pages
- PPT / PPTX / PPTM / ODP / Keynote
- XLS / XLSX / XLSM / ODS / CSV / TSV / Numbers
- PNG / JPG / JPEG / GIF / BMP / TIFF / WebP / SVG

LiteParse handles image conversion natively, with no external image-conversion tool required. Many Office, presentation, and spreadsheet formats still require LibreOffice.

## Tool behavior notes

### `document_parse`

- Writes bounded plain text or the stable projected JSON contract to a temp file.
- Returns a bounded preview and the full output path.
- Supports `pages`, OCR options, `password`, `tessdataPath`, and optional explicit `screenshotPages`.
- Defaults `maxPages` to 100.
- Enforces a hard `maxPages` maximum of 1000.

### `document_search`

- Parses and searches inside the isolated native worker.
- Returns counts and matching pages. Optional excerpts include text, page, position, source and available OCR confidence.
- Reports how to continue when more excerpts are available.
- Use before screenshotting when searching for known text.

### `document_screenshot`

- Renders one page at a time, up to four explicit pages, and saves every PNG.
- Returns only PNGs within the inline image budgets as image content blocks.
- Can render supported non-PDF documents when required Office conversion tools are installed.

### OCR notes

OCR tries native document text first. Apple Vision also processes pages where LiteParse detects image or outlined text content alongside a native layer. On those pages, it retains the native text and adds recognized lines not already covered by native text.

Legacy CP1251 recovery starts once a native page shows several consistent signs of misdecoded Cyrillic; it then repairs every native page of that document, since the same unmapped font is reused. Short words, initials, abbreviations, and LaTeX T2A `ё` and `«»` are repaired too. Lines with accented Latin prose and OCR output are left as-is.

- `ocrEngine: "auto"` prefers the bundled Apple Vision helper on macOS 14 or newer and falls back to LiteParse/Tesseract. Other systems use Tesseract.
- `ocrEngine: "vision"` requires macOS 14 or newer and fails instead of falling back when Vision is unavailable.
- `ocrEngine: "tesseract"` forces LiteParse/Tesseract.
- `ocrServerUrl` takes precedence over the local backend selection.
- The Apple Vision helper is a signed universal `arm64`/`x86_64` binary. It prefers the Neural Engine for each supported compute stage, uses `.accurate` recognition and language correction, processes bounded page batches, and returns line bounding boxes and confidence.
- Common Tesseract language codes such as `eng`, `deu`, `fra`, `rus`, and `jpn` map to Apple Vision identifiers. Native BCP-47 identifiers are also accepted.
- `ocrLanguages` is joined into a multilingual language string for Tesseract. HTTP OCR servers receive only the first entry.
- Tesseract may download missing language data. For local-only data, use `tessdataPath` or set `TESSDATA_PREFIX`.

## Host dependencies

### LibreOffice

Needed for Office documents, presentations, and spreadsheets. DocParser checks `PATH` and the standard macOS and Windows installation folders. For a custom installation, set `PI_DOCPARSER_LIBREOFFICE_PATH` to the full executable path.

```bash
# macOS
brew install --cask libreoffice

# Ubuntu / Debian
apt-get install libreoffice

# Windows
winget install -e --id TheDocumentFoundation.LibreOffice
```

## Doctor command

If an operation reports a worker or LibreOffice dependency failure, run:

```text
/docparser:doctor
```

Run it inside Pi or Oh My Pi. It parses a bundled PDF with the same Node worker and native LiteParse binding the document tools use. It also runs `--version` with the exact LibreOffice executable used for conversion. You can pass a file to see whether LibreOffice is required for its format. The command can install LibreOffice after confirmation. It does not test OCR language data or remote OCR services.

On Windows, if Node is missing or outdated, run `winget install -e --id OpenJS.NodeJS.LTS` and restart the host so it sees the updated `PATH`. If LiteParse's native binding cannot load, check that the plugin was installed with npm optional dependencies enabled.

Examples:

```text
/docparser:doctor
/docparser:doctor @./slides.pptx
```

## Known limitations

- OCR quality depends on scan quality, page layout, the chosen language, and available language data.
- Office-family conversion paths may depend on LibreOffice.
- Successful artifacts remain in temporary directories until OS cleanup; copy files that must persist.
- A worker may still exhaust its own memory, but child-process isolation prevents that failure from terminating Pi.
- Native LiteParse npm packages are platform-specific; unsupported platforms need upstream LiteParse support.

## Local benchmarks

Run `bun run bench` from a development checkout after installing the locked dependencies. To compare two versions, pass `--compare PATH` pointing to another trusted checkout. See the [benchmark guide](https://github.com/inno1314/pi-docparser/tree/main/benchmarks) for fixtures, platform requirements, scoring and reproducible comparisons. The corpus, reports and tokenizer are not shipped with the plugin.

## Third-party dependency: LiteParse

This package depends on:

- [`@llamaindex/liteparse`](https://github.com/run-llama/liteparse) 2.23.4
- license: Apache-2.0
- purpose: local document parsing, OCR, screenshots, search, and conversion support

LiteParse documents its upstream dependencies and platform requirements. See:

- repository: https://github.com/run-llama/liteparse
- npm package: https://www.npmjs.com/package/@llamaindex/liteparse
- docs: https://developers.llamaindex.ai/liteparse/

Additional attribution details are listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).

## License

This package is licensed under the MIT License. See [LICENSE](./LICENSE).
