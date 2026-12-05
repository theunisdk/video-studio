import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { videoInfo } from "../src/video/registry";
import { defaultStillFrames } from "./render-lib";

const spec = JSON.parse(readFileSync("videos/openclaw/video.json", "utf8"));
const voice = JSON.parse(readFileSync("videos/openclaw/voice.json", "utf8"));

test("defaultStillFrames takes 60% into each scene, plus the last frame", () => {
  const { timeline } = videoInfo({ ...spec, scenes: spec.scenes.slice(0, 3) }, voice);
  assert.equal(timeline.scenes.length, 3);
  const expected = timeline.scenes.map((s) => s.from + Math.floor(0.6 * s.durationInFrames)).concat(timeline.durationInFrames - 1);
  assert.deepEqual(defaultStillFrames(timeline), expected);
  assert.equal(expected.length, 4);
});

test("videoInfo reads a video without its component", () => {
  const design = JSON.parse(readFileSync("series/demo/design.json", "utf8"));
  const info = videoInfo({ ...spec, design }, voice, "demo");
  assert.equal(info.id, "openclaw-demo");
  assert.equal(info.videoId, "openclaw");
  assert.equal(info.timeline.scenes.length, spec.scenes.length);
  assert.equal(info.design?.look, "field-guide");
  assert.equal("Component" in info, false);
});
