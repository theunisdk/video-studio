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

export function wipeTmp(): void {
  for (const name of readdirSync("/tmp")) rmSync(join("/tmp", name), { recursive: true, force: true });
}
