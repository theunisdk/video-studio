import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectComposition, type ChromiumOptions } from "@remotion/renderer";
import type { VideoConfig } from "remotion";
import { bundleForRender } from "../../../scripts/bundle.js";
import { checkDesign } from "../../../scripts/design-check.js";
import { defaultStillFrames, renderStills } from "../../../scripts/render-lib.js";
import { videoInfo, type VideoInfo } from "../../../src/video/registry.js";
import { videoSchema, type VideoSpec } from "../../../src/video/schema.js";
import { bangGuard } from "../bang-guard.js";
import type { Limits } from "../event.js";
import { OpFailure, type Diagnostic } from "../failure.js";

export const REPO = fileURLToPath(new URL("../../..", import.meta.url));

export type OpContext<P> = {
  params: P;
  limits: Limits;
  voice: "kokoro" | "elevenlabs";
  commit: string;
  elevenLabsKey?: string;
  status: (phase: string, percent?: number) => void;
};
export type OpResult = { facts: Record<string, number>; outputs: { out: string; video?: string; captions?: string } };

const EXAMPLES = ["getting-started", "openclaw"];
const invalid = (message: string, file?: string) => new OpFailure("invalid_project", [{ ...(file ? { file } : {}), message }]);
const firstLine = (s: string) => s.split("\n").find((l) => l.trim()) ?? s;

const zodPath = (path: PropertyKey[]) =>
  path.map((p, i) => (typeof p === "number" ? `[${p}]` : `${i ? "." : ""}${String(p)}`)).join("");

export function loadProject(o: { voice: "kokoro" | "elevenlabs"; commit: string; needs: ("index.ts" | "Video.tsx")[] }): {
  spec: VideoSpec;
  dir: string;
} {
  for (const file of ["video.json", ".studio-commit", ...o.needs]) {
    if (!existsSync(join("project", file))) throw invalid(`${file} is missing from the project`, file);
  }
  const studioCommit = readFileSync(join("project", ".studio-commit"), "utf8").trim();
  if (studioCommit !== o.commit) {
    throw new OpFailure("guide_mismatch", [
      { file: ".studio-commit", message: `.studio-commit is ${studioCommit}, the runtime's commit is ${o.commit}` },
    ]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join("project", "video.json"), "utf8"));
  } catch (e) {
    throw invalid(`video.json is not valid JSON: ${(e as Error).message}`, "video.json");
  }
  const parsed = videoSchema.safeParse(raw);
  if (!parsed.success) {
    throw new OpFailure(
      "invalid_project",
      parsed.error.issues.map((i) => ({ file: "video.json", message: `${zodPath(i.path)}: ${i.message}` })),
    );
  }
  const spec = parsed.data;
  const v = spec.voice;
  if (v.provider !== o.voice) throw invalid(`voice.provider is "${v.provider}", but the project's voice is "${o.voice}"`, "video.json");
  if (v.provider === "kokoro") {
    const baked = JSON.parse(readFileSync(join(REPO, "scripts/kokoro-engine/voices.json"), "utf8")) as Record<string, string>;
    if (!/^[ab]/.test(v.voice) || !(v.voice in baked) || ![undefined, "en-us", "en-gb"].includes(v.lang)) {
      throw invalid(`voice: kokoro "${v.voice}"${v.lang ? ` (${v.lang})` : ""} is not one of the English voices in this runtime (a* or b*, lang en-us or en-gb)`, "video.json");
    }
  }
  if (spec.width !== 1920 || spec.height !== 1080 || spec.fps !== 30) {
    throw invalid(`video.json is ${spec.width}x${spec.height} at ${spec.fps} fps; the runtime renders 1920x1080 at 30 fps only`, "video.json");
  }
  const dir = join("videos", spec.id);
  mkdirSync("videos", { recursive: true });
  renameSync("project", dir);
  for (const ex of EXAMPLES.filter((e) => e !== spec.id)) {
    for (const file of ["video.json", "voice.json"]) cpSync(join(REPO, "videos", ex, file), join("videos", ex, file));
  }
  return { spec, dir };
}

export function loadTimeline(spec: VideoSpec, dir: string, limits: Limits): VideoInfo {
  if (!existsSync(join(dir, "voice.json"))) throw invalid("no voice state: call voice first", "voice.json");
  let info: VideoInfo;
  try {
    info = videoInfo(spec, JSON.parse(readFileSync(join(dir, "voice.json"), "utf8")));
  } catch (e) {
    const issues = (e as { issues?: { path: PropertyKey[]; message: string }[] }).issues;
    if (issues) {
      throw new OpFailure("invalid_project", issues.map((i) => ({ file: "voice.json", message: `${zodPath(i.path)}: ${i.message}: call voice again` })));
    }
    throw invalid(`${firstLine((e as Error).message)}: call voice again`, "voice.json");
  }
  const placeholders = info.timeline.scenes.filter((s) => s.placeholder).map((s) => s.id);
  if (placeholders.length) throw invalid(`placeholder narration for ${placeholders.join(", ")}: call voice again`, "voice.json");
  const seconds = info.timeline.durationInFrames / info.timeline.fps;
  if (seconds > limits.max_duration_s) {
    throw new OpFailure("too_long", [{ message: `${Math.round(seconds * 100) / 100}s, limit ${limits.max_duration_s}s` }]);
  }
  return info;
}

export function thinFrames(frames: number[], n: number): number[] {
  if (frames.length <= n) return frames;
  if (n === 1) return [frames[frames.length - 1]];
  return Array.from({ length: n }, (_, i) => frames[Math.round((i * (frames.length - 1)) / (n - 1))]);
}

export function checkFrames(frames: number[] | undefined, info: VideoInfo, limit: number): number[] {
  if (!frames) return thinFrames(defaultStillFrames(info.timeline), limit);
  const last = info.timeline.durationInFrames - 1;
  const bad = frames.find((f) => f < 0 || f > last);
  if (bad !== undefined) throw invalid(`frame ${bad} is not in the video: its last frame is ${last}`);
  return frames;
}

const TSC_LINE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;

export function typecheck(dir: string): void {
  copyFileSync(join(REPO, "runtime/project.tsconfig.json"), "tsconfig.json");
  const r = spawnSync(join(REPO, "node_modules/.bin/tsc"), ["-p", "tsconfig.json", "--noEmit", "--pretty", "false"], { encoding: "utf8" });
  if (r.status === 0) return;
  const prefix = `${dir}/`;
  const diagnostics: Diagnostic[] = r.stdout.split("\n").flatMap((l) => {
    const m = TSC_LINE.exec(l);
    if (!m || !m[1].startsWith(prefix)) return [];
    return [{ file: m[1].slice(prefix.length), line: Number(m[2]), col: Number(m[3]), code: m[4], message: m[5] }];
  });
  if (!diagnostics.length) console.error(`tsc failed outside the project (status ${r.status}): ${r.error?.message ?? ""}${r.stdout}${r.stderr}`);
  throw new OpFailure("compile_error", diagnostics);
}

export async function designCheck(info: VideoInfo): Promise<{ warnings: string[]; notes: string[] }> {
  const { errors, warnings, notes } = await checkDesign(info);
  if (errors.length) throw new OpFailure("invalid_project", errors.map((message) => ({ file: "video.json", message })));
  return { warnings, notes };
}

// Remotion's own Lambda runs Chrome in one process: in Lambda's sandbox a multi-process Chrome does not start.
export const chromiumOptions: ChromiumOptions = { gl: "swangle", enableMultiProcessOnLinux: false };

// Remotion's launch error and ffmpeg's carry the tool's own output after the first line; the op log keeps all of it.
export function loggedError(e: unknown): string {
  const message = (e as Error)?.message ?? String(e);
  console.error(message);
  return firstLine(message);
}

export const inputPropsOf = (info: VideoInfo) => ({
  videoId: info.videoId,
  timeline: info.timeline,
  ...(info.design ? { design: info.design } : {}),
});

// The checks stills and render share, cheapest first, up to a selected composition.
export async function prepare(
  ctx: OpContext<unknown>,
  frames: number[] | undefined,
): Promise<{ spec: VideoSpec; dir: string; info: VideoInfo; frames: number[]; design: { warnings: string[]; notes: string[] }; serveUrl: string; composition: VideoConfig }> {
  ctx.status("checking", 0);
  const { spec, dir } = loadProject({ voice: ctx.voice, commit: ctx.commit, needs: ["index.ts", "Video.tsx"] });
  const info = loadTimeline(spec, dir, ctx.limits);
  const picked = checkFrames(frames, info, ctx.limits.stills_frames);
  ctx.status("typecheck", 0);
  typecheck(dir);
  const design = await designCheck(info);
  ctx.status("bundling", 0);
  let serveUrl: string;
  try {
    serveUrl = await bundleForRender({ webpackOverride: bangGuard(dir), enableCaching: false });
  } catch (e) {
    throw new OpFailure("bundle_error", [bundleDiagnostic((e as Error).message, dir)]);
  }
  try {
    const composition = await selectComposition({ serveUrl, id: spec.id, inputProps: inputPropsOf(info), chromiumOptions });
    return { spec, dir, info, frames: picked, design, serveUrl, composition };
  } catch (e) {
    throw new OpFailure("render_error", [{ message: loggedError(e) }]);
  }
}

function bundleDiagnostic(message: string, dir: string): Diagnostic {
  const esc = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const at = new RegExp(`${esc}/([A-Za-z0-9._/-]+?)[:( ](\\d+)(?:[:,](\\d+))?`).exec(message);
  return { ...(at ? { file: at[1], line: Number(at[2]), ...(at[3] ? { col: Number(at[3]) } : {}) } : {}), message: firstLine(message) };
}

export async function stillsTo(
  p: { serveUrl: string; composition: VideoConfig; info: VideoInfo; frames: number[] },
  dir: string,
): Promise<void> {
  try {
    await renderStills({ serveUrl: p.serveUrl, composition: p.composition, inputProps: inputPropsOf(p.info), frames: p.frames, dir, chromiumOptions });
  } catch (e) {
    const frame = p.frames.find((f) => !existsSync(join(dir, `f${String(f).padStart(5, "0")}.jpg`)));
    throw new OpFailure("render_error", [{ message: `${frame === undefined ? "contact sheet" : `frame ${frame}`}: ${loggedError(e)}` }]);
  }
}
