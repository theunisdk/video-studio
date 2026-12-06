import { test } from "node:test";
import assert from "node:assert/strict";
import { OpFailure } from "../src/failure.js";
import { buildResult, cleanEcho, outcomeLine } from "../src/handler.js";

const COMMIT = "a".repeat(40);
const sha = "b".repeat(64);

test("an ok stills result has exactly the contract keys and no failure", () => {
  const doc = buildResult({
    echo: { op: "stills", op_id: "op_04" },
    commit: COMMIT,
    fn: "studio",
    elapsedMs: 41234,
    outputs: { out: { bytes: 10, sha256: sha }, log: { bytes: 5, sha256: sha } },
    facts: { frames: 6 },
    workDir: "/tmp/op-x",
  });
  assert.deepEqual(Object.keys(doc), ["contract", "op", "op_id", "ok", "runtime", "elapsed_ms", "outputs", "facts"]);
  assert.equal(doc.contract, "concierge-video/1");
  assert.equal(doc.ok, true);
  assert.deepEqual(doc.runtime, { commit: COMMIT, function: "studio" });
  assert.equal(doc.elapsed_ms, 41234);
  assert.deepEqual(doc.facts, { frames: 6 });
  assert.equal("failure" in doc, false);
});

test("a failed result has empty facts, the failure kind and scrubbed diagnostics", () => {
  const doc = buildResult({
    echo: { op: "stills", op_id: "op_04" },
    commit: COMMIT,
    fn: "studio",
    elapsedMs: 10,
    outputs: { log: { bytes: 5, sha256: sha } },
    facts: { frames: 6 },
    failure: new OpFailure("compile_error", [
      { file: "/tmp/op-x/videos/demo/Video.tsx", line: 41, col: 7, code: "TS2322", message: "bad at https://x.example/y?sig=1" },
    ]),
    workDir: "/tmp/op-x",
    secrets: [],
  });
  assert.equal(doc.ok, false);
  assert.deepEqual(doc.facts, {});
  assert.equal(doc.failure?.kind, "compile_error");
  assert.deepEqual(doc.failure?.diagnostics, [{ file: "Video.tsx", line: 41, col: 7, code: "TS2322", message: "bad at <url>" }]);
});

test("35 diagnostics become 30 and the document stays under 256 KiB", () => {
  const doc = buildResult({
    echo: { op: "render", op_id: "op_09" },
    commit: COMMIT,
    fn: "studio",
    elapsedMs: 1,
    outputs: { log: { bytes: 5, sha256: sha } },
    failure: new OpFailure(
      "invalid_project",
      Array.from({ length: 35 }, () => ({ file: "x".repeat(300), message: "m".repeat(2000) })),
    ),
    workDir: "/tmp/op-x",
  });
  assert.equal(doc.failure?.diagnostics.length, 30);
  assert.ok(Buffer.byteLength(JSON.stringify(doc)) < 256 * 1024);
});

test("an echo that is not a known op or op id becomes empty", () => {
  const doc = buildResult({
    echo: { op: "x".repeat(100_000), op_id: "op_04; rm -rf" },
    commit: COMMIT,
    fn: "studio",
    elapsedMs: 1,
    outputs: {},
    failure: new OpFailure("invalid_event", [{ message: "op: invalid" }]),
    workDir: "/tmp/op-x",
  });
  assert.equal(doc.op, "");
  assert.equal(doc.op_id, "");
  assert.deepEqual(cleanEcho({ op: "render", op_id: "op_09" }), { op: "render", op_id: "op_09" });
});

test("the log's outcome line is never empty and names a failure's first scrubbed diagnostic", () => {
  assert.equal(outcomeLine(undefined, "/tmp/op-x"), "ok\n");
  assert.equal(outcomeLine(new OpFailure("internal"), "/tmp/op-x"), "internal\n");
  const failure = new OpFailure("invalid_project", [
    { file: "video.json", message: "scenes[0].narration: key sk-1 at /tmp/op-x/videos/demo/video.json" },
    { message: "second" },
  ]);
  assert.equal(outcomeLine(failure, "/tmp/op-x", ["sk-1"]), "invalid_project: scenes[0].narration: key <secret> at video.json\n");
});
