import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ElevenLabsError, voiceVideo } from "../../../scripts/voice-lib.js";
import { pack } from "../archive.js";
import { OpFailure } from "../failure.js";
import { loadProject, type OpContext, type OpResult } from "./project.js";

export async function voice(ctx: OpContext<Record<string, never>>): Promise<OpResult> {
  ctx.status("checking", 0);
  const { spec, dir } = loadProject({ voice: ctx.voice, commit: ctx.commit, needs: [] });
  const total = spec.scenes.reduce((n, s) => n + s.narration.length, 0);
  if (total > ctx.limits.voice_characters) {
    throw new OpFailure("limit_exceeded", [{ message: `voice_characters: ${total} characters, limit ${ctx.limits.voice_characters}` }]);
  }
  ctx.status("voicing", 0);
  let result: Awaited<ReturnType<typeof voiceVideo>>;
  try {
    result = await voiceVideo({ videoDir: dir, videoId: spec.id, elevenLabsKey: ctx.elevenLabsKey });
  } catch (e) {
    if (e instanceof ElevenLabsError && (e.status === 401 || e.status === 402)) {
      throw new OpFailure("voice_unavailable", [{ message: `ElevenLabs answered ${e.status}` }]);
    }
    throw new OpFailure("voice_failed", [{ message: (e as Error).message.split("\n")[0] }]);
  }
  const { manifest, statuses, characters } = result;
  const clips = Object.values(manifest.clips);
  const keep = new Set(clips.flatMap((c) => [c.file, c.file.replace(/\.mp3$/, ".alignment.json")]));
  const audio = join(dir, "audio");
  for (const name of readdirSync(audio)) if (!keep.has(name)) rmSync(join(audio, name), { recursive: true, force: true });

  ctx.status("packing", 0);
  mkdirSync("outputs", { recursive: true });
  await pack(dir, ["voice.json", "audio"], resolve("outputs/out.tar.gz"));
  return {
    facts: {
      clips: clips.length,
      cached: Object.values(statuses).filter((s) => s === "cached").length,
      characters,
      seconds: Math.round(clips.reduce((n, c) => n + c.durationSeconds, 0) * 100) / 100,
    },
    outputs: { out: "outputs/out.tar.gz" },
  };
}
