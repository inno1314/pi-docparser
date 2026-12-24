import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  needsOfficeConversion,
  resolveLibreOfficeCommand,
  runOfficeCommand,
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
  "standalone Office timeout waits for a stubborn descendant to exit",
  { timeout: 8_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "docparser-office-timeout-"));
    const pidPath = join(directory, "descendant.pid");
    const fixture = fileURLToPath(new URL("./helpers/office-process.mjs", import.meta.url));
    let descendantStopped = false;
    t.after(async () => {
      if (!descendantStopped) {
        const pid = Number(await readFile(pidPath, "utf8").catch(() => ""));
        if (Number.isSafeInteger(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // The descendant already exited.
          }
        }
      }
      await rm(directory, { recursive: true, force: true });
    });

    await assert.rejects(
      runOfficeCommand(process.execPath, [fixture, "launcher", pidPath], 1_500),
      {
        name: "OfficeConversionError",
        message: /^LibreOffice timed out after 1\.5 seconds: "[^"]+"\.$/,
      },
    );
    const pid = Number(await readFile(pidPath, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    descendantStopped = true;
  },
);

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
