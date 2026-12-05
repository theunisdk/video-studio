import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { kokoroPrefetch } from "../../scripts/kokoro.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../..");
const voices = Object.keys(JSON.parse(readFileSync(join(REPO, "scripts/kokoro-engine/voices.json"), "utf8")) as Record<string, string>);
await kokoroPrefetch(voices.filter((v) => /^[ab]/.test(v)));
