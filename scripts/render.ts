// Usage: pnpm render <videoId> [--stills-only] [--frames 120,480] [--preview]
// Every render is kept: outputs go to out/<id>/<id>-v<N>.{mp4,srt,md} (or <id>-preview-v<N>.mp4)
// with N one past the highest existing version. --preview allows placeholder narration.
// Bundles once, grabs a QA still from every scene (plus stills/contact.jpg), renders the MP4
// with loudness-normalised audio, writes captions (.srt) and the narration script (.md),
// then checks the MP4 with ffprobe. A passed render also keeps the sources that made it
// (videos/<id>/versions/<name>/) and its contact sheet (out/<id>/contacts/<name>.jpg).
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { selectComposition } from "@remotion/renderer";
import { bundleForRender } from "./bundle";
import { checkDesign } from "./design-check";
import { defaultStillFrames, renderAndCheck, renderStills, RenderStepError, writeCaptions, writeScript } from "./render-lib";
import { loadVideos } from "./videos";
import { copySources } from "./versions";

const args = process.argv.slice(2);
const videoId = args[0];
if (!videoId || videoId.startsWith("--")) throw new Error("Usage: pnpm render <videoId> [--stills-only] [--frames 120,480] [--preview]");
const stillsOnly = args.includes("--stills-only");
const preview = args.includes("--preview");
const framesArg = args.indexOf("--frames");
const unknownArgs = args.slice(1).filter((a, i) => !["--stills-only", "--preview", "--frames"].includes(a) && args[i] !== "--frames");
if (unknownArgs.length) throw new Error(`Unknown argument ${unknownArgs.join(" ")}`);
const { videos, broken } = await loadVideos();
const video = videos.find((v) => v.id === videoId);
if (!video) {
  const why = broken.find((b) => videoId === b.dir || videoId.startsWith(`${b.dir}-`));
  if (why) throw new Error(`videos/${why.dir} could not be loaded: ${why.reason}`);
  throw new Error(`Unknown video "${videoId}". Known: ${videos.map((v) => v.id).join(", ")}`);
}

const designCheck = await checkDesign(video);
designCheck.warnings.forEach((w) => console.warn(`WARNING: ${w}`));
designCheck.notes.forEach((n) => console.log(`note: ${n}`));
if (designCheck.errors.length) throw new Error(`design in videos/${video.videoId}/video.json:\n  ${designCheck.errors.join("\n  ")}`);

const outDir = resolve("out", video.id);
const stillDir = join(outDir, "stills");

const chromiumOptions = { gl: "swangle" as const };
const serveUrl = await bundleForRender();
const inputProps = { videoId: video.videoId, timeline: video.timeline, ...(video.design ? { design: video.design } : {}) };
const composition = await selectComposition({ serveUrl, id: video.id, inputProps, chromiumOptions });

const { timeline } = video;
const stillFrames =
  framesArg >= 0
    ? (args[framesArg + 1] ?? "").split(",").map((f) => {
        const n = f.trim() === "" ? NaN : Number(f);
        if (!Number.isInteger(n) || n < 0 || n >= timeline.durationInFrames) throw new Error(`--frames: "${f}" is not a frame between 0 and ${timeline.durationInFrames - 1}`);
        return n;
      })
    : defaultStillFrames(timeline);
await renderStills({ serveUrl, composition, inputProps, frames: stillFrames, dir: stillDir });
if (stillsOnly) process.exit(0);

const placeholders = timeline.scenes.filter((s) => s.placeholder).map((s) => s.id);
if (placeholders.length && !preview) {
  console.error(`Narration is still placeholder silence for: ${placeholders.join(", ")}. Run: pnpm voice ${video.id}`);
  process.exit(1);
}
console.log(`voice: ${timeline.voice.label}`);
timeline.pauseNotes.forEach(({ sceneId, after, note }) => console.warn(`WARNING: pause after "${after}" in ${sceneId}: ${note}`));
if (timeline.voice.override) {
  console.warn(`WARNING: narrated by the one-off ${timeline.voice.provider} voice, not video.json's. To use video.json's voice: pnpm voice ${video.videoId}`);
}

// Everything renders to temp names and is only moved into place after QA passes,
// so out/<id>/ never mixes a new transcript with an old or failed video.
const stem = preview ? `${video.id}-preview` : video.id;
// Saved sources count too, so a video folder copied without its out/ never reuses a version number.
const savedDir = resolve("videos", video.videoId, "versions");
const taken = [...readdirSync(outDir), ...(existsSync(savedDir) ? readdirSync(savedDir) : [])];
const version = Math.max(0, ...taken.map((f) => Number(new RegExp(`^${stem}-v(\\d+)(?:\\.mp4)?$`).exec(f)?.[1] ?? 0))) + 1;
const name = `${stem}-v${version}`;
const output = join(outDir, `${name}.mp4`);
if (existsSync(output)) throw new Error(`${output} already exists`);
const started = Date.now();
let result: Awaited<ReturnType<typeof renderAndCheck>>;
try {
  result = await renderAndCheck({ serveUrl, composition, inputProps, info: video, outDir, output, onProgress: (pct) => console.log(`render ${pct}%`) });
} catch (e) {
  if (!(e instanceof RenderStepError)) throw e;
  console.error(`QA FAILED: ${e.message}`);
  process.exit(1);
}
if (!preview) writeCaptions(video, join(outDir, `${name}.srt`));
if (!preview) writeScript(video, join(outDir, `${name}.md`));

const { seconds, video: v, audio: a } = result;
console.log(`rendered ${output} in ${((Date.now() - started) / 1000).toFixed(0)}s: ${seconds.toFixed(2)}s ${v.codec} ${v.width}x${v.height} ${a.codec}`);
console.log(`QA passed: streams, size, fps and duration match the timeline; voiced by ${timeline.voice.label}${timeline.voice.override ? " (one-off)" : ""}`);

// Keep what made this version, so any earlier look can be restored (pnpm restore) and rendered again.
// The video is already in place, so a failure here is reported but does not fail the render.
const snapshot = join(savedDir, name);
try {
  copySources(resolve("videos", video.videoId), snapshot);
  console.log(`sources saved in ${snapshot}`);
} catch (e) {
  console.error(`WARNING: ${name} rendered and passed QA, but its sources were not saved: ${(e as Error).message}`);
}
try {
  mkdirSync(join(outDir, "contacts"), { recursive: true });
  copyFileSync(join(stillDir, "contact.jpg"), join(outDir, "contacts", `${name}.jpg`));
} catch (e) {
  console.error(`WARNING: ${name} rendered and passed QA, but its contact sheet was not kept: ${(e as Error).message}`);
}
