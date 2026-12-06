import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capLog, redactRuntimeHeaders } from "../src/log.js";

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

test("redactRuntimeHeaders hides the Runtime API's header values and keeps everything else", () => {
  const file = tmp();
  const block = [
    "Browser failed to load http://127.0.0.1:9001/2018-06-01/runtime/invocation/next (Fetch): net::ERR_FAILED",
    "HTTP status code: 200, headers:",
    "{",
    '  "Content-Type": "application/json",',
    '  "Lambda-Runtime-Aws-Request-Id": "a9796772-46c5-4e4d-856f-727aa9d76f9e",',
    '  "Lambda-Runtime-Invoked-Function-Arn": "arn:aws:lambda:af-south-1:123456789012:function:x",',
    '  "lambda-runtime-trace-id": "Root=1-6b158bdf;Sampled=0",',
    '  "Lambda-Runtime-Client-Context": "{\\"custom\\":{\\"leak\\":\\"cc-secret\\"}}",',
    '{"Lambda-Runtime-Deadline-Ms":"1796575078255","Date":"Sun"}',
    "}",
    "still outputs/stills/f00054.jpg — ✓",
  ].join("\n");
  writeFileSync(file, block);
  redactRuntimeHeaders(file);
  const out = readFileSync(file, "utf8");
  assert.ok(!/a9796772|123456789012|Root=1|cc-secret|1796575078255/.test(out), out);
  assert.match(out, /"Date":"Sun"/);
  assert.match(out, /"Lambda-Runtime-Aws-Request-Id": "<redacted>"/);
  assert.match(out, /"Content-Type": "application\/json"/);
  assert.ok(out.endsWith("still outputs/stills/f00054.jpg — ✓"));
});
