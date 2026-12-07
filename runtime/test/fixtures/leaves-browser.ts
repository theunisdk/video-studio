import { spawn } from "node:child_process";

const browser = spawn("sleep", ["600"], { stdio: "ignore", detached: true });
browser.unref();
if (process.argv[2] === "ignores-sigterm") process.on("SIGTERM", () => {});
else process.on("SIGTERM", () => process.kill(-browser.pid!, "SIGKILL"));
process.send!({ browser: browser.pid });
setInterval(() => {}, 1_000);
