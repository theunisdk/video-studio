import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { killGroup } from "../src/sandbox.js";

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
    assert.doesNotThrow(() => killGroup(child.pid), "a group already gone must count as done");
  } finally {
    if (alive(grandchild)) process.kill(grandchild, "SIGKILL");
  }
});
