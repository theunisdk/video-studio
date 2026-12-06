import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { renderAndCheck, RenderStepError, writeCaptions, writeScript } from "../../../scripts/render-lib.js";
import { pack } from "../archive.js";
import { OpFailure } from "../failure.js";
import { browserError, chromiumOptions, inputPropsOf, prepare, stillsTo, type OpContext, type OpResult } from "./project.js";

const fileFacts = (path: string) => {
  const buf = readFileSync(path);
  return { bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
};

export async function render(ctx: OpContext<{ version: number }>): Promise<OpResult> {
  const started = Date.now();
  const p = await prepare(ctx, undefined);
  const { spec, info } = p;
  ctx.status("stills", 0);
  await stillsTo(p, "outputs/stills");

  const { version } = ctx.params;
  const name = `${spec.id}-v${version}`;
  const video = join("outputs", `${name}.mp4`);
  const captions = join("outputs", `${name}.srt`);
  let result: Awaited<ReturnType<typeof renderAndCheck>>;
  try {
    result = await renderAndCheck({
      serveUrl: p.serveUrl,
      composition: p.composition,
      inputProps: inputPropsOf(info),
      info,
      outDir: "outputs",
      output: video,
      concurrency: availableParallelism(),
      chromiumOptions,
      onProgress: (pct) => ctx.status("rendering", pct),
    });
  } catch (e) {
    if (!(e instanceof RenderStepError)) throw e;
    if (e.step === "qa") throw new OpFailure("qa_failed", e.message.split("; ").map((message) => ({ message })));
    throw new OpFailure("render_error", [{ message: browserError(e) }]);
  }
  writeCaptions(info, captions);
  writeScript(info, join("outputs", `${name}.md`));
  copyFileSync("outputs/stills/contact.jpg", "outputs/contact.jpg");

  ctx.status("packing", 0);
  const { timeline } = info;
  const duration = Math.round(result.seconds * 100) / 100;
  const manifest = {
    videoId: spec.id,
    version,
    name,
    durationSeconds: duration,
    width: result.video.width,
    height: result.video.height,
    fps: timeline.fps,
    video: fileFacts(video),
    captions: fileFacts(captions),
    files: { script: `${name}.md`, contact: "contact.jpg" },
    voice: { provider: timeline.voice.provider, label: timeline.voice.label },
    look: info.design?.look ?? null,
    warnings: [
      ...timeline.pauseNotes.map(({ sceneId, after, note }) => `pause after "${after}" in ${sceneId}: ${note}`),
      ...p.design.warnings,
      ...p.design.notes,
    ],
    qa: "passed",
    studioCommit: ctx.commit,
    renderSeconds: Math.round((Date.now() - started) / 1000),
  };
  writeFileSync("outputs/manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  await pack("outputs", ["manifest.json", `${name}.md`, "contact.jpg"], "outputs/out.tar.gz");
  return {
    facts: { width: result.video.width, height: result.video.height, fps: timeline.fps, duration_s: duration, version },
    outputs: { out: "outputs/out.tar.gz", video, captions },
  };
}
