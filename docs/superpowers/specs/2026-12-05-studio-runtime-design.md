# Studio runtime: Video Studio as a remote render service

Date: 2026-12-05

## Intent

The assistants Pepper, Nolly and Rova should make videos the way this repo does: someone asks for a video in a
chat, picks Kokoro or ElevenLabs, and gets the MP4 back in the same chat. The owner approved a split:

- **Content** (the creative, agentic half) runs on the assistant itself: Codex inside pepperd (repo `pepper3`),
  as a background task in the asker's workspace. It writes `design.md`, `video.json` and `Video.tsx`, looks at
  stills, fixes them, then asks for the render.
- **The studio runtime** (the mechanical half) is an AWS Lambda in each instance's own AWS account, built from
  this repo at a pinned commit. It captures sites, voices the script, renders stills for the agent to look at,
  and renders the MP4 and SRT into S3.
- **Concierge** `features.video` owns the Terraform for the Lambda, the S3 prefix, the `video_*` tools, the caps,
  the ElevenLabs key in SSM and the operator commands.

This spec covers the part that lives in this repo: the runtime image and its ops, the content guide the agent
writes from, the project archive it uploads, and how the image and the guide are built at a pinned commit. The
cross-repo contract (tool names, the Lambda event and response, the S3 layout and link lifetime) belongs to the
Concierge spec (`video-module-spec`); this spec adopts it and states what the runtime needs from it.

The assistant boxes are t3.small with 2 GiB of memory and no `node_modules`, so nothing heavy runs there: no
Chromium, no Kokoro, no bundle and no typecheck. The agent's tool calls go through a relay that caps a request at
16 KiB and a response at 512 KiB, so files travel as S3 URLs, never as tool parameters or results.

## What the survey found

- There is no brief-to-MP4 command. Every video needs an agent writing `Video.tsx` against `src/kit/`; the
  pnpm scripts do the mechanical steps around it (`capture-site`, `voice`, `render --stills-only`, `render`).
- `scripts/render.ts` bundles `src/index.ts` with `@remotion/bundler`, renders stills and the MP4 with
  `@remotion/renderer` (`gl: "swangle"`, software WebGL), runs an ffmpeg loudness pass and checks the file with
  ffprobe. Renders are 3-27 MB for 62-180 s.
- `src/videos.ts` picks up every `videos/<id>/index.ts` with `require.context("../videos", ...)` at bundle time.
  `scripts/videos.ts`, its Node-side twin, `import()`s every video's `index.ts`, and with it its `Video.tsx`.
- Kokoro runs in Node with onnxruntime-node and phonemizer, installed on first use into `KOKORO_CACHE_DIR`
  (engine 299 MB, model 312 MB), at about twice real time on 8 cores. `scripts/kokoro.ts` uses an engine and
  model already in the cache and downloads only what is missing, checking every SHA-256.
- ElevenLabs reads `ELEVENLABS_API_KEY` from the environment.
- The kit loads Google Fonts from `fonts.googleapis.com` at render time (`src/kit/design.tsx`); that is the only
  network access a render makes.
- `node_modules` is 993 MB.
- The content rules are `make-video`'s `SKILL.md` (29 KB) and the looks library (52 KB). The kit's API, as
  declarations emitted from `src/kit/` and `src/video/` with their doc comments, is 50 KB. The OpenClaw
  example's `Video.tsx` is 9 KB.
- The repo has no CI (no `.github/`).

## Goals

### 1. The skill splits into content and runtime ops, with one source for the content rules

The content rules stay where they are, in `.claude/skills/make-video/SKILL.md` and `looks/`, and the local skill
keeps working unchanged. The remote agent reads the same text, built into a content guide at the pinned commit
(goal 4), so a kit change and its rules always ship together. The Codex skill in `pepper3` (T3) is a short
driver: fetch the guide, follow it, call the tools.

| `make-video` step (section) | Local | Remote |
|---|---|---|
| Understand, sources, `NOTES.md` (1) | Claude | Codex. Public sites through `capture`; plain web reads for text-only pages |
| Design, `design.md`, design block (2) | Claude | Codex, unchanged |
| Script, `video.json` (3, 4) | Claude | Codex, unchanged |
| Voice (5) | `pnpm voice <id>` | `voice`, with the asker's choice of Kokoro or ElevenLabs |
| Scenes, `Video.tsx`, `index.ts` (6) | Claude | Codex, unchanged |
| `pnpm typecheck`, storyboard (7) | `pnpm typecheck`, `pnpm render <id> --stills-only` | `stills`: typecheck, bundle and stills in one op |
| Render and verify (8) | `pnpm render <id>` | `render`; Codex looks at frames the op pulls from the MP4 |
| Hand-off, revisions (9, 10) | Claude | Codex, delivered to the chat (T3) |

Local only, not offered remotely in this phase: app walkthroughs (`capture.ts` recipes run arbitrary Playwright
code with the asker's credentials), series (`series:export`, `series:use`), `pnpm compare` (it reads other
videos on the same machine), `pnpm restore`, placeholder narration and `--preview`, `--adopt`, `pnpm studio` and
`pnpm gallery`. The guide's preface (goal 4) says so. Placeholder narration is not needed remotely: Kokoro is
free and ElevenLabs clips are cached per line, so the agent voices the script before it writes scenes.

### 2. One container image, five ops

One container image, built from this repo at a pinned commit, with one handler that dispatches on the op.
Concierge invokes every op asynchronously and the agent polls (T1's tools); the runtime only has to leave a
result in S3 that the poll can read.

- **`guide`**: copies the content guide baked into the image (goal 4) to S3, if it is not there yet, and returns
  its key. Under a second, so it can also be invoked synchronously. The guide the agent reads is therefore always
  the one built with the code that renders.
- **`capture`**: public URLs (at most 5). Runs the existing `capture-site` code with Playwright's Chromium and
  writes `research/` (viewport and full-page PNGs, page text, `sources.json`, `brand.json` and its `brand/`
  files) to the video's S3 prefix, where it stays for later ops. The result lists each page with its files and
  title, plus the `failed` URLs with their reason. When every URL fails the op fails (`capture_failed`), so "no
  pages" and "capture broke" are never the same answer.
- **`voice`**: the project archive (goal 3; only `video.json` is read) and the asker's voice. Runs the existing
  voice code. Clips are cached in the video's S3 prefix under the existing key (a hash of text and voice), so a
  revision voices only changed lines and only those spend ElevenLabs credits. `audio/` and `voice.json` stay in
  S3; the result gives each scene's status (`cached`, `synthesised`), duration, timing (`exact`, `estimated`) and
  pause notes, the lines `pnpm voice` prints. The audio never travels to the assistant box. ElevenLabs without a
  key fails with `voice_unavailable` and never falls back to Kokoro silently, the local rule in `SKILL.md`
  section 5.
- **`stills`**: the project archive, optionally up to 30 frame numbers. Typechecks, checks, bundles and renders
  the stills at half size (960x540) and the contact sheet into S3. Default frames are the local ones: 60% into
  each scene, plus the last frame. This is the agent's compiler: a failure comes back as data (goal 3).
- **`render`**: the project archive. Runs the same checks, then renders the MP4 with the existing settings
  (H.264/AAC, JPEG 92, -16 LUFS) and the existing QA, and writes the MP4, `.srt`, `.md` script, contact sheet and
  manifest (goal 5) to S3, plus six frames pulled from the MP4 at evenly spaced moments, so the agent can do the
  local "look at frames from the rendered file" step without downloading the video.

**Job state in S3.** Each op writes `status.json` (`running`, the phase, and for `render` the percent, every 10%,
the local `render N%` lines) when it starts and as it goes, and `result.json` when it ends, success or failure.
An op within 30 s of the Lambda timeout stops, cleans up and writes `timeout`, so a run killed by the limit
never reads as one still running. A job whose `status.json` stops changing for longer than the function
timeout, with no `result.json`, has died (out of memory, say); T1's poll reports that as failed.

**Error codes.** Each failure has a code and a message of at most 8 KB, paths relative to the project:

| Code | When | Message |
|---|---|---|
| `invalid_project` | the archive breaks the rules in goal 3, `video.json` fails the schema, no `voice.json` exists or it is stale, the design check fails | the existing messages (`Voice clip for scene "x" is stale. Run: pnpm voice x` becomes "call voice") |
| `guide_mismatch` | the project was written from a guide of another commit | both commits; read the guide again |
| `too_long` | the timeline is over 180 s | its length |
| `compile_error` | `tsc --noEmit` over the project fails | up to 30 diagnostics as `{ file, line, col, code, message }` |
| `bundle_error` | webpack fails | its error, trimmed to the first frame |
| `render_error` | the composition throws in Chromium | the frame and the message |
| `qa_failed` | the existing ffprobe QA fails | the problems it lists |
| `capture_failed`, `voice_unavailable`, `voice_failed` | as above | the cause |
| `timeout` | within 30 s of the Lambda limit | the phase it reached |
| `credentials_expired` | the job's credentials expire before the op could finish (below) | the expiry and the time the op started |

**Expired credentials.** The per-job credentials (the credential boundary, below) come from role chaining, so
they last at most an hour, and a job can start after they ran out (an invocation queued behind others, a retry).
Before any work, the handler compares their expiry, which the event carries, with the function's timeout:

- if they last at least the timeout plus a minute, the op runs, and no S3 call in it can meet an expired token;
- if they are still valid but expire sooner, the op writes `credentials_expired` as its result and stops;
- if they have already expired, nothing can be written to S3. The handler fails the invocation with the error
  type `credentials_expired`, which Lambda passes to the function's on-failure destination for an asynchronous
  call. A poll that finds no `status.json` once the expiry has passed reports `credentials_expired` too.

So an expired job never shows up as `timeout`, an S3 access error or a job that is still running.

**The work folder.** Each job runs in `/tmp/job-<jobId>/`, laid out like the repo, so the existing script code
runs with its relative paths: `src/` copied from the image (under 1 MB), `node_modules` a symlink to the image's,
`videos/<id>/` the unpacked archive plus the video's S3 media (`audio/`, `voice.json`, `research/`), and
`out/<id>/`. The folder is removed when the op ends, and any left from an earlier run on a warm Lambda is removed
at the start. The image is read-only, so the bundle runs with webpack caching off (`enableCaching: false`;
otherwise it writes into `node_modules/.cache`), `HOME` is `/tmp`, and the Kokoro cache is read from the image.

**The credential boundary.** The agent's code is written by an agent that has read arbitrary websites, so the
runtime treats it as hostile, and one caller's code must never reach another caller's videos. Keeping it out of
the handler's Node process is not enough on its own: a probe on this repo showed why.

- The local render `import()`s every `videos/<id>/index.ts` (`scripts/videos.ts`), which runs `Video.tsx` in
  Node. The runtime does not: it builds the timeline from `video.json` and `voice.json` itself (`videoSchema`,
  `voiceManifestSchema`, `buildTimeline`: what `defineVideo` does, without the component), and renders only the
  composition whose id is `video.json`'s `id`.
- `tsc` never runs the code it checks, and the runtime uses its own `tsconfig.json` (the archive cannot carry
  one). Diagnostics are returned only for files in the project.
- **webpack, though, runs in the Node process and reads whatever an import names.** Remotion's webpack config
  turns any file whose path ends in `.png` into an emitted asset
  (`@remotion/bundler/dist/shared-bundler-config.js:119-120`), and webpack's match-resource syntax lets an
  import choose that path. With a probe `videos/zz-probe/index.ts` holding
  `import url from "./leak.png!=!/proc/self/environ"`, `bundle()` (the same call as `scripts/bundle.ts`)
  succeeded and wrote the bundling process's environment, marker variable included, into
  `out/3bcab9b5c66a5511.png`, which the page can fetch and send anywhere. A Lambda's role credentials are in
  that environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`). An inline loader
  (`!!<path to a loader>!<file>`) reads files the same way, and an inline loader that names a file from the
  archive would run the agent's own code in Node. Stripping the variables from a child process does not help:
  every process in the sandbox runs as one user, so `/proc/<parent pid>/environ` is readable too.

So the boundary is not "the credentials are unreachable" but "the credentials in reach are worth only this job":

1. **Per-job credentials, minted outside the Lambda.** Concierge's tool-server, which is trusted, assumes a
   `video-job` role for each op with a session policy that allows only `s3:GetObject` and `s3:PutObject` on this
   video's prefix and this job's prefix (and `s3:ListBucket` on them by prefix condition), for at most an hour,
   and passes the temporary credentials in the invoke event. The handler uses them for every S3 call and never
   logs the event.
2. **Execution roles that are worth nothing.** The `video-studio` function's execution role has no S3, SSM or
   other permission beyond writing its own logs. The credentials Lambda puts in its environment can then do
   nothing a leak would matter for. Minting the scoped credentials inside the Lambda would not work: the
   execution role that could mint them is in the same readable environment as the agent's code.
3. **No agent code in Node, enforced by webpack itself.** The runtime passes `bundle()` a `webpackOverride` that
   adds a plugin on webpack's module factory, which fails the bundle (`bundle_error`) on any request with an
   inline loader or match resource (`!`), a query, an absolute path, or a resolved file outside the work folder's
   `videos/<id>/`, `src/` and `node_modules/`, and on any context module except `src/videos.ts`'s. webpack has
   already parsed every import form (static, dynamic, `require`, `new URL(..., import.meta.url)`) by then, so
   there is no source-text check to slip past.
4. **One job per process.** The handler exits after each op, once its result is written, so a warm Lambda never
   hands a process that ran one caller's bundle to the next caller. `/tmp` is cleared at the start of each op.

With 1 and 2, a bypass of 3 or a Chromium exploit yields credentials for the caller's own video and job only,
which that caller's agent can already write to. Other callers' videos, the ElevenLabs key and the rest of the
account stay out of reach.

**One image, two functions.** Concierge deploys the image as two Lambda functions (T1's Terraform):

| Function | Ops | Memory, timeout, `/tmp` | Execution role may | Network |
|---|---|---|---|---|
| `video-voice` | `voice` | 10,240 MB (6 vCPU, for Kokoro), 900 s, 2,048 MB | read the ElevenLabs SSM parameter | ElevenLabs |
| `video-studio` | `guide`, `capture`, `stills`, `render` | 10,240 MB (6 vCPU), 1,800 s, 10,240 MB | write its logs only | captured sites, Google Fonts |

Both are x86_64 (goal 6), need outbound internet (the default for a Lambda outside a VPC), and reach S3 only
with the per-job credentials. `voice` runs no agent code: it reads `video.json` through the schema and sends
its narration text to the voice. Capture runs only the captured sites' scripts, inside Playwright's Chromium.
So the one function whose role holds a secret never bundles or renders agent code. The handler refuses an op its
function is not set up for (`VIDEO_OPS` in the environment).

**The ElevenLabs key.** `video-voice` reads it from SSM when an ElevenLabs voice is asked for, from the parameter
named in its environment, and passes it to the voice code as `ELEVENLABS_API_KEY` for that call only. It is never
in the invoke event, a log, a file or S3. When the instance stores no key the parameter name is unset, and an
ElevenLabs request fails with `voice_unavailable`.

### 3. The project archive, and how errors come back

The agent uploads its project as one `project.tar.gz` to a presigned S3 PUT URL (T1's tool gives it), then names
the upload in the op. The archive holds what the agent writes in `videos/<id>/`, at its root, with no folder
around it:

```text
video.json            required
index.ts              required, as the guide shows (it imports ./Video, ./video.json, ./voice.json)
Video.tsx             required
.studio-commit        required: the commit named at the top of the guide
design.md, NOTES.md   optional, kept with the version
components/*.ts(x)    optional, imported by Video.tsx as ./components/...
assets/**             optional: font files (.woff2 .woff .ttf .otf), images (.png .jpg .jpeg .webp .svg .gif)
                      such as a logo from the asker, a texture, a user's screenshot
```

Rules, each failing with `invalid_project` and the offending path:

- at most 25 MB compressed, 50 MB unpacked and 200 entries;
- regular files and folders only: no links, no absolute paths, no `..`, nothing outside the list above;
- no `voice.json`, `audio/` or `research/`: the runtime takes them from the video's S3 prefix, where `voice` and
  `capture` left them, so the agent never uploads media back. A scene uses a captured screenshot as
  `staticFile("<id>/research/01-home.png")`, as locally.

`voice` reads only `video.json` from the archive, so the agent can voice the script before it writes any scene:
`index.ts` and `Video.tsx` are required by `stills` and `render` only.

**Checks, cheapest first;** the first failure ends the op: the archive rules, `video.json`'s schema and
`.studio-commit` (`invalid_project`, `guide_mismatch`), `voice.json` against `video.json` (`invalid_project`), the
length (`too_long`), `tsc --noEmit` over the project with the image's full `node_modules` (`compile_error`), the
existing design check (`invalid_project`), webpack (`bundle_error`), then the frames (`render_error`). The box
has no typecheck, so `stills` is where every compile error surfaces; `render` repeats the checks so that a
project changed after its stills cannot reach Chromium unchecked. A typecheck takes seconds and a bundle about
half a minute, so an iteration that fails to compile costs well under a minute.

Diagnostics are structured so the agent can act on them without parsing: `file` relative to the project
(`Video.tsx`, `components/Intro.tsx`), `line` and `col` 1-based, `code` the TypeScript code (`TS2322`),
`message` the first line of the message, at most 300 characters. At most 30 are returned, with the total count.

### 4. The content guide

`guide.md` is one Markdown file built from this repo at the pinned commit and baked into the image; the `guide`
op puts it in S3 and T1's tool hands the agent a GET URL. It holds, in order:

1. A header naming the commit (the value of `.studio-commit`) and a table of contents.
2. **Remote preface**, from a tracked `runtime/guide-preface.md` (about 4 KB): the ops that replace each
   `pnpm` command (the table in goal 1, by op name, not tool name: the Codex skill maps ops to tools), the local-only
   sections to skip, the archive layout and rules from goal 3, that `stills` is the typecheck, the 180-second
   limit, and that the asker chooses the voice.
3. **`make-video`'s `SKILL.md`**, verbatim (29 KB).
4. **The kit API**: the declarations `tsc --emitDeclarationOnly` writes for `src/kit/` and `src/video/`, with
   their doc comments, one section per module (50 KB). Generated, so it cannot drift from the code.
5. **One mechanics example**: `videos/openclaw/index.ts` and `Video.tsx` (9 KB), which `SKILL.md` points to for
   wiring audio, timing scenes and tying an animation to a word.
6. **The looks library**: `looks/README.md` and every look, verbatim (52 KB).

About 145 KB, roughly 36,000 tokens. Read in full, parts 1-5 are about 92 KB; of the looks the agent reads the
README and the entries it considers, as the local skill does. The build fails if the guide passes 160 KB, so
growth is a decision, not an accident. `pnpm runtime:guide` builds it alone, for reading or review.

### 5. The output manifest

`render` writes `manifest.json` beside the MP4 and returns the same object in its result:

```json
{
  "videoId": "acme-onboarding",
  "version": 3,
  "files": {
    "mp4": { "key": "…/acme-onboarding-v3.mp4", "bytes": 14203381, "sha256": "…" },
    "srt": { "key": "…/acme-onboarding-v3.srt" },
    "script": { "key": "…/acme-onboarding-v3.md" },
    "contact": { "key": "…/acme-onboarding-v3-contact.jpg" },
    "frames": [{ "key": "…/frames/v3-12.4s.jpg", "seconds": 12.4 }]
  },
  "durationSeconds": 94.2,
  "width": 1920,
  "height": 1080,
  "fps": 30,
  "voice": { "provider": "kokoro", "label": "kokoro af_heart", "override": false },
  "look": "blueprint",
  "assumptions": ["No pricing: the brief did not ask for it."],
  "warnings": ["pause after \"Locked out?\" in reset: no word timings; cut at the longest silence near the estimate"],
  "qa": "passed",
  "studioCommit": "<40-hex commit>",
  "renderSeconds": 612
}
```

- `version` is one past the highest version already in the video's S3 prefix: renders never overwrite, as
  locally. Keys are T1's S3 layout.
- `voice.label` and `override` come from the timeline, as the local `pnpm render` prints them.
- `look` is the design block's `look`, or `null` without one.
- `assumptions` comes from a new optional `assumptions` field in `video.json` (at most 10 strings of at most
  200 characters), which the agent fills from its `NOTES.md`. It is optional, so every existing video still
  loads, and the local skill may use it but need not.
- `warnings` are the runtime's own: the pause notes and design notes the local render prints, and a voice
  override.
- `bytes` lets delivery choose between sending the file (at most 20 MiB) and posting the link.

### 6. Rendering: one container Lambda running `renderMedia`, x86_64

**Decision:** the `video-studio` function runs the existing `bundle()` and `renderMedia()` itself, in one
invocation, on x86_64, with 10,240 MB (6 vCPU), a 1,800 s timeout and 10,240 MB of `/tmp`. Not Remotion Lambda.

**Measured here.** The OpenClaw example (62.6 s, neon 3D, the heaviest look the examples have) rendered with
`taskset -c 0-5` on this machine's AMD EPYC (Rome) cores, which were also running other sessions (load 3.6), at
Remotion's default concurrency: 199 s from the start of `renderMedia` to QA passed, 244 s for the whole
`pnpm render` with bundling and seven stills. That is 3.2 minutes per minute of video on 6 cores.

**What that gives a 3-minute video on Lambda.** 180 s at 3.2 min per minute is about 9.5 minutes of render, plus
about a minute of typecheck, bundle and S3 copies, and a cold start of the 2.5 GB image (not measured; tens of
seconds). A Lambda vCPU may be slower than a core here; at 1.4 times slower the render is about 13.5 minutes.
Both fit the 1,800 s timeout with room. The Lambda developer guide gives that maximum: "up to a maximum value of
1,800 seconds (30 minutes)"
(<https://docs.aws.amazon.com/lambda/latest/dg/configuration-timeout.html>), raised from 900 s on 2026-11-19
(<https://aws.amazon.com/blogs/compute/announcing-30-minute-timeout-for-on-demand-aws-lambda-event-functions/>).

**If a deployment is held to 900 s** (an old Terraform provider, say), the slower case does not fit, so the
runtime's length limit drops from 180 s to 120 s: 120 s at 4.5 minutes per minute is 9 minutes of render, plus
about a minute of checks and bundle, inside 900 s with room. The limit is one constant that follows the
function's timeout (`too_long` names it). Splitting a render across invocations is chunked rendering, which is
Remotion Lambda's job (below), not something to rebuild here. Remotion's `concurrency` is set explicitly to the vCPU count, measured by the builder, because its
default is half the CPUs (3 on 6 vCPU).

**Why not Remotion Lambda.** Its speed (a chunked render of a 3-minute video in a minute or two) is real, but:

- Remotion Lambda functions are arm64 zip functions built from Remotion's layers, at most 250 MB unzipped, with
  no container images and no code of our own. Kokoro (611 MB), Playwright and the typecheck cannot live there,
  so it would not replace the container: it would be a second system beside it, with its own deploy
  (`deploySite`, `deployFunction`), versions to keep in step with `remotion` and an S3 site per video, which its
  FAQ discourages, to clean up with `deleteSite`.
- It fans a render out over tens of concurrent Lambdas. Each instance is its own, usually new, AWS account,
  and AWS gives new accounts reduced concurrency quotas; one container render needs one execution.
- Its functions cap at 900 s; the container gets 1,800 s.
- The time it saves is not needed: the container renders a 3-minute video in about 10-14 minutes, inside the
  Lambda limit and inside the agent's 45 minutes (see the budget below).

If renders ever outgrow one function (longer videos, heavier looks), chunking with Remotion Lambda is the next
step, after raising the account's concurrency quota.

**x86_64, not arm64.** The render speed above was measured on x86_64, with the same Remotion compositor
(`@remotion/compositor-linux-x64-gnu`) and SwiftShader the image will use; nobody has measured SwiftShader on
Graviton for these scenes, and Remotion publishes no WebGL timings for it. arm64 would save about 20% of a render
that costs about $0.10 (10 GB for 10 minutes at x86 prices). Moving to arm64 later is a build flag and a
Terraform value, after one benchmark.

### 7. The image and how it is built

- **Base:** `node:24-bookworm-slim` with `aws-lambda-ric` as the entry point, and the runtime interface emulator
  for local runs. Debian, because Remotion's Docker guide and `playwright install-deps` both document their
  Linux packages for Debian, not Amazon Linux 2023.
- **Contents:** this repo at the pinned commit with `pnpm install --frozen-lockfile`; Remotion's Chrome Headless
  Shell (`remotion browser ensure`; Remotion's renderer already passes `--disable-dev-shm-usage`, which Lambda
  needs); Playwright's Chromium for `capture`, launched with the same flag; ffmpeg and ffprobe from Debian (the
  voice and render code call them on `PATH`); a colour-emoji font and a fallback font (without a font, text
  renders invisibly and nothing errors); the Kokoro engine, model and every English voice file in `/opt/kokoro`,
  with `KOKORO_CACHE_DIR=/opt/kokoro`, fetched at build time by the existing code with its SHA-256 checks, so a
  voice never downloads anything at run time; and `guide.md`.
- **Size:** about 2.5 GB (node_modules 1 GB, Kokoro 0.6 GB, two Chromium builds, ffmpeg, base), under Lambda's
  10 GB image limit.
- **Code:** the handler and its op wrappers live in `scripts/runtime/`, the Dockerfile and guide preface in
  `runtime/`. The ops call the same code as the pnpm scripts: `render.ts`, `voice.ts` and `capture/site.ts`
  move their bodies into exported functions, and their command lines call those, with the same arguments,
  output and exit codes. The AWS SDK's S3 and SSM clients and `aws-lambda-ric` are new pinned dependencies that
  only `scripts/runtime/` imports.
- **Build:** `pnpm runtime:build <commit>` builds the image from a clean checkout of that commit, tags it with
  the full commit hash, writes the commit into the image and the guide, and runs the smoke test (Done means)
  against the image in the runtime interface emulator before it reports success.
- **Publishing:** T1 decides where the image goes (each instance's ECR, since a Lambda pulls only from ECR) and
  how Terraform pins it. The runtime needs only that its tag or digest names one commit, and that both functions
  run the same image, so the guide, the voice and the render always agree.

### 8. The local workflow stays as it is

- `make-video`'s `SKILL.md`, the looks, the pnpm scripts, their arguments and output, `videos/`, `out/`,
  `series/` and the render settings do not change. The refactor in goal 7 is internal to the scripts, and the
  optional `assumptions` field in goal 5 changes no existing video.
- The global `video` skill (`~/.claude/skills/video`) routes a request to a worker in this repo; nothing it relies
  on changes (the path, the `make-video` skill, `videos/<id>/`, `out/<id>/`).
- Nothing in the runtime is needed locally: no Docker, no AWS.

## Budget for one 3-minute video

| Step | Where | Time |
|---|---|---|
| Fetch and read the guide | box | 1-2 min |
| `capture` of up to 5 pages | Lambda | 1-2 min, with a cold start |
| Research, design, script | box | 5-10 min |
| `voice`, Kokoro (180 s of narration at about 2x real time on 6 vCPU) | Lambda | about 2 min; ElevenLabs under 1 min |
| Scenes, three rounds of `stills` (each: typecheck, bundle, about 8 stills) | box and Lambda | 10-12 min, about 1.5 min of it per round |
| `render`, then look at the six frames | Lambda | 10-14 min |
| Total | | about 30-42 min |

The render is the one step the agent cannot shorten, so the guide's preface tells it to fix things in the
`stills` rounds, not after the render. The skill's default length (45-120 s) halves the render time; 180 s is the
limit, not the target.

## Contract

Pending T1's contract (`video-module-spec`). The runtime needs it to say:

- how an op is invoked (asynchronously) and with what event: the op, a job id, the video id, the S3 bucket and
  the video's and job's prefixes, the archive's key, the op's own inputs (URLs, the voice, frames), and the
  per-job credentials scoped to those two prefixes, with their expiry (the credential boundary in goal 2);
- the S3 layout: per video (`research/`, `audio/`, `voice.json`, renders by version, kept between jobs so
  revisions reuse clips) and per job (`project.tar.gz`, `status.json`, `result.json`, stills, frames), and their
  lifetimes;
- the result shape: the error codes above and each op's outputs as S3 keys, which Concierge turns into GET URLs;
- where the image is published and how both functions are pinned to it.

## Non-goals

- The Concierge feature, its tools, Terraform, caps and modes (T1), and the Codex skill, pepperd's background
  task and delivery (T3).
- App walkthroughs, series, compare, restore and placeholder narration on the remote path.
- A brief-to-MP4 command without an agent.
- Changing what a video looks or sounds like, or the render settings.
- Remotion licensing: the owner checked it.

## Anti-goals (a failure even if it works)

- Anything heavy on the assistant box: Chromium, Kokoro, a bundle, `node_modules` or a typecheck.
- The ElevenLabs key in an event, a log, a file, S3 or the function that runs agent-written code.
- The agent's scene code running in a Node process, or any credential within its reach that can touch more
  than its own video and job.
- A failed op that reads like one with nothing to report: zero pages with no `failed` list, a dead job read as
  still running, a compile error reported as a render error.
- A second copy of the content rules that drifts from `SKILL.md` or from the kit.
- Any change to the local workflow that a user of this public repo would notice.

## Constraints

- This repo's `CLAUDE.md`: no video other than the two public examples is committed, renders never overwrite,
  no keys in files, `pnpm typecheck` before rendering. The runtime, the guide and the docs name no client, brand
  or private video.
- The repo is public: the runtime code and Dockerfile are generic. Account ids, buckets, prefixes and parameter
  names come from the event and the environment Concierge sets.
- Remotion `4.0.534`, and every new dependency pinned to an exact version.
- Lambda limits: 1,800 s (on-demand functions since 2026-11-19, see goal 6; the Terraform AWS provider must be
  recent enough to accept it, or the length limit drops to 120 s), 10,240 MB of memory (6 vCPU), 10,240 MB of `/tmp`, 6 MB synchronous payloads, 10 GB images,
  1,024 processes and threads.
- The relay caps a tool request at 16 KiB and a response at 512 KiB, and the agent's background task stops at
  45 minutes (pepperd `TASK_TIMEOUT_MAX_MS`).

## Done means

- `pnpm typecheck` and `pnpm test` pass. The pnpm scripts give the same output as on `main`, and stills of
  `openclaw` and `getting-started` match `main` at the sampled frames.
- `pnpm runtime:build <commit>` produces the image, tagged with the commit, and `guide.md` names the same commit
  and is under 160 KB.
- In the runtime interface emulator, against a scratch S3 prefix, the smoke test passes:
  - `stills` of a project that imports `./leak.png!=!/proc/self/environ`, one with an inline loader, one with an
    absolute import and one with ``import(`../../${x}`)`` each fail with `bundle_error`, and no bundle output
    contains the environment;
  - an op whose credentials expire within its function's timeout returns `credentials_expired`, and one whose
    credentials have already expired fails its invocation with that error type;
  - an S3 call outside the job's and video's prefixes with the event's credentials is denied, and the
    `video-studio` execution role's credentials are denied on the bucket;
  - `guide` returns the guide's key, and the guide's commit matches the image's;
  - `capture` of one public page writes its files; `capture` of an unreachable URL fails with `capture_failed`;
  - `voice` of `getting-started` with Kokoro returns every scene with `timing: exact`;
  - `stills` and `render` of `getting-started` pass, and the MP4 passes QA;
  - `stills` of a project with a type error returns `compile_error` with the file, line and code; one with a
    link in the archive returns `invalid_project`; one over 180 s returns `too_long`; one with another commit
    returns `guide_mismatch`;
  - an ElevenLabs `voice` with no key parameter returns `voice_unavailable`.
- Deployed to a test AWS account by T1's Terraform, a 3-minute neon-3D test video renders in under 15 minutes,
  measured, with the manifest's numbers matching the file.
- The global `video` skill still makes a video on tbagbuild, end to end.

## Left to the builder

- Handler internals, the S3 client code, and how the script bodies become functions.
- Remotion's `concurrency` on 6 vCPU, measured.
- The fonts in the image, as long as the examples' stills match local ones.

## Calls made by the PM, not the user

- The owner's split (content on the assistant, runtime on Lambda, Concierge owns the module) and its decisions
  (caps, the asker picks the voice, Kokoro the default, no licence gate) are taken as given.
- From T3's constraints, ruled by the PM: the project arrives as one archive through a presigned PUT; the
  runtime ships the content guide at its pinned commit and a tool returns a GET URL for it; the box has no
  typecheck, so `stills` typechecks and returns errors as data; every op is asynchronous and polled.
