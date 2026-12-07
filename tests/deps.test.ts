import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { DOCTOR_COMMAND } from "../extensions/docparser/constants.ts";
import {
  appendDoctorHint,
  buildInstallStrategies,
  getPreferredStrategies,
  getRelevantDependencyNames,
  isDependencySetupMessage,
} from "../extensions/docparser/deps.ts";
import { registerDoctorCommand } from "../extensions/docparser/doctor.ts";
import { probeNativeWorker } from "../extensions/docparser/native-executor.ts";
import type {
  DependencyDiagnosis,
  InputCategory,
  InputInspection,
  InstallStrategy,
  PackageManagerId,
} from "../extensions/docparser/types.ts";

function inspection(category: InputCategory): InputInspection {
  const extensions: Record<InputCategory, string> = {
    pdf: ".pdf",
    office: ".docx",
    spreadsheet: ".xlsx",
    image: ".png",
    other: ".bin",
  };

  return { category, extension: extensions[category] };
}

const missingLibreOffice: DependencyDiagnosis = {
  name: "libreoffice",
  label: "LibreOffice",
  installed: false,
  relevant: true,
  summary: "Office conversion",
  missingMessage: "LibreOffice is not installed",
};

function strategy(id: PackageManagerId): InstallStrategy {
  return {
    id,
    label: id,
    autoRunnable: true,
    commands: [],
  };
}

test("only Office and spreadsheet inputs require a host dependency", () => {
  assert.deepEqual([...getRelevantDependencyNames()], ["libreoffice"]);
  assert.deepEqual([...getRelevantDependencyNames(inspection("office"))], ["libreoffice"]);
  assert.deepEqual([...getRelevantDependencyNames(inspection("spreadsheet"))], ["libreoffice"]);

  for (const category of ["image", "pdf", "other"] as const) {
    assert.deepEqual([...getRelevantDependencyNames(inspection(category))], [], category);
  }
});

function setEnv(t: TestContext, key: string, value: string) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

async function doctorReport() {
  let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  const pi = {
    registerCommand: (_name: string, command: { handler: typeof handler }) => {
      handler = command.handler;
    },
  } as unknown as ExtensionAPI;
  registerDoctorCommand(pi);
  const notifications: string[] = [];
  const ctx = {
    hasUI: true,
    cwd: process.cwd(),
    waitForIdle: async () => {},
    ui: { notify: (message: string) => notifications.push(message) },
  } as unknown as ExtensionCommandContext;
  const pdf = fileURLToPath(new URL("../assets/diagnostic.pdf", import.meta.url));
  await handler!(`"${pdf}"`, ctx);
  return notifications.join("\n");
}

test("doctor verifies a working worker without requiring LibreOffice for a PDF", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-doctor-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  setEnv(t, "PI_DOCPARSER_LIBREOFFICE_PATH", join(directory, "not-installed"));
  const report = await doctorReport();
  assert.match(report, /All required checks passed/);
  assert.match(report, /Node\.js \/ LiteParse worker: OK/);
  assert.match(report, /LibreOffice: unavailable — optional for this input/);
  assert.match(report, /PI_DOCPARSER_LIBREOFFICE_PATH points to/);
});

test("doctor reports a missing Node executable instead of reporting a healthy PDF setup", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-missing-node-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  setEnv(t, "PI_DOCPARSER_NODE_PATH", join(directory, "not-installed"));
  const report = await doctorReport();
  assert.match(report, /Action needed/);
  assert.match(report, /Node\.js \/ LiteParse worker: failed/);
  assert.match(report, /Unable to launch DocParser's Node\.js worker.*not-installed/);
  assert.doesNotMatch(report, /All required checks passed/);
  if (process.platform === "win32") {
    assert.match(report, /winget install -e --id OpenJS\.NodeJS\.LTS/);
  }
});

test("doctor exposes an unusable LiteParse installation even when Node runs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-missing-native-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const preload = join(directory, "preload.mjs");
  await writeFile(
    preload,
    `import { register } from "node:module";
const hook = 'export function resolve(id, context, next) { if (id === "@llamaindex/liteparse") throw new Error("Missing native dependency"); return next(id, context); }';
register('data:text/javascript,' + encodeURIComponent(hook), import.meta.url);
`,
  );
  const args = [process.env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`];
  setEnv(t, "NODE_OPTIONS", args.filter(Boolean).join(" "));
  await assert.rejects(probeNativeWorker(), /Unable to load LiteParse.*Missing native dependency/);
});

test("document operations suggest doctor for runtime dependency failures", () => {
  assert.equal(
    isDependencySetupMessage("LibreOffice is not installed or its executable was not found"),
    true,
  );
  assert.equal(isDependencySetupMessage("Unable to load LiteParse for win32/x64"), true);
  assert.equal(isDependencySetupMessage("ImageMagick is not installed"), false);
  assert.match(appendDoctorHint("LibreOffice is not installed"), new RegExp(DOCTOR_COMMAND));
});

test("install strategies contain only the platform LibreOffice package", async () => {
  assert.deepEqual(await buildInstallStrategies([{ ...missingLibreOffice, installed: true }]), []);

  const strategies = await buildInstallStrategies([missingLibreOffice]);
  if (strategies.length === 0) {
    assert.equal(process.platform, "linux");
    return;
  }

  const expectedPackages: Record<PackageManagerId, string> = {
    brew: "libreoffice",
    "apt-get": "libreoffice",
    dnf: "libreoffice",
    yum: "libreoffice",
    pacman: "libreoffice-fresh",
    zypper: "libreoffice",
    apk: "libreoffice",
    winget: "TheDocumentFoundation.LibreOffice",
    choco: "libreoffice-fresh",
  };

  for (const installStrategy of strategies) {
    const commandLines = installStrategy.commands.map((command) => command.display);
    assert.ok(
      commandLines.some((command) => command.includes(expectedPackages[installStrategy.id])),
      `${installStrategy.id} should install ${expectedPackages[installStrategy.id]}`,
    );
  }
});

test("preferred install strategies retain platform-specific ordering", () => {
  const ids: PackageManagerId[] = [
    "choco",
    "apk",
    "winget",
    "zypper",
    "pacman",
    "yum",
    "dnf",
    "apt-get",
    "brew",
  ];
  const preferredIds = getPreferredStrategies(ids.map(strategy)).map(({ id }) => id);

  if (process.platform === "darwin") {
    assert.equal(preferredIds[0], "brew");
  } else if (process.platform === "linux") {
    assert.deepEqual(preferredIds.slice(0, 6), [
      "apt-get",
      "dnf",
      "yum",
      "pacman",
      "zypper",
      "apk",
    ]);
  } else if (process.platform === "win32") {
    assert.deepEqual(preferredIds.slice(0, 2), ["winget", "choco"]);
  }
});
