import { test } from "node:test";
import assert from "node:assert/strict";
import { OpFailure, scrubDiagnostics } from "../src/failure.js";

test("OpFailure carries kind and diagnostics", () => {
  const f = new OpFailure("compile_error", [{ message: "x" }]);
  assert.ok(f instanceof Error);
  assert.equal(f.kind, "compile_error");
  assert.deepEqual(f.diagnostics, [{ message: "x" }]);
  assert.deepEqual(new OpFailure("internal").diagnostics, []);
});

test("scrub removes urls and workdir prefixes", () => {
  const [d] = scrubDiagnostics(
    [
      {
        file: "/tmp/op-ab12/videos/demo/Video.tsx",
        line: 3,
        message:
          "fetch https://bucket.s3.amazonaws.com/x?X-Amz-Signature=abc failed in /tmp/op-ab12/videos/demo/Video.tsx:3",
      },
    ],
    "/tmp/op-ab12",
  );
  assert.equal(d.message, "fetch <url> failed in Video.tsx:3");
  assert.equal(d.file, "Video.tsx");
  assert.equal(d.line, 3);
});

test("scrub replaces other absolute paths", () => {
  const [d] = scrubDiagnostics([{ message: "cannot read /etc/passwd now" }], "/tmp/op-ab12");
  assert.equal(d.message, "cannot read <path> now");
});

test("scrub cuts message to 500 chars and drops control chars", () => {
  const [a] = scrubDiagnostics([{ message: "a".repeat(600) }], "/w");
  assert.equal(a.message.length, 500);
  const [b] = scrubDiagnostics([{ message: "x\u0007y" }], "/w");
  assert.equal(b.message, "xy");
});

test("scrub caps at 30 items", () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ message: `m${i}` }));
  assert.equal(scrubDiagnostics(items, "/w").length, 30);
});

test("scrub keeps file, code, line and col only when well-formed", () => {
  const [a] = scrubDiagnostics([{ file: "../x", message: "m" }], "/w");
  assert.equal(a.file, "../x");
  const [b] = scrubDiagnostics([{ file: "a b$.ts", code: "TS 23$", line: 0, col: 1.5, message: "m" }], "/w");
  assert.equal(b.file, undefined);
  assert.equal(b.code, undefined);
  assert.equal(b.line, undefined);
  assert.equal(b.col, undefined);
  const [c] = scrubDiagnostics([{ file: "f".repeat(300), code: "C".repeat(40), line: 4, col: 2, message: "m" }], "/w");
  assert.equal(c.file?.length, 200);
  assert.equal(c.code?.length, 32);
  assert.equal(c.line, 4);
  assert.equal(c.col, 2);
});
