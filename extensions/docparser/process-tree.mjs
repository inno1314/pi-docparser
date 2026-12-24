// @ts-check

import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const TERMINATION_GRACE_MS = 2_000;
export const TEARDOWN_LIMIT_MS = 5_000;
const POLL_MS = 40;

/** @param {number} pid */
function isProcessGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

/** @param {number} pid @param {NodeJS.Signals} signal */
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    // The following probe determines whether teardown is uncertain.
  }
}

/** @param {() => boolean} predicate @param {number} deadline */
async function waitUntil(predicate, deadline) {
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
  }
  return predicate();
}

/**
 * The root must be a process-group leader on POSIX. On Windows, taskkill
 * follows parent PIDs and needs a live root.
 * @param {import("node:child_process").ChildProcess} child
 * @param {{closed: boolean}} closeState
 * @param {number} [graceMs]
 */
export async function terminateProcessTree(child, closeState, graceMs = TERMINATION_GRACE_MS) {
  const pid = child.pid;
  if (!pid) return closeState.closed;
  const started = Date.now();
  const deadline = started + TEARDOWN_LIMIT_MS;
  if (process.platform !== "win32") {
    if (graceMs > 0) {
      signalGroup(pid, "SIGTERM");
      await waitUntil(() => !isProcessGroupAlive(pid), started + graceMs);
    }
    if (isProcessGroupAlive(pid)) signalGroup(pid, "SIGKILL");
    return waitUntil(() => closeState.closed && !isProcessGroupAlive(pid), deadline);
  }

  if (closeState.closed || child.exitCode !== null || child.signalCode !== null) {
    return waitUntil(() => closeState.closed, deadline);
  }
  let taskkillClosed = false;
  const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
  });
  killer.once("close", () => {
    taskkillClosed = true;
  });
  killer.on("error", () => {
    // A failed launch still emits close. The root must close independently.
  });
  const closed = await waitUntil(() => closeState.closed && taskkillClosed, deadline);
  if (!taskkillClosed) {
    killer.kill();
    killer.unref();
  }
  return closed;
}
