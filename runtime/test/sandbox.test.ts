import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepProcesses } from "../src/sandbox.js";

const me = process.getuid!();
const other = me + 1;
const INIT = 1;
const LAMBDA = process.pid + 1;
const LEFTOVER = process.pid + 2;

const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function fakeProc(procs: Record<number, { ppid: number; uid?: number }>): string {
  const root = mkdtempSync(join(tmpdir(), "proc-"));
  roots.push(root);
  for (const [pid, p] of Object.entries(procs)) {
    mkdirSync(join(root, pid));
    writeFileSync(join(root, pid, "stat"), `${pid} (some (odd) name) S ${p.ppid} ${pid} ${pid} 0 -1 4194560 0 0\n`);
    if (p.uid !== undefined) writeFileSync(join(root, pid, "status"), `Name:\tx\nState:\tS\nUid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}\nGid:\t0\t0\t0\t0\n`);
  }
  mkdirSync(join(root, "self"));
  return root;
}

const sandbox = (extra: Record<number, { ppid: number; uid?: number }>) =>
  fakeProc({ [INIT]: { ppid: 0, uid: other }, [process.pid]: { ppid: INIT, uid: me }, [LAMBDA]: { ppid: INIT, uid: other }, ...extra });

test("the sweep leaves other users' processes alone", async () => {
  const proc = sandbox({});
  const killed: number[] = [];
  await sweepProcesses({
    proc,
    kill: (pid) => {
      killed.push(pid);
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    },
  });
  assert.deepEqual(killed, []);
});

test("the sweep kills a leftover process of the handler's own user", async () => {
  const proc = sandbox({ [LEFTOVER]: { ppid: INIT, uid: me } });
  const killed: number[] = [];
  await sweepProcesses({
    proc,
    kill: (pid) => {
      killed.push(pid);
      rmSync(join(proc, String(pid)), { recursive: true });
    },
  });
  assert.deepEqual(killed, [LEFTOVER]);
});

test("the sweep fails closed when it cannot kill a process of its own user", async () => {
  const proc = sandbox({ [LEFTOVER]: { ppid: INIT, uid: me } });
  await assert.rejects(
    sweepProcesses({
      proc,
      kill: () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
    }),
    /cannot kill a process in the sandbox \(EPERM\)/,
  );
});

test("the sweep fails closed on a process whose uid it cannot read", async () => {
  const proc = sandbox({ [LEFTOVER]: { ppid: INIT } });
  const killed: number[] = [];
  await assert.rejects(
    sweepProcesses({
      proc,
      kill: (pid) => {
        killed.push(pid);
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
    }),
    /cannot kill a process in the sandbox \(EPERM\)/,
  );
  assert.deepEqual(killed, [LEFTOVER]);
});
