import type { ChildProcess } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}

// Remotion and Playwright start their browsers in a session of their own, out of the group's reach; on SIGTERM
// they kill them. A child that ignores SIGTERM, or is already dead, can leave its browser behind.
export async function stopOp(child: ChildProcess | undefined, graceMs = 2_000): Promise<void> {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    let timer: NodeJS.Timeout | undefined;
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      timer = setTimeout(resolve, graceMs);
    });
    child.kill("SIGTERM");
    await exited;
    clearTimeout(timer);
  }
  killGroup(child.pid);
}

export function wipeTmp(): void {
  for (const name of readdirSync("/tmp")) rmSync(join("/tmp", name), { recursive: true, force: true });
}
