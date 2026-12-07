import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  needsOfficeConversion,
  resolveLibreOfficeCommand,
} from "../extensions/docparser/office-conversion.mjs";

test("Office conversion recognizes supported presentation and document formats", () => {
  for (const path of ["deck.pptx", "deck.PPTM", "template.dotx", "report.docx", "sheet.csv"]) {
    assert.equal(needsOfficeConversion(path), true, path);
  }
  for (const path of ["report.pdf", "scan.png", "report.txt", "archive.zip"]) {
    assert.equal(needsOfficeConversion(path), false, path);
  }
});

test(
  "Windows locates the console executable in a Program Files installation without PATH",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "custom program files "));
    t.after(() => rm(root, { recursive: true, force: true }));
    const program = join(root, "LibreOffice", "program");
    await mkdir(program, { recursive: true });
    const executable = join(program, "soffice.com");
    await writeFile(executable, "");
    await writeFile(join(program, "soffice.exe"), "");
    const previous = { ...process.env };
    t.after(() => {
      for (const key of ["PATH", "ProgramW6432", "PI_DOCPARSER_LIBREOFFICE_PATH"]) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    process.env.PATH = root;
    process.env.ProgramW6432 = root;
    delete process.env.PI_DOCPARSER_LIBREOFFICE_PATH;
    assert.equal(await resolveLibreOfficeCommand(), executable);
  },
);
