// Usage: pnpm voice <videoId> [--adopt <sceneId>=<file.mp3> ...] [--placeholder] [--kokoro[=<voice>]]
// --placeholder writes silent clips sized to the text (~150 wpm) so scenes can be built
// before narration exists; render refuses a full video while any are present.
// --kokoro voices this run with the free offline Kokoro voice (default af_heart) instead of
// video.json's voice, without editing video.json; a plain `pnpm voice <id>` switches back.
// Synthesises one clip per scene with video.json's voice provider (ElevenLabs or Kokoro) and
// caches it by content hash, so only scenes whose narration or voice changed cost credits.
import { join } from "node:path";
import { voiceVideo } from "./voice-lib";

const [videoId, ...rest] = process.argv.slice(2);
if (!videoId) throw new Error("Usage: pnpm voice <videoId> [--placeholder] [--adopt <sceneId>=<file.mp3> ...] [--kokoro[=<voice>]]");

const adopt = new Map<string, string>();
let placeholder = false;
let kokoroFlag: string | null = null;
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === "--placeholder") {
    placeholder = true;
    continue;
  }
  if (rest[i] === "--kokoro" || rest[i].startsWith("--kokoro=")) {
    kokoroFlag = rest[i].slice("--kokoro=".length);
    if (rest[i] === "--kokoro=") throw new Error("--kokoro= needs a voice name, e.g. --kokoro=bm_george");
    continue;
  }
  if (rest[i] !== "--adopt") throw new Error(`Unknown argument ${rest[i]}`);
  const pair = rest[++i] ?? "";
  const eq = pair.indexOf("=");
  const sceneId = eq > 0 ? pair.slice(0, eq) : "";
  const file = eq > 0 ? pair.slice(eq + 1) : "";
  if (!sceneId || !file) throw new Error("--adopt needs <sceneId>=<file.mp3>");
  adopt.set(sceneId, file);
}

await voiceVideo({ videoDir: join("videos", videoId), videoId, adopt, placeholder, kokoroFlag, elevenLabsKey: process.env.ELEVENLABS_API_KEY });
