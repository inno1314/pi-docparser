# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows semantic versioning.

## [6.1.1] - 2026-12-25

### Fixed

- Parse and search read multi-column prose down each column instead of alternating between neighboring lines.
- Scanned body text now precedes a selectable footer on mixed pages, including when reading cached text.
- Native PDF extraction preserves mathematical minus signs, nonbreaking hyphens and typographic punctuation for literal searches and regular expressions. Normalized searches still match across dash variants.

## [6.1.0] - 2026-12-25

The tool parameters and saved JSON format are unchanged from 6.0.0 on `main`. If you are upgrading from the previous tag, `v5.1.0`, see the [6.0 migration guide](./REFERENCE.md#migrating-to-60).

### Added

- Search and parse now reuse individual pages across different ranges and page budgets. After searching pages 1 through 100, reading pages 30 through 60 skips parsing and OCR for those pages.

### Changed

- Page counts now come from the original LiteParse call, including searches on selected pages.
- A local SQLite cache stores new pages together. The first request after upgrading rebuilds the requested pages because the previous JSON cache is no longer read.
- Plain text reads skip word positions. Large JSON exports stream text without joining the entire document first.
- Search reuses normalized text and fuzzy word comparisons. Continuing a folder search within the first 200 hits no longer needs a second pass.

### Fixed

- Apple Vision no longer repeats a line when its words are stored in separate native PDF text boxes.
- Parallel Vision jobs now report the first recognition error without racing other page operations.
- A LibreOffice conversion timeout stops the worker process tree before the next queued document starts.

## [6.0.0] - Development milestone, not released separately

### Breaking changes

- Use `pages` instead of `targetPages` for parsing and searching. `screenshotPages` still selects optional PNGs independently.
- Replace `maxResults` with `limit` for excerpts. Hits now rotate across files and queries in stable rounds. Use `nextOffset` instead of `truncatedByCount` in structured results.
- Blank search paths no longer select the current folder. Use `.` explicitly. A folder where all documents failed is an error, not a negative search result.

### Added

- `document_search` supports `output: "summary"` for counts and pages without excerpts, and `output: "hits"` with `offset` for continuation.
- `match: "exact"` finds literal text, including punctuation, with case sensitivity on by default.
- All three tools report coverage separately from preview or excerpt limits. Screenshot results identify which saved pages appear inline.

## [5.1.0] - 2026-12-07

### Added

- reported the document's total page count in `document_parse` and `document_search` results (`100 of 607`), with an explicit note when `maxPages` stopped the work early

## [5.0.0] - 2026-12-07

### Breaking Changes

- replaced `document_search`'s `phrase` with `queries` (1–20 keywords per call, 1 KiB each) and `match: "glob" | "substring" | "regex"`; hits now carry the query index, the matched text with context, and a text or OCR source, and their boxes cover the match rather than the whole text item
- removed the automatic fuzzy fallback that returned near-miss words when no exact match existed; fuzzy matching is now opt-in with `fuzzy: true`

### Added

- added a signed universal Apple Vision OCR helper for macOS 14 or newer, with Neural Engine preference, line bounding boxes, confidence values, language mapping, and bounded parallel page batches
- added `ocrEngine: "auto" | "vision" | "tesseract"` to parsing and search; automatic mode preserves native text first, prefers Vision on macOS, and falls back to LiteParse/Tesseract
- added keyword search with whole-word globs (`квант*`, `?`, standalone `*` for one word), substring and regex modes, case/accent/`ё`-insensitive matching, and matches across line breaks, hyphenated word breaks, and letter-spaced glyphs
- added per-query match totals and page lists that cover every match, fair sharing of `maxResults` between queries, multi-line hit boxes, and a report of pages without extractable text
- added a private, bounded on-disk cache of parsed and OCRed page text shared by `document_parse` and `document_search`, so repeated work on an unchanged document skips parsing and OCR
- marked each page in `document_parse` text output with a `--- page N ---` line
- added folder search: `document_search` accepts a folder as `path`, searches up to 100 documents in it and its subfolders, reports matches per document, and skips documents that fail
- made the tools self-describing for agents that see only tool descriptions and CLI help: `document_search` and `document_parse` descriptions say when to search instead of parsing and grepping, parse results point to `document_search`, and unmatched glob queries get hints to try `word*` or `fuzzy: true`

### Fixed

- showed the model every returned search hit instead of the first 20 lines
- recovered short misdecoded Cyrillic words (`в`, `что`, `где`), initials, abbreviations (`ВМК`, `гг.`), LaTeX T2A `ё` and `«»`, and briefly worded pages of an affected document, so search finds them
- converted supported Office documents to PDF in the isolated worker with a job-owned LibreOffice profile, avoiding direct native PPTX parsing crashes
- restored DocParser startup in Oh My Pi and moved dependency installation progress to the status bar
- preserved valid accented text by requiring evidence of misdecoded Cyrillic before repairing native PDF text
- added Apple Vision OCR for mixed pages with a native text layer and raster scans or outlined text, without replacing the native text
- used the same LibreOffice executable in Doctor and Office conversion, including installations outside `PATH`
- made Doctor parse a bundled PDF with the native worker and report missing or unusable Node.js and LiteParse installations

### Tests

- added macOS Vision OCR integration, language mapping, package-content, protocol compatibility, and cross-platform fallback coverage

## [4.0.0] - 2026-08-03

### Breaking Changes

- raised the minimum Node.js version to `22.19.0`; Pi `0.83.0` is the development and test baseline, while Pi core peer ranges follow the `"*"` host-resolution policy
- changed the default `maxPages` from `1000` to `100`, retained `1000` as the hard maximum, and added strict page, worker, DPI, search, and output budgets
- changed screenshot requests to default to page 1, allow at most four explicit pages, reject `all`/`*`, and return only bounded inline images while preserving every accepted PNG by saved path
- stabilized JSON output as a bounded project-owned `{ pages, text }` projection instead of exposing additional upstream fields implicitly

### Fixes

- isolated each LiteParse native operation in a fresh child process behind one document-only FIFO so native crashes and worker out-of-memory failures do not terminate Pi
- added active and queued cancellation, an internal 10-minute operation timeout, process-tree teardown, and fail-closed behavior when teardown cannot be confirmed
- made parse and screenshot publication atomic and job-owned so failed or cancelled work does not publish partial artifacts or remove an earlier completed parse
- removed the obsolete ImageMagick preflight and installation requirement because supported image inputs are converted natively

### Dependencies

- upgraded `@llamaindex/liteparse` from `2.0.1` to exactly `2.10.1`
- updated `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` development dependencies to exactly `0.83.0`

### Tests

- added policy, executor, worker, output-projection, tool, dependency, metadata, native-fixture, packed-install, and process-cleanup coverage, including cross-platform process-tree behavior

## [3.0.0] - 2026-05-28

### Breaking Changes

- upgraded `@llamaindex/liteparse` from `1.5.3` to `2.0.1` and migrated to the LiteParse v2 Node API
- removed unsupported LiteParse v1 options from the public tool schema:
  - `preciseBoundingBox`
  - `preserveLayoutAlignmentAcrossPages`
- changed default `maxPages` from `10000` to LiteParse v2's default `1000`
- changed JSON parse output to the LiteParse v2 result shape: `{ pages, text }`

### Added

- added `document_search` for phrase search with page numbers and bounding boxes
- added `document_screenshot` for direct page rendering as PNG image content blocks plus saved temp files
- added optional `password` support for encrypted/password-protected documents
- added optional `tessdataPath` support for offline/custom Tesseract OCR data
- added helpful guidance when removed LiteParse v1 options are supplied

### Changed

- updated `document_parse` screenshot handling for the LiteParse v2 async screenshot API
- relaxed screenshot documentation away from PDF-only behavior; LiteParse v2 can screenshot supported converted formats when host tools are installed
- simplified host dependency checks to LibreOffice and ImageMagick in line with LiteParse v2 docs
- updated README, skill guidance, and third-party notices for LiteParse v2 and the new tools

## [2.0.0] - 2026-05-13

### Breaking Changes

- migrated Pi package integration from `@mariozechner/*` to `@earendil-works/*`; consumers must use the new scope
- raised minimum supported Node.js version from `>=18` to `>=20.6.0`

### Changed

- upgraded `@llamaindex/liteparse` from `1.0.0` to `1.5.3`
- updated extension imports and type usage to `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent`
- tightened peer dependency ranges for Pi packages to `^0.74.0`
- switched repository package management to pnpm:
  - added `pnpm-lock.yaml`
  - removed `bun.lock`
  - removed `package-lock.json`

### Security

- added pnpm dependency hardening settings in `pnpm-workspace.yaml`:
  - `ignoreScripts: true`
  - `minimumReleaseAge: 4320` (3 days)
  - `minimumReleaseAgeStrict: true`
  - `blockExoticSubdeps: true`

### Documentation

- updated README runtime requirement to Node.js `20.6+`

## [1.1.1] - 2026-03-20

### Fixed

- added explicit `extension` and `skill` npm keywords so the Pi package gallery can show the correct package type badges for `pi-docparser`

## [1.1.0] - 2026-03-20

### Changed

- renamed the dependency diagnostic command from `/docparser-doctor` to `/docparser:doctor`
- improved `/docparser:doctor` so missing dependencies are reported as normal diagnostics instead of error-style command failures
- added a dedicated in-progress loader while automatic dependency installation commands are running
- unified doctor install guidance and auto-install command generation, including correct Homebrew cask usage for LibreOffice on macOS

## [1.0.1] - 2026-03-20

### Changed

- added Pi package gallery preview image metadata
- added concrete `document_parse` usage examples to the README
- added GitHub repository metadata to improve the npm package listing

## [1.0.0] - 2026-03-20

Initial public release.

### Added

- `document_parse` pi extension powered by LiteParse for PDFs, Office documents, spreadsheets, CSV files, and common images
- OCR support, text or JSON output, page targeting, and optional PDF screenshot extraction
- `/docparser-doctor` command for host dependency checks and guided setup hints
- `parse-document` skill, package docs, third-party notices, and preview assets
- Bun-based validation scripts for formatting with `oxfmt`, linting with `oxlint`, and TypeScript type checks
