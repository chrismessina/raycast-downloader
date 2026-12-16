/**
 * Windows cancel. `taskkill` without `/F` asks a process to close its window;
 * the runner and yt-dlp have none, so Windows answers "can only be terminated
 * forcefully" and the polite attempt fails. Cancel must then force the stop
 * instead of giving up. The argv is checked here because the real call needs
 * Windows.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { taskkillTree } from "../dist/detach.js";

function recorder(failWhen) {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    if (failWhen(args)) throw new Error("taskkill failed");
  };
  return { calls, run };
}

test("a polite stop that succeeds is not forced", () => {
  const { calls, run } = recorder(() => false);
  assert.equal(taskkillTree(1234, "SIGTERM", run), true);
  assert.deepEqual(calls, [["/PID", "1234", "/T"]]);
});

test("a polite stop that Windows refuses is forced", () => {
  const { calls, run } = recorder((args) => !args.includes("/F"));
  assert.equal(taskkillTree(1234, "SIGTERM", run), true);
  assert.deepEqual(calls, [
    ["/PID", "1234", "/T"],
    ["/PID", "1234", "/T", "/F"],
  ]);
});

test("SIGKILL forces at once", () => {
  const { calls, run } = recorder(() => false);
  assert.equal(taskkillTree(1234, "SIGKILL", run), true);
  assert.deepEqual(calls, [["/PID", "1234", "/T", "/F"]]);
});

test("a forced stop that fails reports failure", () => {
  const { calls, run } = recorder(() => true);
  assert.equal(taskkillTree(1234, "SIGTERM", run), false);
  assert.equal(calls.length, 2);
});
