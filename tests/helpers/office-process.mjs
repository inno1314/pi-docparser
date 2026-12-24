import { spawn } from "node:child_process";
import { once } from "node:events";
import { createReadStream, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const path = fileURLToPath(import.meta.url);
const [mode, pidPath, behavior] = process.argv.slice(2);
if (mode === "descendant") {
  if (behavior !== "exit-on-term") process.on("SIGTERM", () => {});
  writeFileSync(pidPath, String(process.pid));
  // Prevent a broken teardown from leaving the fixture running indefinitely.
  setTimeout(() => process.exit(0), 15_000);
} else if (mode === "launcher") {
  const child = spawn(process.execPath, [path, "descendant", pidPath, behavior ?? ""], {
    stdio: ["ignore", "ignore", "inherit"],
    windowsHide: true,
  });
  await once(child, "close");
} else {
  const { REQUEST_MAX_BYTES, readSingleFrame } =
    await import("../../extensions/docparser/native-protocol.mjs");
  const { OFFICE_TIMEOUT_FD, OFFICE_TIMEOUT_PIPE_ENV, runOfficeCommand } =
    await import("../../extensions/docparser/office-conversion.mjs");
  const request = await readSingleFrame(
    createReadStream("", { fd: 3, autoClose: false }),
    REQUEST_MAX_BYTES,
    "Request",
  );
  const control = JSON.parse(await readFile(request.inputPath, "utf8"));
  if (control.workerPidPath) writeFileSync(control.workerPidPath, String(process.pid));
  await runOfficeCommand(
    control.command,
    [path, "launcher", control.descendantPidPath, control.exitOnTerm ? "exit-on-term" : ""],
    control.timeoutMs,
    process.env[OFFICE_TIMEOUT_PIPE_ENV] === "1" ? OFFICE_TIMEOUT_FD : undefined,
  );
}
