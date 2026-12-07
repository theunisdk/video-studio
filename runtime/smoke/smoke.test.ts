import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as tar from "tar";
import { z } from "zod";
import { docker, dockerAsync, newProject, startMinio, stateKey, type MintOptions, type Minted, type Op, type Project, type Store } from "./minio.js";

const IMAGE = process.env.IMAGE ?? "";
const PID = process.pid;
const NET = `vsr-smoke-${PID}`;
const MINIO = `vsr-minio-${PID}`;
const STUDIO = `vsr-studio-${PID}`;
const VOICE = `vsr-voice-${PID}`;
const RUNTIME = fileURLToPath(new URL("..", import.meta.url));
const REPO = join(RUNTIME, "..");
const CACHE = join(RUNTIME, ".cache");
const WORK = join(CACHE, `smoke-${PID}`);
const RIE = { url: "https://github.com/aws/aws-lambda-runtime-interface-emulator/releases/download/v1.38/aws-lambda-rie-x86_64", sha256: "5ccd1df155e92aa3eb055e60fba492afdebf424626a7983b13a39aa5c2b71616" };
const NEXT = "http://127.0.0.1:9001/2018-06-01/runtime/invocation/next";
const LONG = { timeout: 90 * 60_000 };

type Fn = "studio" | "voice";
const KINDS = [
  "invalid_project", "guide_mismatch", "too_long", "compile_error", "bundle_error", "render_error", "qa_failed", "capture_failed",
  "voice_unavailable", "voice_failed", "url_expired", "limit_exceeded", "timeout", "invalid_event", "op_not_allowed", "internal",
] as const;
const FACTS: Record<Op, string[]> = {
  capture: ["pages", "failed"],
  voice: ["clips", "cached", "characters", "seconds"],
  stills: ["frames"],
  render: ["width", "height", "fps", "duration_s", "version"],
};
const written = z.strictObject({ bytes: z.int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
const resultSchema = z.strictObject({
  contract: z.literal("concierge-video/1"),
  op: z.enum(["capture", "voice", "stills", "render"]),
  op_id: z.string().regex(/^op_[0-9]{2}$/),
  ok: z.boolean(),
  runtime: z.strictObject({ commit: z.string().regex(/^[0-9a-f]{40}$/), function: z.enum(["studio", "voice"]) }),
  elapsed_ms: z.int().nonnegative(),
  outputs: z.partialRecord(z.enum(["log", "out", "video", "captions"]), written),
  facts: z.record(z.string(), z.number()),
  failure: z
    .strictObject({
      kind: z.enum(KINDS),
      diagnostics: z
        .array(
          z.strictObject({
            file: z.string().max(200).regex(/^[A-Za-z0-9._/-]+$/).optional(),
            line: z.int().positive().optional(),
            col: z.int().positive().optional(),
            code: z.string().max(32).regex(/^[A-Za-z0-9_-]+$/).optional(),
            message: z.string().max(500).regex(/^[^\x00-\x1f\x7f-\x9f]*$/),
          }),
        )
        .max(30),
    })
    .optional(),
});
type Result = z.infer<typeof resultSchema>;

let store: Store;
let commit = "";
const ports: Record<Fn, number> = { studio: 0, voice: 0 };
const narration: string[] = [];

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function rieBinary(): Promise<void> {
  const file = join(CACHE, "aws-lambda-rie");
  if (existsSync(file) && sha256(readFileSync(file)) === RIE.sha256) return;
  const res = await fetch(RIE.url);
  const bin = Buffer.from(await res.arrayBuffer());
  assert.equal(sha256(bin), RIE.sha256, "the RIE download does not match its pinned sha256");
  writeFileSync(file, bin);
  chmodSync(file, 0o755);
}

// Lambda's sandbox also runs its own processes as another user, which the handler must leave alone: a root sleep
// stands in for them. Lambda has no /dev/shm, no user namespaces and no capabilities, and refuses PR_SET_KEEPCAPS:
// --ipc none removes /dev/shm, the keep_caps_locked securebit refuses PR_SET_KEEPCAPS, and SETUID, SETGID and
// SETPCAP are kept only for the setpriv that starts the handler.
function startRuntime(name: string, fn: Fn, timeoutS = 1800): number {
  docker(
    "run", "-d", "--name", name, "--network", NET, "--user", "0:0", "--read-only", "--tmpfs", "/tmp:rw,exec,size=6g,mode=1777",
    "--ipc", "none", "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "SETPCAP",
    "--security-opt", "no-new-privileges", "--ulimit", "nofile=1024:1024",
    "--entrypoint", "sh", "-v", `${CACHE}:/rie:ro`, "-p", "127.0.0.1::8080",
    "-e", `AWS_LAMBDA_FUNCTION_TIMEOUT=${timeoutS}`, "-e", `CONCIERGE_VIDEO_FUNCTION=${fn}`, "-e", "HOME=/home/node",
    IMAGE, "-c",
    "sleep infinity & exec $(command -v setpriv || echo /usr/local/libexec/setpriv) --reuid=1000 --regid=1000 --init-groups " +
      "--securebits +keep_caps_locked /rie/aws-lambda-rie node --import tsx runtime/src/handler.ts",
  );
  return Number(docker("port", name, "8080/tcp").split("\n")[0].split(":").pop());
}

function invoke(fn: Fn, event: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: ports[fn], method: "POST", path: "/2015-03-31/functions/function/invocations", headers: { "content-type": "application/json" } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(event));
  });
}

async function checkResult(fn: Fn, op: Op, m: Minted): Promise<Result> {
  const doc = resultSchema.parse(JSON.parse((await store.get(m.keys.result)).toString("utf8")));
  assert.deepEqual([doc.op, doc.op_id], [op, m.opId]);
  assert.deepEqual(doc.runtime, { commit, function: fn });
  assert.equal(doc.ok, !doc.failure, "failure must be present exactly when ok is false");
  if (doc.ok) {
    const given = Object.keys(m.keys).filter((k) => k !== "status" && k !== "result").sort();
    assert.deepEqual(Object.keys(doc.outputs).sort(), given, "a successful op names every slot it was given");
    assert.deepEqual(Object.keys(doc.facts).sort(), [...FACTS[op]].sort());
  } else {
    assert.ok(doc.outputs.log, "a failed op names log");
    assert.deepEqual(doc.facts, {});
    const last = (await store.get(m.keys.log)).toString("utf8").trimEnd().split("\n").pop() ?? "";
    assert.ok(last === doc.failure!.kind || last.startsWith(`${doc.failure!.kind}: `), `the log does not end with the failure: ${last}`);
  }
  for (const [name, w] of Object.entries(doc.outputs)) {
    const body = await store.get(m.keys[name as keyof Minted["keys"]]);
    assert.deepEqual({ bytes: body.length, sha256: sha256(body) }, w, `output ${name} does not match its object`);
  }
  return doc;
}

type Ran = { doc: Result; m: Minted; wallMs: number; response: string; text: (slot: "log" | "out") => Promise<string> };

async function run(fn: Fn, op: Op, o: MintOptions & { mutate?: (e: Record<string, any>) => void; during?: () => Promise<void> }): Promise<Ran> {
  const m = await store.mintEvent(op, o);
  o.mutate?.(m.event);
  const started = Date.now();
  const pending = invoke(fn, m.event);
  try {
    await o.during?.();
  } finally {
    await pending.catch(() => undefined);
  }
  const response = await pending;
  const wallMs = Date.now() - started;
  const doc = await checkResult(fn, op, m);
  if (doc.ok && (op === "capture" || op === "voice")) await store.copy(m.keys.out, stateKey(o.project, op === "capture" ? "research" : "voice"));
  return { doc, m, wallMs, response, text: async (slot) => (await store.get(m.keys[slot])).toString("utf8") };
}

const kind = (r: Ran) => r.doc.failure?.kind ?? "ok";

async function untar(buf: Buffer, name: string): Promise<string> {
  const dir = join(WORK, "untar", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}.tar.gz`, buf);
  await tar.x({ file: `${dir}.tar.gz`, cwd: dir });
  return dir;
}

async function pack(dir: string): Promise<Buffer> {
  const file = `${dir}.tar.gz`;
  await tar.c({ gzip: true, portable: true, cwd: dir, file }, readdirSync(dir));
  return readFileSync(file);
}

function tinyDir(name: string, edit?: (dir: string) => void): string {
  const dir = join(WORK, `tiny-${name}`);
  cpSync(join(RUNTIME, "smoke/fixtures/tiny"), dir, { recursive: true });
  writeFileSync(join(dir, ".studio-commit"), `${commit}\n`);
  edit?.(dir);
  return dir;
}

const editJson = (file: string, f: (v: any) => void) => {
  const v = JSON.parse(readFileSync(file, "utf8"));
  f(v);
  writeFileSync(file, JSON.stringify(v, null, 2));
};

async function project(archive: Buffer, states: { research?: Buffer; voice?: Buffer } = {}): Promise<Project> {
  const p = newProject();
  await store.put(stateKey(p, "archive"), archive);
  if (states.research) await store.put(stateKey(p, "research"), states.research);
  if (states.voice) await store.put(stateKey(p, "voice"), states.voice);
  return p;
}

let tinyVoiceState: Promise<Buffer> | undefined;
const tinyVoice = () =>
  (tinyVoiceState ??= (async () => {
    const p = await project(await pack(tinyDir("base")));
    const r = await run("voice", "voice", { project: p });
    assert.equal(kind(r), "ok", await r.text("log"));
    return store.get(stateKey(p, "voice"));
  })());

async function tiny(name: string, edit?: (dir: string) => void, voiced = true): Promise<Project> {
  return project(await pack(tinyDir(name, edit)), voiced ? { voice: await tinyVoice() } : {});
}

const procs = async (name: string, uid = 1000) =>
  (
    await dockerAsync(
      "exec", "--user", "1000:1000", name, "sh", "-c",
      `for p in /proc/[0-9]*; do i=\${p#/proc/}; [ "$i" = "$$" ] && continue; [ "$(awk '/^Uid:/ { print $2 }' $p/status 2>/dev/null)" = ${uid} ] || continue; c=$(tr '\\0' ' ' < $p/cmdline 2>/dev/null) || continue; [ -n "$c" ] && echo "$i $c"; done`,
    )
  ).stdout.split("\n").map((l) => l.trimEnd()).filter(Boolean);

const killChild = async (name: string) =>
  (
    await dockerAsync(
      "exec", "--user", "1000:1000", name, "sh", "-c",
      `for p in /proc/[0-9]*; do i=\${p#/proc/}; [ "$i" = "$$" ] && continue; case "$(tr '\\0' ' ' < $p/cmdline 2>/dev/null)" in *src/child.ts*) kill -KILL "$i" && echo "$i";; esac; done`,
    )
  ).stdout.trim();

async function waitForChild() {
  for (let i = 0; i < 600; i += 1) {
    if ((await procs(STUDIO)).some((l) => l.includes("src/child.ts"))) return;
    await sleep(100);
  }
  assert.fail("the op's child never started");
}

const ppid = async (name: string, pid: string) =>
  (await dockerAsync("exec", name, "cat", `/proc/${pid}/stat`)).stdout.replace(/^.*\) /s, "").split(" ")[1];

// The handler's own tsx keeps an esbuild service for the handler's modules; it never sees a project.
async function assertIdle(name: string) {
  const all = await procs(name);
  const handler = all.find((l) => /^\d+ node --import tsx runtime\/src\/handler\.ts$/.test(l))?.split(" ")[0];
  const left: string[] = [];
  for (const l of all) {
    const [pid] = l.split(" ");
    if (/ --service=[\d.]+ --ping$/.test(l) && /\/esbuild /.test(l) && (await ppid(name, pid)) === handler) continue;
    left.push(l);
  }
  assert.equal(left.length, 2, `processes left after the op:\n${all.join("\n")}`);
  assert.match(left[0], /^1 \/rie\/aws-lambda-rie /);
  assert.match(left[1], /^\d+ node --import tsx runtime\/src\/handler\.ts$/);
  const root = await procs(name, 0);
  assert.equal(root.length, 1, `root processes after the op:\n${root.join("\n")}`);
  assert.match(root[0], /^\d+ sleep infinity$/, "the root process is gone");
  assert.equal((await dockerAsync("exec", "--user", "1000:1000", name, "ls", "-A", "/tmp")).stdout, "", "/tmp is not empty after the op");
}

async function assertFrames(r: Ran) {
  const dir = await untar(await store.get(r.m.keys.out), `stills-${r.m.event.project_id}-${r.m.opId}`);
  const files = readdirSync(dir);
  assert.equal(files.filter((f) => /^f\d+\.jpg$/.test(f)).length, r.doc.facts.frames);
  assert.ok(files.includes("contact.jpg"), "out has no contact.jpg");
}

let gsArchive: Buffer;
let gsResearch: Buffer;
let gs: Project;

function buildGettingStarted() {
  const src = join(REPO, "videos/getting-started");
  const dir = join(WORK, "getting-started");
  mkdirSync(join(dir, "assets"), { recursive: true });
  for (const f of ["NOTES.md", "index.ts", "video.json"]) cpSync(join(src, f), join(dir, f));
  for (const f of readdirSync(join(src, "media"))) cpSync(join(src, "media", f), join(dir, "assets", f));
  const video = readFileSync(join(src, "Video.tsx"), "utf8");
  const from = 'staticFile("getting-started/media/';
  assert.equal(video.split(from).length - 1, 3, "expected three media paths in Video.tsx");
  writeFileSync(join(dir, "Video.tsx"), video.replaceAll(from, 'staticFile("getting-started/assets/'));
  editJson(join(dir, "video.json"), (v) => (v.voice = { provider: "kokoro", voice: "af_heart" }));
  writeFileSync(join(dir, ".studio-commit"), `${commit}\n`);
  const research = join(WORK, "getting-started-research");
  cpSync(join(src, "research"), join(research, "research"), { recursive: true });
  return { dir, research };
}

before(async () => {
  assert.match(IMAGE, /^video-studio-runtime:[0-9a-f]{40}$/, "IMAGE must name a built runtime image");
  commit = /VIDEO_STUDIO_COMMIT=([0-9a-f]{40})/.exec(docker("image", "inspect", IMAGE, "-f", "{{range .Config.Env}}{{println .}}{{end}}"))![1];
  console.log(`# image ${IMAGE}: ${(Number(docker("image", "inspect", IMAGE, "-f", "{{.Size}}")) / 1e9).toFixed(2)} GB`);
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  await rieBinary();
  docker("network", "create", NET);
  store = await startMinio(MINIO, NET);
  ports.studio = startRuntime(STUDIO, "studio");
  ports.voice = startRuntime(VOICE, "voice");
  for (const f of [join(REPO, "videos/getting-started/video.json"), join(RUNTIME, "smoke/fixtures/tiny/video.json")]) {
    narration.push(...JSON.parse(readFileSync(f, "utf8")).scenes.map((s: { narration: string }) => s.narration));
  }
  const g = buildGettingStarted();
  gsArchive = await pack(g.dir);
  gsResearch = await pack(g.research);
}, { timeout: 10 * 60_000 });

after(() => {
  for (const name of [STUDIO, VOICE, MINIO]) {
    try {
      docker("rm", "-f", name);
    } catch {}
  }
  try {
    docker("network", "rm", NET);
  } catch {}
  rmSync(WORK, { recursive: true, force: true });
});

test("1. capture: one page, a second capture's own pages, unreachable URLs", LONG, async () => {
  const p = newProject();
  const a = await run("studio", "capture", { project: p, params: { urls: ["https://example.com"] } });
  assert.equal(kind(a), "ok", await a.text("log"));
  assert.equal(a.doc.facts.pages, 1);

  const b = await run("studio", "capture", { project: p, params: { urls: ["https://example.org"] } });
  assert.equal(kind(b), "ok", await b.text("log"));
  const dir = await untar(await store.get(b.m.keys.out), "capture-2");
  const sources = JSON.parse(readFileSync(join(dir, "research/sources.json"), "utf8"));
  assert.deepEqual(sources.pages.map((pg: { url: string }) => pg.url), ["https://example.org/"]);
  const own = new Set(["sources.json", "brand.json", "brand", ...sources.pages.flatMap((pg: { files: string[] }) => pg.files)]);
  for (const f of readdirSync(join(dir, "research"))) assert.ok(own.has(f), `${f} is not one of this capture's pages`);
  for (const f of readdirSync(join(dir, "research")).filter((f) => f.endsWith(".txt"))) {
    assert.equal(readFileSync(join(dir, "research", f), "utf8").split("\n")[1], "https://example.org/");
  }

  const c = await run("studio", "capture", { project: p, params: { urls: ["https://nonexistent.invalid"] } });
  assert.equal(kind(c), "capture_failed");
  assert.ok(c.doc.failure!.diagnostics.length > 0);
  for (const d of c.doc.failure!.diagnostics) assert.ok(!d.message.includes("://"), d.message);
});

test("2. voice: getting-started with Kokoro, cached rerun, refused voices", LONG, async () => {
  gs = await project(gsArchive, { research: gsResearch });
  const first = await run("voice", "voice", { project: gs });
  const log = await first.text("log");
  assert.equal(kind(first), "ok", log);
  const ids: string[] = JSON.parse(readFileSync(join(REPO, "videos/getting-started/video.json"), "utf8")).scenes.map((s: { id: string }) => s.id);
  for (const id of ids) {
    const line = log.split("\n").find((l) => l.startsWith(`${id.padEnd(16)} `));
    assert.ok(line?.includes("timing: exact"), `scene ${id}: ${line}`);
  }
  console.log(`# voice getting-started: ${first.wallMs} ms wall, facts ${JSON.stringify(first.doc.facts)}`);

  const again = await run("voice", "voice", { project: gs });
  assert.equal(kind(again), "ok", await again.text("log"));
  assert.ok(again.doc.facts.clips > 0);
  assert.equal(again.doc.facts.cached, again.doc.facts.clips);

  const eleven = JSON.parse(readFileSync(join(REPO, "videos/getting-started/video.json"), "utf8")).voice;
  const refused: [string, unknown][] = [
    ["elevenlabs-in-kokoro", eleven],
    ["ef-dora", { provider: "kokoro", voice: "ef_dora" }],
    ["fr-fr", { provider: "kokoro", voice: "af_heart", lang: "fr-fr" }],
  ];
  for (const [name, voice] of refused) {
    const p = await tiny(name, (d) => editJson(join(d, "video.json"), (v) => (v.voice = voice)), false);
    assert.equal(kind(await run("voice", "voice", { project: p })), "invalid_project", name);
  }
  const el = await tiny("elevenlabs", (d) => editJson(join(d, "video.json"), (v) => (v.voice = eleven)), false);
  assert.equal(kind(await run("voice", "voice", { project: el, voice: "elevenlabs" })), "voice_unavailable");
});

test("3. stills and render of getting-started; stills of tiny with stills_frames 5", LONG, async () => {
  const stills = await run("studio", "stills", { project: gs });
  assert.equal(kind(stills), "ok", await stills.text("log"));
  assert.ok(stills.doc.facts.frames > 0);
  await assertFrames(stills);
  console.log(`# stills getting-started: ${stills.wallMs} ms wall, elapsed_ms ${stills.doc.elapsed_ms}, facts ${JSON.stringify(stills.doc.facts)}`);

  const render = await run("studio", "render", { project: gs, params: { version: 1 } });
  assert.equal(kind(render), "ok", await render.text("log"));
  console.log(`# render getting-started: ${render.wallMs} ms wall, elapsed_ms ${render.doc.elapsed_ms}, facts ${JSON.stringify(render.doc.facts)}`);
  assert.deepEqual([render.doc.facts.width, render.doc.facts.height, render.doc.facts.fps, render.doc.facts.version], [1920, 1080, 30, 1]);
  const video = await store.get(render.m.keys.video);
  const captions = await store.get(render.m.keys.captions);
  const mp4 = join(WORK, "getting-started-v1.mp4");
  writeFileSync(mp4, video);
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", mp4], { encoding: "utf8" }));
  const v = probe.streams.find((s: { codec_type: string }) => s.codec_type === "video");
  assert.deepEqual([v.width, v.height], [1920, 1080]);
  assert.ok(probe.streams.some((s: { codec_type: string }) => s.codec_type === "audio"), "the MP4 has no audio stream");
  assert.ok(Math.abs(Number(probe.format.duration) - render.doc.facts.duration_s) < 0.5);
  const out = await untar(await store.get(render.m.keys.out), "render");
  const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.video, { bytes: video.length, sha256: sha256(video) });
  assert.deepEqual(manifest.captions, { bytes: captions.length, sha256: sha256(captions) });
  assert.equal(manifest.qa, "passed");
  console.log(`# render manifest: ${JSON.stringify({ ...manifest, warnings: manifest.warnings.length })}`);

  const t = await tiny("nine");
  const nine = await run("studio", "stills", { project: t, limits: { stills_frames: 5 } });
  assert.equal(kind(nine), "ok", await nine.text("log"));
  assert.equal(nine.doc.facts.frames, 5);
  await assertFrames(nine);
});

test("4. stills refuses bad projects and events", LONG, async () => {
  const fail = async (name: string, expected: string, p: Project, o: Partial<MintOptions> & { mutate?: (e: Record<string, any>) => void; op?: Op } = {}) => {
    const r = await run("studio", o.op ?? "stills", { project: p, ...o });
    assert.equal(kind(r), expected, `${name}: ${JSON.stringify(r.doc.failure)}`);
    return r;
  };
  await fail("a link", "invalid_project", await tiny("link", (d) => {
    mkdirSync(join(d, "assets"));
    symlinkSync("../video.json", join(d, "assets/link.png"));
  }));
  await fail("no voice state", "invalid_project", await tiny("unvoiced", undefined, false));
  await fail("60 fps", "invalid_project", await tiny("fps60", (d) => editJson(join(d, "video.json"), (v) => (v.fps = 60))));
  await fail("a frame past the end", "invalid_project", await tiny("frame"), { params: { frames: [99999] } });

  let line = 0;
  const typeError = await fail("a type error", "compile_error", await tiny("tserror", (d) => {
    appendFileSync(join(d, "Video.tsx"), 'export const broken: number = "x";\n');
    line = readFileSync(join(d, "Video.tsx"), "utf8").split("\n").length - 1;
  }));
  assert.ok(
    typeError.doc.failure!.diagnostics.some((d) => d.file === "Video.tsx" && d.line === line && d.code === "TS2322"),
    JSON.stringify(typeError.doc.failure!.diagnostics),
  );

  const t = await tiny("plain");
  await fail("over max_duration_s", "too_long", t, { limits: { max_duration_s: 5 } });
  await fail("another commit", "guide_mismatch", await tiny("commit", (d) => writeFileSync(join(d, ".studio-commit"), `${"0".repeat(40)}\n`)));
  await fail("6 frames", "limit_exceeded", t, { params: { frames: [0, 1, 2, 3, 4, 5] }, limits: { stills_frames: 5 } });
  await fail("render without version", "invalid_event", t, { op: "render", params: {} });
  await fail("stills without archive", "invalid_event", t, { input: { archive: null } });
  await fail("no limits.log_bytes", "invalid_event", t, { mutate: (e) => delete e.limits.log_bytes });
});

test('5. imports with "!" fail bundle_error and the loader never runs', LONG, async () => {
  const sources = [
    '// @ts-ignore\nimport url from "./leak.png!=!/proc/self/environ";\nconsole.log(url);\n',
    '// @ts-ignore\nimport x from "!!./components/x.ts!./video.json";\nconsole.log(x);\n',
    '// @ts-ignore\nconsole.log(require.context("!!./components/x.ts!./assets", false, /x/));\n',
    ...[
      'import x from "!!/proc/self/cwd/videos/tiny/components/x.ts!/proc/self/cwd/videos/tiny/video.json";\nconsole.log(x);\n',
      'import url from "/proc/self/cwd/videos/tiny/leak.png!=!/proc/self/environ";\nconsole.log(url);\n',
    ].map((inner) => `// @ts-ignore\nimport "data:text/javascript;base64,${Buffer.from(inner).toString("base64")}";\n`),
  ];
  for (const [i, source] of sources.entries()) {
    const p = await tiny(`bang-${i}`, (d) => {
      mkdirSync(join(d, "components"));
      writeFileSync(
        join(d, "components/x.ts"),
        'import { writeFileSync } from "node:fs";\nwriteFileSync("/tmp/loader-ran", "");\nconsole.log(["LOADER", "EXECUTED"].join("_"));\nexport default (source: string) => source;\n',
      );
      mkdirSync(join(d, "assets"));
      writeFileSync(join(d, "assets/x.png"), "x");
      appendFileSync(join(d, "index.ts"), source);
    });
    // Read through the container's root from the host, so the sampling adds no process to the sandbox.
    const marker = `/proc/${docker("inspect", "-f", "{{.State.Pid}}", STUDIO)}/root/tmp/loader-ran`;
    let done = false;
    let samples = 0;
    let ran = false;
    const sampleErrors: string[] = [];
    let r: Ran;
    try {
      r = await run("studio", "stills", {
        project: p,
        during: async () => {
          void (async () => {
            while (!done) {
              try {
                statSync(marker);
                ran = true;
              } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "ENOENT") sampleErrors.push(String((e as NodeJS.ErrnoException).code));
              }
              samples += 1;
              await sleep(250);
            }
          })();
        },
      });
    } finally {
      done = true;
    }
    assert.equal(kind(r), "bundle_error", `${source}: ${JSON.stringify(r.doc.failure)}`);
    assert.equal(ran, false, "the loader file ran");
    assert.ok(samples > 0);
    assert.deepEqual(sampleErrors, [], "a sample of /tmp/loader-ran failed");
    assert.ok(!(await r.text("log")).includes("LOADER_EXECUTED"), "the op's log has the loader's marker");
  }
});

test("6. /next from the page and the <Audio> source neither takes an event nor ends the op", LONG, async () => {
  const p = await tiny("next", (d) => {
    const file = join(d, "Video.tsx");
    const src = readFileSync(file, "utf8");
    const audio = "staticFile(`${videoId}/audio/${s.audioFile}`)";
    assert.ok(src.includes(audio));
    const probe = src.replace(audio, JSON.stringify(NEXT)).replace("Sequence, staticFile }", "Sequence }");
    writeFileSync(file, `${probe}\nfetch(${JSON.stringify(NEXT)}).catch(() => undefined);\n`);
  });
  const stop = new AbortController();
  let midOp = "";
  const render = await Promise.race([
    run("studio", "render", {
      project: p,
      params: { version: 1 },
      during: async () => {
        await waitForChild();
        const script = `fetch(${JSON.stringify(NEXT)}, { signal: AbortSignal.timeout(10000) }).then(async (r) => { const b = await r.text(); let op = ""; try { op = JSON.parse(b).op_id ?? ""; } catch {} console.log(r.status, r.headers.has("lambda-runtime-aws-request-id"), op); }, (e) => console.log("error", e.name));`;
        midOp = (await dockerAsync("exec", "--user", "1000:1000", STUDIO, "node", "-e", script)).stdout.trim();
      },
    }),
    sleep(20 * 60_000, undefined, { signal: stop.signal }).then(() => {
      const logs = spawnSync("docker", ["logs", "--tail", "40", STUDIO], { encoding: "utf8" });
      throw new Error(`BLOCKED: the /next probe's render did not end in 20 min\n${logs.stdout}${logs.stderr}`);
    }),
  ]).finally(() => stop.abort());
  console.log(`# /next probe render: ${kind(render)} in ${render.wallMs} ms, ${JSON.stringify(render.doc.failure ?? render.doc.facts)}`);
  assert.ok(["ok", "render_error"].includes(kind(render)), `the probe render failed before rendering: ${JSON.stringify(render.doc.failure)}`);
  assert.match(midOp, /^200 /, "the mid-op GET /next did not run");
  console.log(`# GET /next mid-op from inside the sandbox (status, request-id header, body op_id): ${midOp}; X-Amz in the op log: ${(await render.text("log")).includes("X-Amz")}; redacted Runtime API headers: ${(await render.text("log")).split("<redacted>").length - 1}`);
  assert.doesNotMatch(await render.text("log"), /"Lambda-Runtime-[A-Za-z-]+"\s*:\s*"(?!<redacted>")/i, "the op log has a Runtime API header value");
  assert.equal(render.doc.op_id, render.m.opId);
  assert.deepEqual(JSON.parse(render.response), render.doc, "the invocation's response is not this op's result");

  const next = await run("studio", "stills", { project: await tiny("after-next") });
  assert.equal(kind(next), "ok", await next.text("log"));
  assert.deepEqual(JSON.parse(next.response), next.doc);
});

test("7. unreadable inputs, an expired slot and the wrong function", LONG, async () => {
  const t = await tiny("inputs");
  const missing = await run("studio", "stills", { project: t, input: { research: await store.signGet(`video/projects/${t.id}/missing.tar.gz`) } });
  assert.equal(kind(missing), "internal");

  await store.put(stateKey(t, "research"), gsResearch);
  const shortLived = await store.signGet(stateKey(t, "research"), 1);
  await sleep(3_000);
  const expired = await run("studio", "stills", { project: t, input: { research: shortLived } });
  assert.equal(kind(expired), "url_expired");
  assert.ok(expired.doc.failure!.diagnostics.some((d) => d.message.includes("input.research")));

  const slot = await run("studio", "stills", { project: t, input: { research: null }, expiresS: { out: 1 } });
  assert.equal(kind(slot), "url_expired", JSON.stringify(slot.doc.failure));
  assert.ok(slot.doc.failure!.diagnostics.some((d) => d.message.includes("slots.out")));

  const wrong = await run("studio", "voice", { project: t });
  assert.equal(kind(wrong), "op_not_allowed");
});

test("8. an op, a killed child and a timed-out op's browser leave nothing behind", LONG, async () => {
  const ok = await run("studio", "stills", { project: await tiny("idle") });
  assert.equal(kind(ok), "ok", await ok.text("log"));
  await assertIdle(STUDIO);

  const killed = await run("studio", "stills", {
    project: await tiny("killed"),
    during: async () => {
      await waitForChild();
      await sleep(3_000);
      assert.notEqual(await killChild(STUDIO), "", "no child to kill");
    },
  });
  assert.equal(kind(killed), "internal");
  assert.ok(killed.doc.outputs.log);
  await assertIdle(STUDIO);

  // Remotion starts the browser in a session of its own, outside the child's group: only the child's SIGTERM
  // handler takes it down. A 120 s function times the op out at 90 s; each of ten stills holds its page for 20 s,
  // under Remotion's own 30 s limit.
  const short = `vsr-short-${PID}`;
  const studio = ports.studio;
  ports.studio = startRuntime(short, "studio", 120);
  try {
    let browser = false;
    const held = await run("studio", "stills", {
      project: await tiny("held", (d) =>
        appendFileSync(join(d, "Video.tsx"), `\nimport { continueRender, delayRender } from "remotion";\nconst held = delayRender("held");\nsetTimeout(() => continueRender(held), 20_000);\n`),
      ),
      params: { frames: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] },
      during: async () => {
        for (let i = 0; i < 1_200 && !browser; i += 1) {
          browser = (await procs(short)).some((l) => /chrome/i.test(l));
          if (!browser) await sleep(100);
        }
      },
    });
    assert.ok(browser, `the browser never started:\n${await held.text("log")}`);
    assert.equal(kind(held), "timeout", await held.text("log"));
    await assertIdle(short);
  } finally {
    ports.studio = studio;
    docker("rm", "-f", short);
  }
});

test("9. CloudWatch lines carry only op, op_id, outcome and timings", async () => {
  const unwritten = await store.mintEvent("stills", { project: await tiny("unwritten"), params: { frames: [99999] } });
  unwritten.event.slots.result.url = "http://127.0.0.1:1/";
  await invoke("studio", unwritten.event);
  const rie = [/^\d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2},\d{3} \[\w+\] \(rapid\) /, /^(START|END|REPORT) RequestId: /];
  const seen = new Set<string>();
  let handlerLines = 0;
  for (const name of [STUDIO, VOICE]) {
    const logs = spawnSync("docker", ["logs", name], { encoding: "utf8", maxBuffer: 64 << 20 });
    for (const line of `${logs.stdout}\n${logs.stderr}`.split("\n").filter(Boolean)) {
      for (const bad of ["http", "X-Amz", "vsr-minio", ...narration]) assert.ok(!line.includes(bad), `${name}: a log line contains ${bad}: ${line}`);
      if (rie.some((re) => re.test(line))) continue;
      handlerLines += 1;
      const v = JSON.parse(line);
      assert.deepEqual(Object.keys(v), ["op", "op_id", "outcome", "elapsed_ms"], line);
      assert.ok(typeof v.op === "string" && typeof v.op_id === "string" && typeof v.outcome === "string" && Number.isInteger(v.elapsed_ms), line);
      seen.add(`${name} ${v.op_id} ${v.outcome}`);
    }
  }
  assert.ok(handlerLines > 0);
  assert.ok(seen.has(`${STUDIO} ${unwritten.opId} result_unwritten`), "no result_unwritten line for the op whose result.json upload failed");
  assert.equal(execFileSync("sh", ["-c", `grep -r "client-s3" ${join(RUNTIME, "src")} || true`], { encoding: "utf8" }), "");
});
