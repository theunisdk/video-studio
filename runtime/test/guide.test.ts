import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGuide } from "../src/guide.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");
const firstLine = (text: string, re: RegExp) => text.split("\n").find((l) => re.test(l))!;

const commit = "a".repeat(40);
const guide = buildGuide(commit);

test("the header names the commit and the contract", () => {
  const head = guide.split("\n").slice(0, 6).join("\n");
  assert.ok(guide.startsWith("# Video Studio content guide\n"));
  assert.match(head, new RegExp(`^Commit: ${commit}$`, "m"));
  assert.match(head, /^Contract: concierge-video\/1$/m);
});

test("the guide holds the skill, the kit API, the example and the looks", () => {
  assert.ok(guide.includes(firstLine(read(".claude/skills/make-video/SKILL.md"), /^# /)));
  assert.match(guide, /^### src\/kit\/\S+\n+```ts\n[\s\S]*?export declare/m);
  assert.ok(guide.includes(read("videos/openclaw/Video.tsx").split("\n")[0]));
  assert.ok(guide.includes(firstLine(read(".claude/skills/make-video/looks/README.md"), /^# /)));
});

test("the guide fits its limit", () => {
  assert.ok(Buffer.byteLength(guide) < 163_840);
});

test("the guide names no research host and no private series", () => {
  const sources = JSON.parse(read("videos/getting-started/research/sources.json")) as { pages: { url: string; finalUrl?: string }[] };
  for (const page of sources.pages) {
    for (const url of [page.url, page.finalUrl]) if (url) assert.ok(!guide.includes(new URL(url).host), url);
  }
  const series = existsSync(join(REPO, "series")) ? readdirSync(join(REPO, "series")) : [];
  for (const name of series.filter((n) => n !== "demo")) assert.doesNotMatch(guide, new RegExp(`\\b${name.replace(/[.]/g, "\\.")}\\b`), name);
});
