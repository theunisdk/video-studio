import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PF_KTHREAD = 0x00200000;

type Proc = { ppid: number; state: string; flags: number };

function table(): Map<number, Proc> {
  const procs = new Map<number, Proc>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, "utf8");
    } catch {
      continue;
    }
    // Fields after the parenthesised command: state ppid pgrp session tty tpgid flags ...
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    procs.set(Number(name), { state: f[0], ppid: Number(f[1]), flags: Number(f[6]) });
  }
  return procs;
}

export async function sweepProcesses(): Promise<void> {
  const until = Date.now() + 5_000;
  for (;;) {
    const procs = table();
    const spare = new Set<number>();
    for (let pid = process.pid; pid > 0 && !spare.has(pid); pid = procs.get(pid)?.ppid ?? 0) spare.add(pid);
    const targets = [...procs].filter(
      ([pid, p]) => !spare.has(pid) && p.state !== "Z" && !(p.flags & PF_KTHREAD),
    );
    if (!targets.length) return;
    if (Date.now() > until) throw new Error(`${targets.length} processes survived the sweep`);
    for (const [pid] of targets) {
      try {
        process.kill(pid, "SIGKILL");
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
