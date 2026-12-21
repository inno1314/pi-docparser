# DocParser

DocParser is a plugin for [Pi](https://shittycodingagent.ai/) and [Oh My Pi](https://github.com/can1357/oh-my-pi) that lets an agent search and read local documents. It supports PDFs, Word documents, presentations, spreadsheets and scanned images.

Searching works much like Ctrl+F in a PDF reader, except the agent can also search across a folder. DocParser processes the files locally and returns page numbers and optional excerpts. The agent can then read the relevant pages without loading the entire document into the model's context.

## How it works

Suppose you want to compare the automatic renewal clauses in a folder of contracts. The agent can use three tools:

- `document_search` finds mentions of "automatic renewal" and lists the matching files and pages. It can also search scans using OCR.
- `document_parse` extracts the surrounding sections so the agent can compare notice periods and quote the terms.
- `document_screenshot` shows the original page when the layout matters, for example to check which date belongs to which row in a table.

If you already know the page number, the agent can read or view that page directly.

## Why this fork exists

I started this fork because searches in large PDFs were slow and sometimes missed phrases I knew were there.

One example was "Linux Audit Framework" in a 618-page textbook. The phrase was on page 321. The agent got zero matches and no indication that the search had stopped at page 100.

The default is still 100 pages per document. DocParser now reports which pages it searched, flags pages where it couldn't extract text and tells the agent where to continue.

## Installation

DocParser requires Node.js 22.19 or newer and [LibreOffice](https://www.libreoffice.org/) for Office files. Local document processing doesn't require a separate API key.

**Oh My Pi**

```sh
omp plugin install github:inno1314/pi-docparser#main
```

**Pi**

```sh
pi install github:inno1314/pi-docparser
```

[Tool reference](./REFERENCE.md) · [Benchmarks](https://github.com/inno1314/pi-docparser/tree/main/benchmarks) · [Changelog](./CHANGELOG.md) · [MIT license](./LICENSE)

Forked from [Maximilian Schwarzmüller's pi-docparser](https://github.com/maxedapps/pi-docparser). Built on [LiteParse](https://github.com/run-llama/liteparse).
