import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capLog } from "../src/log.js";

const tmp = () => join(mkdtempSync(join(tmpdir(), "log-")), "op.log");

test("capLog keeps head and tail of an oversized log", () => {
  const file = tmp();
  const text = Array.from({ length: 300 }, (_, i) => `line ${String(i).padStart(4, "0")}`).join("\n");
  writeFileSync(file, text.padEnd(3000, "x"));
  capLog(file, 1000);
  const out = readFileSync(file, "utf8");
  const original = text.padEnd(3000, "x");
  assert.ok(statSync(file).size <= 1000);
  assert.ok(out.startsWith(original.slice(0, 400)));
  assert.ok(out.endsWith(original.slice(-400)));
  assert.match(out, /\n\[… \d+ bytes cut …\]\n/);
});

test("capLog reports the bytes it cut", () => {
  const file = tmp();
  writeFileSync(file, "a".repeat(3000));
  capLog(file, 1000);
  const size = statSync(file).size;
  const cut = Number(/(\d+) bytes cut/.exec(readFileSync(file, "utf8"))![1]);
  const marker = Buffer.byteLength(`\n[… ${cut} bytes cut …]\n`);
  assert.equal(size - marker + cut, 3000);
});

test("capLog leaves a small log alone", () => {
  const file = tmp();
  writeFileSync(file, "b".repeat(500));
  capLog(file, 1000);
  assert.equal(readFileSync(file, "utf8"), "b".repeat(500));
});
