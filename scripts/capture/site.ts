// Usage: pnpm capture-site <videoId> <url> [<url> ...]
// Research for a video about a public website: for each page, a viewport screenshot, a full-page screenshot and
// the visible text, written to videos/<videoId>/research/. Read-only: forms cannot submit (see harness.ts).
// The first page captured also gives brand.json: its colours, fonts, logo, favicon and og:image (see brand.ts).
import { join } from "node:path";
import { captureSite } from "./site-lib";

const [videoId, ...args] = process.argv.slice(2);
if (!videoId || !args.length) throw new Error("Usage: pnpm capture-site <videoId> <url> [<url> ...]");
const urls = args.map((a) => new URL(/^https?:\/\//i.test(a) ? a : `https://${a}`));
const { failed } = await captureSite(join("videos", videoId, "research"), urls);
if (failed.length) {
  console.error(`Could not capture:\n${failed.join("\n")}`);
  process.exit(1);
}
