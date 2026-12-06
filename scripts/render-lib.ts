// The steps of a render, shared by pnpm render and the studio runtime: QA stills and their contact sheet, the
// MP4 with loudness-normalised audio checked by ffprobe, and the captions and narration script.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderMedia, renderStill, type ChromiumOptions } from "@remotion/renderer";
import type { VideoConfig } from "remotion";
import { buildCues, toSrt } from "../src/video/captions";
import type { VideoInfo } from "../src/video/registry";
import type { Timeline } from "../src/video/timeline";

const defaultChromiumOptions: ChromiumOptions = { gl: "swangle" };

/** A frame 60% into each scene, plus the last frame. */
export const defaultStillFrames = (timeline: Timeline): number[] =>
  timeline.scenes.map((s) => s.from + Math.floor(s.durationInFrames * 0.6)).concat(timeline.durationInFrames - 1);

/** Renders each frame to dir/f<frame>.jpg, with every still tiled into dir/contact.jpg; dir is cleared first. */
export const renderStills = async (o: {
  serveUrl: string;
  composition: VideoConfig;
  inputProps: Record<string, unknown>;
  frames: number[];
  dir: string;
  chromiumOptions?: ChromiumOptions;
}): Promise<string[]> => {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const paths: string[] = [];
  for (const frame of o.frames) {
    const output = join(o.dir, `f${String(frame).padStart(5, "0")}.jpg`);
    await renderStill({ serveUrl: o.serveUrl, composition: o.composition, frame, output, imageFormat: "jpeg", jpegQuality: 85, inputProps: o.inputProps, chromiumOptions: o.chromiumOptions ?? defaultChromiumOptions, scale: 0.5 });
    console.log(`still ${output}`);
    paths.push(output);
  }
  const stills = readdirSync(o.dir).filter((f) => f.endsWith(".jpg")).length;
  execFileSync("ffmpeg", [
    "-v", "error", "-y", "-framerate", "1", "-pattern_type", "glob", "-i", join(o.dir, "f*.jpg"),
    "-vf", `tile=3x${Math.ceil(stills / 3)}:padding=6:color=white`, "-frames:v", "1", join(o.dir, "contact.jpg"),
  ]);
  console.log(`contact sheet ${join(o.dir, "contact.jpg")}`);
  return paths;
};

/** A render that failed: in renderMedia or the loudness pass (`render`), or ffprobe's check of the result (`qa`). */
export class RenderStepError extends Error {
  step: "render" | "qa";
  constructor(message: string, step: "render" | "qa") {
    super(message);
    this.step = step;
  }
}

/** Renders the MP4 to temp names in outDir and moves it to `output` only once ffprobe's QA passes. */
export const renderAndCheck = async (o: {
  serveUrl: string;
  composition: VideoConfig;
  inputProps: Record<string, unknown>;
  info: VideoInfo;
  outDir: string;
  output: string;
  concurrency?: number;
  onProgress?: (percent: number) => void;
  chromiumOptions?: ChromiumOptions;
}): Promise<{ seconds: number; video: { codec: string; width: number; height: number }; audio: { codec: string } }> => {
  const { timeline } = o.info;
  const rawVideo = join(o.outDir, "render.raw.mp4");
  const candidate = join(o.outDir, "render.candidate.mp4");
  let reported = -10;
  const progress = (pct: number) => {
    while (reported < pct) o.onProgress?.((reported += 10));
  };
  try {
    try {
      await renderMedia({
        serveUrl: o.serveUrl,
        composition: o.composition,
        codec: "h264",
        audioCodec: "aac",
        outputLocation: rawVideo,
        inputProps: o.inputProps,
        chromiumOptions: o.chromiumOptions ?? defaultChromiumOptions,
        imageFormat: "jpeg",
        jpegQuality: 92,
        concurrency: o.concurrency,
        onProgress: ({ progress: p }) => progress(Math.floor(p * 10) * 10),
      });
    } catch (e) {
      throw new RenderStepError(`render failed: ${(e as Error).message}`, "render");
    }
    progress(100);

    // -16 LUFS is the usual web/mobile delivery target; the video stream is copied untouched.
    try {
      execFileSync("ffmpeg", [
        "-v", "error", "-y", "-i", rawVideo, "-c:v", "copy",
        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-ar", "48000", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", candidate,
      ]);
    } catch (e) {
      throw new RenderStepError(`loudness pass failed: ${(e as Error).message}`, "render");
    }

    const probe = JSON.parse(
      execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate", "-of", "json", candidate]).toString(),
    ) as { format: { duration: string }; streams: { codec_type: string; codec_name: string; width?: number; height?: number; r_frame_rate?: string }[] };
    const v = probe.streams.find((s) => s.codec_type === "video");
    const a = probe.streams.find((s) => s.codec_type === "audio");
    const expected = timeline.durationInFrames / timeline.fps;
    const duration = Number(probe.format.duration);
    const problems = [
      !v && "no video stream",
      !a && "no audio stream",
      v && (v.width !== o.info.width || v.height !== o.info.height) && `size ${v.width}x${v.height}`,
      v && v.r_frame_rate !== `${timeline.fps}/1` && `fps ${v.r_frame_rate}`,
      (!Number.isFinite(duration) || Math.abs(duration - expected) > 0.2) && `duration ${duration.toFixed(2)}s, expected ${expected.toFixed(2)}s`,
    ].filter(Boolean);
    if (problems.length || !v || !a) throw new RenderStepError(problems.join("; "), "qa");

    renameSync(candidate, o.output);
    return { seconds: duration, video: { codec: v.codec_name, width: v.width!, height: v.height! }, audio: { codec: a.codec_name } };
  } finally {
    [rawVideo, candidate].forEach((f) => rmSync(f, { force: true }));
  }
};

/** The narration as captions. */
export const writeCaptions = (info: VideoInfo, path: string) => writeFileSync(path, toSrt(buildCues(info.timeline), info.timeline.fps));

/** The narration script, one section per scene. */
export const writeScript = (info: VideoInfo, path: string) =>
  writeFileSync(path, `# ${info.title}\n\n` + info.timeline.scenes.map((s) => `## ${s.kicker || s.headline || s.id}\n\n${s.narration}\n`).join("\n"));
