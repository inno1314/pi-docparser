# pi-docparser

A standalone [Pi](https://shittycodingagent.ai/) package that adds local document-understanding tools plus a companion `parse-document` skill for AI agents.

It wraps [`@llamaindex/liteparse`](https://github.com/run-llama/liteparse) 2.10.1, a Rust/PDFium-based local parser. Document processing stays on the local machine, with no LLM parsing or API key required. On macOS 14 or newer, automatic OCR prefers the bundled Apple Vision helper after native-text extraction; other systems and failed automatic Vision attempts fall back to LiteParse/Tesseract. Built-in Tesseract may download missing language data unless local `.traineddata` files are supplied; configuring `ocrServerUrl` sends OCR work to that server.

## What this package provides

### Extension tools

This package registers three tools:

| Tool                  | Purpose                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `document_parse`      | Parse a local document to `text` or stable `json`, save the full result to a temp file, and optionally save screenshots. |
| `document_search`     | Find keywords, globs, or regexes in a local document and return every match with page, bounding box, and context.        |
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

5.0.0 replaces `document_search`'s single `phrase` with `queries` and `match` modes; see the changelog.

## Installation

Install directly with Pi:

```bash
pi install github:inno1314/pi-docparser
```

Or via Git URL:

```bash
pi install git+https://github.com/inno1314/pi-docparser.git
```

### Oh My Pi (`omp`)

```bash
omp plugin install github:inno1314/pi-docparser#main
```

Or upstream npm release:

```bash
pi install npm:pi-docparser
```

## Example model tool calls

These are representative tool calls Pi may make internally. Prefer small page ranges and repeat with the next bounded range when needed.

### Extract plain text

```text
document_parse({
  path: "./docs/contract.pdf",
  targetPages: "1-10"
})
```

Useful for summarizing, quoting, reviewing, or answering questions where layout coordinates are not needed.

### Extract JSON with bounding boxes

```text
document_parse({
  path: "./reports/financial-report.pdf",
  format: "json",
  targetPages: "1-3"
})
```

Useful when an agent needs page structure, text coordinates, or bounding boxes.

### Find keywords and get source locations

```text
document_search({
  path: "./lectures/quantum-cryptography.pdf",
  queries: ["квант*", "протокол BB84", "секретн* ключ*"],
  targetPages: "1-50",
  maxResults: 50
})
```

All queries are searched in one pass. The result lists, per query, the total match count and every page with a match, then detailed hits grouped by page: the matched text with surrounding context, a bounding box in PDF points (origin at the page's top-left corner), one box per line for matches that wrap, and whether the text came from the native text layer or OCR.

`path` may also name a folder. Every supported document in it and its subfolders is searched (at most 100 documents; hidden files, Office lock files, and symbolic links are skipped), each in its own isolated worker job. The result adds per-document match counts and pages, lists documents without matches, notes pages without text or a reached `maxPages` per document, and reports documents that could not be searched instead of failing the whole call. `maxResults` is then shared across documents and queries. The first search of a folder parses and OCRs every document; the page cache makes later searches fast.

Matching modes (`match`):

- `glob` (default): whole words. `*` matches any letters inside a word (`квант*` finds `квантовый`, `квантовой`), `?` matches one letter, and a standalone `*` matches any one word. Punctuation between words is ignored.
- `substring`: literal text anywhere, including inside words and symbols such as `fodhelper.exe`.
- `regex`: a JavaScript regular expression with the `u` and `m` flags, run on the original text. `\b` is ASCII-only; use `(?<!\p{L})` for word boundaries in other scripts.

`glob` and `substring` ignore case (unless `caseSensitive: true`), accents, and the difference between `ё` and `е`, while keeping `й` distinct from `и`. They also normalize ligatures, dashes, and quotes, and match across line breaks, hyphenated word breaks (`устанавлива-` / `ется`), and letter-spaced glyphs. `fuzzy: true` (glob only) also accepts small spelling differences in wildcard-free words of four or more letters, such as OCR misreadings; numbers are never matched fuzzily, and fuzzy hits are labeled.

Native text yields exact word boxes. OCR text arrives as whole lines, so a match inside an OCR line gets an estimated box, marked `~`. Pages that have no extractable text are listed separately, because matches on them cannot be found: either OCR was off or it recognized nothing.

`maxResults` caps detailed hits, shared fairly between queries so a frequent keyword cannot crowd out rare ones. Match totals and page lists always cover every match on the searched pages.

Parsed page text, including OCR output, is cached and shared by `document_parse` and `document_search`, so repeated work on an unchanged document skips parsing, Office conversion, and OCR: parsing a scan and then searching it OCRs it once. The cache lives in a private per-user directory (`$TMPDIR/pi-docparser-cache-<uid>`, mode `0700`; override with `PI_DOCPARSER_CACHE_DIR`). Its keys combine file identity (path, size, inode, and modification time) with the OCR and page settings. Entries expire after seven days, the cache keeps at most 256 MiB, and the least recently used entries are evicted first. Password-protected documents are never cached. Deleting the directory is always safe.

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
  targetPages: "1-4",
  screenshotPages: "2,4"
})
```

The parse result and screenshots are separate artifacts. If optional screenshot rendering fails, the completed parse output remains available and the tool returns a warning.

### Parse a password-protected document

```text
document_parse({
  path: "./docs/protected.pdf",
  targetPages: "1-5",
  password: "user-provided-password"
})
```

### Use offline/custom OCR data

```text
document_parse({
  path: "./scans/report.pdf",
  targetPages: "1-5",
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

Use JSON `textItems`, `document_search`, `document_screenshot`, or a narrower `targetPages` selection instead.

## Defaults and limits

Requests are rejected rather than silently clamped.

| Behavior                           | Default                                      | Limit                                                             |
| ---------------------------------- | -------------------------------------------- | ----------------------------------------------------------------- |
| Pages parsed/searched (`maxPages`) | 100                                          | 1–1000                                                            |
| OCR workers (`numWorkers`)         | `min(4, max(1, availableParallelism() - 1))` | 1–8                                                               |
| OCR/rendering DPI (`dpi`)          | 150                                          | 72–300                                                            |
| Search hits (`maxResults`)         | 50                                           | 1–200                                                             |
| Search queries (`queries`)         | —                                            | 1–20 per call; each nonblank, 1 KiB UTF-8                         |
| Documents per folder search        | —                                            | 100; at most 10,000 folder entries scanned                        |
| Page-selection input               | —                                            | 16 KiB UTF-8, 1000 tokens, 1000 pages of pre-dedup expansion work |
| Page number                        | —                                            | 1–4,294,967,295                                                   |
| Screenshot selection               | page 1 for `document_screenshot`             | at most 4 explicit pages; no `all` or `*`                         |

`maxPages` counts pages actually parsed or explicitly selected, not the highest sparse page number. For example, `targetPages: "2,100"` selects two pages. `document_parse.screenshotPages` is optional and creates no screenshots when omitted; when supplied, it follows the same explicit four-page limit.

Parse and search results report the document's total page count next to the pages processed (`Pages searched: 100 of 607`), so a reached `maxPages` limit is explicit. The total is counted by probing single pages without OCR, which takes milliseconds.

Safety budgets:

- parsed text or JSON artifact: 256 MiB
- saved screenshot: 25 MiB per PNG and 64 MiB per screenshot job
- inline screenshot images: 3 MiB per PNG and 12 MiB raw total per tool result
- worker request/response: 64 KiB/1 MiB, with a 64 KiB retained stderr tail
- native operation timeout: one internal, non-configurable 10-minute deadline, starting when the job reaches the front of the queue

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

LiteParse 2.10.1 handles image conversion natively, with no external image-conversion tool required. Many Office, presentation, and spreadsheet formats still require LibreOffice.

## Tool behavior notes

### `document_parse`

- Writes bounded plain text or the stable projected JSON contract to a temp file.
- Returns a bounded preview and the full output path.
- Supports `targetPages`, OCR options, `password`, `tessdataPath`, and optional explicit `screenshotPages`.
- Defaults `maxPages` to 100.
- Enforces a hard `maxPages` maximum of 1000.

### `document_search`

- Parses and searches inside the isolated native worker.
- Returns projected hits with `pageNum`, `text`, `x`, `y`, `width`, `height`, and optional confidence/font data.
- Reports count or response-byte truncation explicitly.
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

## Third-party dependency: LiteParse

This package depends on:

- [`@llamaindex/liteparse`](https://github.com/run-llama/liteparse) 2.10.1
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
