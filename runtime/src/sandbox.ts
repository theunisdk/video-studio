import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PF_KTHREAD = 0x00200000;

type Proc = { ppid: number; state: string; flags: number; uid?: number };

function table(proc: string): Map<number, Proc> {
  const procs = new Map<number, Proc>();
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    let status = "";
    try {
      stat = readFileSync(`${proc}/${name}/stat`, "utf8");
    } catch {
      continue;
    }
    try {
      status = readFileSync(`${proc}/${name}/status`, "utf8");
    } catch {}
    // Fields after the parenthesised command: state ppid pgrp session tty tpgid flags ...
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
    procs.set(Number(name), { state: f[0], ppid: Number(f[1]), flags: Number(f[6]), uid: uid === undefined ? undefined : Number(uid) });
  }
  return procs;
}

// Only the handler's own user: Lambda's sandbox also runs its own processes, which that user may not kill.
// A process whose uid cannot be read counts as the handler's, so the sweep still fails closed on it.
export async function sweepProcesses({
  proc = "/proc",
  kill = (pid: number) => process.kill(pid, "SIGKILL"),
}: { proc?: string; kill?: (pid: number) => void } = {}): Promise<void> {
  const uid = process.getuid!();
  const until = Date.now() + 5_000;
  for (;;) {
    const procs = table(proc);
    const spare = new Set<number>();
    for (let pid = process.pid; pid > 0 && !spare.has(pid); pid = procs.get(pid)?.ppid ?? 0) spare.add(pid);
    const targets = [...procs].filter(
      ([pid, p]) => !spare.has(pid) && (p.uid ?? uid) === uid && p.state !== "Z" && !(p.flags & PF_KTHREAD),
    );
    if (!targets.length) return;
    if (Date.now() > until) throw new Error(`${targets.length} processes survived the sweep`);
    for (const [pid] of targets) {
      try {
        kill(pid);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw new Error(`cannot kill a process in the sandbox (${(e as NodeJS.ErrnoException).code})`);
      }
    }
    await sleep(50);
  }
}

export function wipeTmp(): void {
  for (const name of readdirSync("/tmp")) rmSync(join("/tmp", name), { recursive: true, force: true });
}
