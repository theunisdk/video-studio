import { test } from "node:test";
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { killGroup, stopOp } from "../src/sandbox.js";

const alive = (pid: number) => {
  try {
    return !/^\S+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

test("a grandchild the op's child leaves behind is gone after the op", async () => {
  const child = fork(join(import.meta.dirname, "fixtures/leaves-grandchild.ts"), [], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    detached: true,
  });
  const [{ grandchild }] = (await once(child, "message")) as [{ grandchild: number }];
  await once(child, "exit");
  assert.ok(alive(grandchild), "the grandchild did not outlive its parent");

  try {
    killGroup(child.pid);
    for (let i = 0; i < 50 && alive(grandchild); i += 1) await sleep(20);
    assert.equal(alive(grandchild), false, "the grandchild survived the group kill");
  } finally {
    if (alive(grandchild)) process.kill(grandchild, "SIGKILL");
  }
});

test("a group that is already gone counts as done", async () => {
  const child = spawn("true", [], { stdio: "ignore", detached: true });
  await once(child, "exit");
  assert.throws(() => process.kill(-child.pid!, 0), { code: "ESRCH" });
  assert.doesNotThrow(() => killGroup(child.pid));
});

const browserOp = async (mode: string) => {
  const child = fork(join(import.meta.dirname, "fixtures/leaves-browser.ts"), [mode], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    detached: true,
  });
  const [{ browser }] = (await once(child, "message")) as [{ browser: number }];
  return { child, browser };
};

test("a browser in a session of its own is gone after the op when the child honours SIGTERM", async () => {
  const { child, browser } = await browserOp("honours-sigterm");
  try {
    assert.ok(alive(browser));
    const exit = once(child, "exit");
    await stopOp(child, 500);
    await exit;
    for (let i = 0; i < 50 && alive(browser); i += 1) await sleep(20);
    assert.equal(alive(browser), false, "the browser survived the op");
  } finally {
    if (alive(browser)) process.kill(browser, "SIGKILL");
  }
});

test("a child that ignores SIGTERM is killed with its group after the grace", async () => {
  const { child, browser } = await browserOp("ignores-sigterm");
  try {
    const exit = once(child, "exit");
    const t0 = Date.now();
    await stopOp(child, 300);
    const [, signal] = await exit;
    assert.equal(signal, "SIGKILL");
    assert.ok(Date.now() - t0 >= 300, "the group was killed before the grace ran out");
  } finally {
    process.kill(browser, "SIGKILL");
  }
});
