import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEvent, resultSlot, type Op } from "../src/event.js";

const slot = (name: string) => ({
  url: `https://b.s3.amazonaws.com/${name}`,
  fields: { key: `k/${name}` },
  max_bytes: 1000,
});
const get = (name: string) => `https://b.s3.amazonaws.com/${name}?sig=1`;

function validEvent(op: Op): any {
  const render = op === "render";
  const limits: Record<string, number> = {
    capture_urls: 5,
    archive_bytes: 26214400,
    archive_unpacked_bytes: 52428800,
    archive_entries: 200,
    stills_frames: 24,
    function_timeout_s: 1800,
    max_duration_s: 180,
    voice_characters: 6000,
    out_bytes: 26214400,
    log_bytes: 1048576,
    status_bytes: 4096,
  };
  if (render) {
    limits.video_bytes = 209715200;
    limits.captions_bytes = 1048576;
  }
  const slots: Record<string, unknown> = {
    status: slot("status"),
    result: slot("result"),
    log: slot("log"),
    out: slot("out"),
  };
  if (render) {
    slots.video = slot("video");
    slots.captions = slot("captions");
  }
  const input: Record<string, string> =
    op === "capture"
      ? {}
      : op === "voice"
        ? { archive: get("a"), voice: get("v") }
        : { archive: get("a"), research: get("r"), voice: get("v") };
  const params =
    op === "capture"
      ? { urls: ["https://example.com/"] }
      : op === "render"
        ? { version: 2 }
        : op === "stills"
          ? { frames: [240, 610] }
          : {};
  return {
    contract: "concierge-video/1",
    op,
    op_id: "op_04",
    project_id: "vp_" + "a".repeat(26),
    voice: "kokoro",
    params,
    input,
    slots,
    limits,
  };
}

function failure(raw: unknown, fn: "studio" | "voice" = "studio") {
  const r = parseEvent(raw, fn);
  assert.ok("failure" in r, "expected a failure");
  return r;
}

for (const op of ["capture", "voice", "stills", "render"] as const) {
  test(`accepts a valid ${op} event`, () => {
    const r = parseEvent(validEvent(op), op === "voice" ? "voice" : "studio");
    assert.ok("event" in r, JSON.stringify("failure" in r ? r.failure.diagnostics : r));
    assert.equal(r.event.op, op);
  });
}

test("accepts stills with params {}", () => {
  const e = validEvent("stills");
  e.params = {};
  assert.ok("event" in parseEvent(e, "studio"));
});

test("wrong contract is invalid_event, naming the field", () => {
  const e = validEvent("stills");
  e.contract = "x";
  const r = failure(e);
  assert.equal(r.failure.kind, "invalid_event");
  assert.match(r.failure.diagnostics[0].message, /contract/);
  assert.deepEqual(r.echo, { op: "stills", op_id: "op_04" });
});

test("missing limits.log_bytes is invalid_event", () => {
  const e = validEvent("capture");
  delete e.limits.log_bytes;
  const r = failure(e);
  assert.equal(r.failure.kind, "invalid_event");
  assert.match(r.failure.diagnostics.map((d) => d.message).join("\n"), /log_bytes/);
});

test("extra limits key is invalid_event", () => {
  const e = validEvent("capture");
  e.limits.extra = 1;
  assert.equal(failure(e).failure.kind, "invalid_event");
});

test("negative or fractional limit is invalid_event", () => {
  const e = validEvent("capture");
  e.limits.log_bytes = -1;
  assert.equal(failure(e).failure.kind, "invalid_event");
  const f = validEvent("capture");
  f.limits.log_bytes = 1.5;
  assert.equal(failure(f).failure.kind, "invalid_event");
});

test("render params must be exactly { version }", () => {
  const a = validEvent("render");
  a.params = {};
  assert.equal(failure(a).failure.kind, "invalid_event");
  const b = validEvent("render");
  b.params = { version: 2, x: 1 };
  assert.equal(failure(b).failure.kind, "invalid_event");
  const c = validEvent("render");
  c.params = { version: 0 };
  assert.equal(failure(c).failure.kind, "invalid_event");
});

test("stills without input.archive is invalid_event", () => {
  const e = validEvent("stills");
  delete e.input.archive;
  assert.equal(failure(e).failure.kind, "invalid_event");
});

test("capture input must be empty; voice input has no research", () => {
  const a = validEvent("capture");
  a.input = { archive: get("a") };
  assert.equal(failure(a).failure.kind, "invalid_event");
  const b = validEvent("voice");
  b.input.research = get("r");
  assert.equal(failure(b, "voice").failure.kind, "invalid_event");
});

test("video_bytes in a stills event is invalid_event", () => {
  const e = validEvent("stills");
  e.limits.video_bytes = 1;
  assert.equal(failure(e).failure.kind, "invalid_event");
});

test("render without video slot is invalid_event; stills with video slot too", () => {
  const a = validEvent("render");
  delete a.slots.video;
  assert.equal(failure(a).failure.kind, "invalid_event");
  const b = validEvent("stills");
  b.slots.video = slot("video");
  assert.equal(failure(b).failure.kind, "invalid_event");
});

test("bad op_id, project_id, voice are invalid_event", () => {
  for (const [k, v] of [
    ["op_id", "op_4"],
    ["project_id", "vp_short"],
    ["voice", "other"],
    ["op", "nope"],
  ] as const) {
    const e = validEvent("capture");
    e[k] = v;
    assert.equal(failure(e).failure.kind, "invalid_event", k);
  }
});

test("capture urls must be https, 1 or more", () => {
  const a = validEvent("capture");
  a.params.urls = [];
  assert.equal(failure(a).failure.kind, "invalid_event");
  const b = validEvent("capture");
  b.params.urls = ["http://example.com"];
  assert.equal(failure(b).failure.kind, "invalid_event");
});

test("capture with more urls than capture_urls is limit_exceeded", () => {
  const e = validEvent("capture");
  e.params.urls = Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`);
  const r = failure(e);
  assert.equal(r.failure.kind, "limit_exceeded");
  const m = r.failure.diagnostics[0].message;
  assert.match(m, /capture_urls/);
  assert.match(m, /6/);
  assert.match(m, /5/);
});

test("stills with more frames than stills_frames is limit_exceeded", () => {
  const e = validEvent("stills");
  e.limits.stills_frames = 5;
  e.params.frames = [1, 2, 3, 4, 5, 6];
  const r = failure(e);
  assert.equal(r.failure.kind, "limit_exceeded");
  assert.match(r.failure.diagnostics[0].message, /stills_frames/);
});

test("a valid voice event on studio, and a capture on voice, are op_not_allowed", () => {
  assert.equal(failure(validEvent("voice"), "studio").failure.kind, "op_not_allowed");
  assert.equal(failure(validEvent("capture"), "voice").failure.kind, "op_not_allowed");
  assert.equal(failure(validEvent("render"), "voice").failure.kind, "op_not_allowed");
});

test("echo is empty strings when op or op_id are not strings; non-object raw", () => {
  const e = validEvent("capture");
  e.op = 5;
  e.op_id = null;
  assert.deepEqual(failure(e).echo, { op: "", op_id: "" });
  const r = failure("nope");
  assert.equal(r.failure.kind, "invalid_event");
  assert.deepEqual(r.echo, { op: "", op_id: "" });
});

test("resultSlot returns the slot of an invalid event", () => {
  const e = validEvent("stills");
  delete e.limits.log_bytes;
  assert.deepEqual(resultSlot(e), slot("result"));
});

test("resultSlot is null when absent or malformed", () => {
  assert.equal(resultSlot(null), null);
  assert.equal(resultSlot({}), null);
  assert.equal(resultSlot({ slots: { result: { url: "x" } } }), null);
  assert.equal(resultSlot({ slots: { result: { ...slot("r"), max_bytes: -1 } } }), null);
});
