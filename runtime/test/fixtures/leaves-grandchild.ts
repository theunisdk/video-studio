import { spawn } from "node:child_process";

const grandchild = spawn("sleep", ["600"], { stdio: "ignore" });
grandchild.unref();
process.send!({ grandchild: grandchild.pid }, undefined, {}, () => process.exit(0));
