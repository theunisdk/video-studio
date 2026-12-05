# Studio runtime: Video Studio as a remote render service

Date: 2026-12-05

## Intent

The owner's chat assistants should make videos the way this repo does: someone asks for a video in a chat,
picks Kokoro or ElevenLabs, and gets the MP4 back in the same chat. The owner approved a split:

- **Content** (the creative, agentic half) runs on the assistant itself: a Codex agent in the assistant's daemon,
  as a background task in the asker's workspace. It writes `design.md`, `video.json` and `Video.tsx`, looks at
  stills, fixes them, then asks for the render. That side has its own spec.
- **The studio runtime** (the mechanical half) is an AWS Lambda in each instance's own AWS account, built from
  this repo at a pinned commit. It captures sites, voices the script, renders stills for the agent to look at,
  and renders the MP4 and SRT.
- **Concierge**, the platform each instance runs, owns the module around it (`features.video`): the Terraform,
  the S3 layout, the `video_*` tools, the budgets, the ElevenLabs key in SSM and the operator commands.

This spec covers the part that lives in this repo: the runtime image and its ops, the content guide the agent
writes from, and how the image is built at a pinned commit.

**The contract.** The seams between the three sides are fixed by Concierge's contract `concierge-video/1`,
`docs/superpowers/specs/2026-12-05-concierge-video-contract.md` at concierge commit
`55ab288f011fb682260512c9f228b9c3430e150c`, sha256
`f1f9848ebc5d9b27d8e59ac7dc02bbb4e4e226c780a6e7d25bbb88cdf1107ea8`. This spec adopts it and cites it by section
(contract §4.3 and so on). It uses the contract's words: a **project** is one video (`videos/<id>/` locally), an
**op** is one invocation of the runtime on a project. The **project archive** is the agent's files for it.

The assistant boxes have 2 GiB of memory and no `node_modules`, so nothing heavy runs there: no Chromium, no
Kokoro, no bundle and no typecheck. Files travel as S3 URLs, never as tool parameters or results.

## What the survey found

- There is no brief-to-MP4 command. Every video needs an agent writing `Video.tsx` against `src/kit/`; the
  pnpm scripts do the mechanical steps around it (`capture-site`, `voice`, `render --stills-only`, `render`).
- `scripts/render.ts` bundles `src/index.ts` with `@remotion/bundler`, renders stills and the MP4 with
  `@remotion/renderer` (`gl: "swangle"`, software WebGL), runs an ffmpeg loudness pass and checks the file with
  ffprobe. Renders are 3-27 MB for 62-180 s.
- `src/videos.ts` picks up every `videos/<id>/index.ts` with `require.context("../videos", ...)` at bundle time.
  `scripts/videos.ts`, its Node-side twin, `import()`s every video's `index.ts`, and with it its `Video.tsx`.
- `@remotion/bundler` writes each bundle to a new folder in `os.tmpdir()`, with a copy of the public folder
  (`videos/`) in it.
- Kokoro runs in Node with onnxruntime-node and phonemizer, installed on first use into `KOKORO_CACHE_DIR`
  (engine 299 MB, model 312 MB), at about twice real time on 8 cores. `scripts/kokoro.ts` uses an engine and
  model already in the cache and downloads only what is missing, checking every SHA-256. Its phonemizer speaks
  only English, though `voices.json` lists 54 voices in nine languages.
- `scripts/voice.ts` reads the ElevenLabs key from `ELEVENLABS_API_KEY`, and keeps every clip it ever made in
  `audio/` (12 MB in one private video after revisions; the current script's clips are 1-3 MB).
- The kit loads Google Fonts from `fonts.googleapis.com` at render time (`src/kit/design.tsx`). Remotion also
  fetches remote `<Audio>` and `<OffthreadVideo>` sources in Node, not in the page.
- `scripts/capture/site.ts` writes a viewport PNG and a full-page PNG per page at device scale 2; one real
  full-page PNG is 2.7 MB.
- `videos/getting-started/` keeps its images in `media/`; the skill lets images sit anywhere in `videos/<id>/`.
- `video.json`'s schema allows up to 3840x2160 at 60 fps; every video so far is 1920x1080 at 30 fps.
- `node_modules` is 993 MB.
- The content rules are `make-video`'s `SKILL.md` (29 KB) and the looks library (52 KB). The kit's API, as
  declarations emitted from `src/kit/` and `src/video/` with their doc comments, is 50 KB. The OpenClaw
  example's `Video.tsx` is 9 KB.
- Narration in the private videos on this machine runs 542-2,462 characters per video.
- The repo has no CI (no `.github/`).

## Goals

### 1. The skill splits into content and runtime ops, with one source for the content rules

The content rules stay where they are, in `.claude/skills/make-video/SKILL.md` and `looks/`, and the local skill
keeps working unchanged. The remote agent reads the same text, built into a content guide at the pinned commit
(goal 4), so a kit change and its rules always ship together. The assistant's video skill (its own spec) is a
short driver: fetch the guide, follow it, call the tools.

| `make-video` step (section) | Local | Remote (contract §2.2) |
|---|---|---|
| Understand, sources, `NOTES.md` (1) | Claude | Codex. Public sites through `video_capture`; plain web reads for text-only pages |
| Design, `design.md`, design block (2) | Claude | Codex, unchanged |
| Script, `video.json` (3, 4) | Claude | Codex, unchanged |
| Voice (5) | `pnpm voice <id>` | `video_run op=voice`, in the voice the asker chose at `video_create` |
| Scenes, `Video.tsx`, `index.ts` (6) | Claude | Codex, unchanged |
| `pnpm typecheck`, storyboard (7) | `pnpm typecheck`, `pnpm render <id> --stills-only` | `video_run op=stills`: typecheck, bundle and stills in one op |
| Render and verify (8) | `pnpm render <id>` | `video_run op=render`; Codex looks at the frames the op pulls from the MP4 |
| Hand-off, revisions (9, 10) | Claude | Codex, delivered to the chat |

Local only, not offered remotely in this phase: app walkthroughs (`capture.ts` recipes run arbitrary Playwright
code with the asker's credentials), series (`series:export`, `series:use`), `pnpm compare` (it reads other
videos on the same machine), `pnpm restore`, placeholder narration and `--preview`, `--adopt`, `pnpm studio` and
`pnpm gallery`. The guide's preface (goal 4) says so. Placeholder narration is not needed remotely: Kokoro is
free and ElevenLabs clips are reused per line, so the agent voices the script before it writes scenes.

### 2. One container image, five ops

One container image, built from this repo at a pinned commit (goal 7), serves both of Concierge's functions
(contract §4.1): `<name_prefix>-video-studio` runs `guide`, `capture`, `stills` and `render`;
`<name_prefix>-video-voice` runs `voice`. The handler reads `CONCIERGE_VIDEO_FUNCTION` and refuses another
function's op with `op_not_allowed`. Concierge invokes every op asynchronously (contract §4.2), and reads the
`result.json` the runtime writes to the event's `result` slot. The handler also returns the same document as its
response, which `concierge video check` reads when it invokes `guide` synchronously.

**The event** is contract §4.3: the op, its `op_id` (`guide_<n>` for a guide attempt), the `project_id`, the
project's `voice` provider, the op's `params`, `input` (version-pinned GET URLs of the archive and of the
`research` and `voice` state that exist), `slots` (presigned POSTs: `status`, `result`, `log`, `out`, and `video`
and `captions` for `render`) and `limits`. `limits` is a flat object of integers with the exact keys of contract
§6: `capture_urls`, `archive_bytes`, `archive_unpacked_bytes`, `archive_entries`, `stills_frames`,
`function_timeout_s`, `max_duration_s`, `voice_characters`, `out_bytes`, `log_bytes`, `status_bytes` (not for
`guide`), and `video_bytes` and `captions_bytes` (`render` only). The runtime holds none of these numbers
itself and enforces what the event says. An event that breaks §4.3 (another `contract`, a missing slot or
`limits` key, an unknown op, `render` `params` other than exactly `{ "version": n }`) is `invalid_event`.

**Each op**, what it reads and what it writes to `out` (contract §3.2, §3.3):

- **`guide`**: writes `guide.md`, baked into the image (goal 4), to `out`. No input, no `status`. Under a second.
- **`capture`**: `params.urls` (1 to `capture_urls`). Runs the existing `capture-site` code with Playwright's
  Chromium and merges the new pages into the project's `research` state (`input.research`, when there is one):
  page numbering continues after the pages already there, a URL captured again replaces its own files, and
  `brand.json` with its `brand/` files comes from the first capture that wrote one. Remotely, full-page
  screenshots are stored as JPEG (`<nn>-<slug>-full.jpg`, quality 85) rather than PNG, so a few merged captures
  stay inside `out_bytes`; viewport screenshots stay PNG. `out` is the merged `research.tar.gz` (the
  `research/` folder). Facts `{ pages, failed }`. Some pages failing still succeeds with `failed` > 0; none
  captured fails `capture_failed` (contract §7). A merge that would pass `out_bytes` fails `limit_exceeded`
  before anything is written.
- **`voice`**: reads only `video.json` from the archive, and the `voice` state when there is one. `video.json`'s
  `voice.provider` must be the event's `voice`, and a Kokoro voice must be one of the English voices baked into
  the image (`a*` or `b*`, the only languages its phonemizer speaks); either fails `invalid_project`. Runs the
  existing voice code: a clip is reused when its text and voice match one in the state, so a revision voices only
  changed lines and only those spend ElevenLabs credits. `out` is the new `voice.tar.gz`: `voice.json` and the
  clips and timings of the current script only, so the state stays at a few MB. Facts
  `{ clips, cached, characters, seconds }`: scenes voiced, clips reused, characters sent to the voice engine in
  this op, and total narration seconds. Total narration over `voice_characters` fails `limit_exceeded` before
  anything is voiced. The `log` carries the lines `pnpm voice` prints (status, duration,
  `timing: exact|estimated`, each pause cut), so the agent reads the timing without unpacking the state.
- **`stills`**: the archive, `research` and `voice`. Checks, typechecks and bundles (goal 3), then renders the
  stills at half size (960x540) and the contact sheet. Frames are `params.frames` at the project's fps; a frame
  past the video's last fails `invalid_project`, naming it. Without `params.frames` the runtime takes the local
  defaults (60% into each scene, plus the last frame), thinned evenly to `stills_frames` when the video has more
  scenes, so the agent never gets `limit_exceeded` for frames it did not ask for. `out` is a tar of
  `f<frame>.jpg` per still, `contact.jpg` and `stills.json` (each frame with its scene id and second). Facts
  `{ frames }`. This is the agent's compiler: a failure comes back as data (goal 3).
- **`render`**: the archive, `research` and `voice`, and `params.version`, the render's number, which Concierge
  counts (contract §4.3). Its files are named `<video.json id>-v<n>`, as locally. Runs the same checks, then
  renders the MP4 with the existing settings (H.264/AAC, JPEG 92, -16 LUFS) and the existing QA. The MP4 goes to
  `video`, the SRT to `captions`, and `out` holds the manifest (goal 5), the `.md` script, the archive's
  `NOTES.md`, the contact sheet and six frames pulled from the MP4 at evenly spaced moments, so the agent can do
  the local "look at frames from the rendered file" step without downloading the video. Facts
  `{ width, height, fps, duration_s, version }`, with `version` the event's n.

**Inputs that exist must load.** A key absent from `input` is state that does not exist yet (contract §7). A key
present that cannot be read fails the op: `url_expired` when S3 says it has expired, `internal` for any other
failed download or an archive that will not unpack. It is never treated as absent, which would make `voice` buy
every clip again or `capture` drop the pages before it. `stills` and `render` with no `input.voice` fail
`invalid_project` ("call voice first") before the typecheck, which would otherwise report the missing
`voice.json` as a `compile_error`.

**What every op writes** (contract §4.4): `status.json` (`{ phase, percent }`, within `status_bytes`) as it goes,
for `render` every 10%, the local `render N%` lines; `log`, the op's own log for the agent, kept within
`log_bytes` by keeping its head and tail around a line that says how many bytes were cut; the outputs; and
`result.json` **last**, after every output, naming each slot written with its exact bytes and sha256, with the
op's facts when `ok` is `true`, and `{}` facts and a `failure` when it is `false`. `runtime.commit` is the image's
`VIDEO_STUDIO_COMMIT`. A failed op writes at least `log` and `result`. The runtime writes only to its event's
slots: Lambda can deliver an async event twice, and a duplicate run writes the same keys again, which changes
nothing a link serves (contract §5.2 pins each link to the version Concierge recorded).

**Failure kinds.** The runtime reports the sixteen kinds in the first fifteen rows of contract §2.5
(`invalid_event` and `op_not_allowed` share a row). `diagnostics` follow contract §4.4: at most 30, each
`{ file?, line?, col?, code?, message }`, with `message` at most 500 printable characters, paths relative to the
project archive. The runtime scrubs every diagnostic of URLs (Playwright's errors and some compiler messages quote
them), absolute paths and anything from the environment before it writes it.

| Kind | The runtime reports it when | `diagnostics` |
|---|---|---|
| `invalid_project` | the archive breaks contract §3.1 (goal 3), `video.json` fails its schema, names another voice provider, a Kokoro voice that is not baked in, or a size or fps other than 1920x1080 at 30; no `voice` state for `stills` or `render`, or one that does not match `video.json` (call `voice` again); a `params.frames` past the last frame; the design check fails | the archive path or the schema path (`video.json`, `scenes[2].narration`) and the existing message |
| `guide_mismatch` | `.studio-commit` is not the image's commit | both commits |
| `too_long` | the timeline runs over `max_duration_s` | its length and the limit |
| `compile_error` | `tsc --noEmit` over the project fails | `file`, `line`, `col`, `code` (`TS2322`), the message's first line |
| `bundle_error` | webpack fails, including the import guard (below) | the file and line webpack names, and its message |
| `render_error` | the composition throws in Chromium, or the encoder fails | the frame and the message |
| `qa_failed` | the existing ffprobe QA fails | the problems it lists |
| `capture_failed` | no URL could be captured | each URL's host and reason |
| `voice_unavailable` | ElevenLabs refuses the key or the quota, or the key parameter cannot be read | the HTTP status |
| `voice_failed` | Kokoro or ElevenLabs fails otherwise | the cause |
| `url_expired` | S3 answers 403 because an `input` URL or a slot has expired | which one, by name (`input.voice`, `slots.out`) |
| `limit_exceeded` | an event limit other than duration: URLs, frames, narration characters, an archive size or entry count, an output larger than its slot | the limit's key, the value and the limit |
| `timeout` | the op is still working 30 s before its time limit | the phase it reached |
| `invalid_event`, `op_not_allowed` | the event breaks contract §4.3; the op belongs to the other function | the field |
| `internal` | anything else | none |

`url_expired` is told apart by S3's own answer: a 403 whose error message says the request or the POST policy has
expired. Any other 403 is `internal`. When the `result` slot itself has expired nothing can be written, and
Concierge reports `no_result`.

The 1920x1080 at 30 fps rule is the runtime's, not a contract limit: goal 6's timings, and so `max_duration_s`,
hold only at that size and rate, and a 4K or 60 fps video would spend the whole timeout and fail. The guide's
preface states it.

**Time.** The handler takes its deadline from the Lambda context. With 30 s left it stops the op, writes `log`
and a `timeout` result. With `function_timeout_s` 1,800 and `max_duration_s` 180, a 3-minute video renders inside
the limit (goal 6).

**The process model.** The Lambda handler is a small loop on the Lambda Runtime API in plain Node. It stays warm
but never touches a project:

1. It downloads the op's inputs from the event's URLs into a fresh work folder, `/tmp/op-<random>/`, laid out like
   the repo so the existing script code runs with its relative paths: `src/` copied from the image (under 1 MB),
   `node_modules` a symlink to the image's, `videos/<id>/` the unpacked archive with the unpacked `research` and
   `voice` state, and `out/<id>/`.
2. It starts a child Node process for the op, with the op's name, its params and limits, and the work folder over
   IPC (never in argv or the environment), with `TMPDIR` and `HOME` set to the work folder, so the Remotion
   bundle, the renderer's downloads and the browser profiles all land there. The child gets no URL, no request id
   and no Lambda context. Its stdout and stderr, and those of everything it starts (Remotion, Chromium's console,
   ffmpeg, the scripts' own lines), go to the op's log.
3. When the child is done or the deadline nears, the handler kills every process in the sandbox except itself and
   its ancestors (a detached process from one op could otherwise watch the next), uploads the outputs and the log
   through the slots, writes `result.json`, removes everything under `/tmp`, and only then asks the Runtime API
   for the next op.

The image is read-only, so the bundle runs with webpack caching off (`enableCaching: false`; otherwise it writes
into `node_modules/.cache`), Playwright finds its browser through `PLAYWRIGHT_BROWSERS_PATH` (not under `HOME`),
and the Kokoro cache is read from the image.

**The credential boundary.** The agent's code is written by an agent that has read arbitrary websites, so the
runtime treats it as hostile (contract §4.5, wall 1), and one caller's code must never reach another caller's
project. Keeping it out of the handler's Node process is not enough on its own: a probe on this repo showed why.

- The local render `import()`s every `videos/<id>/index.ts` (`scripts/videos.ts`), which runs `Video.tsx` in
  Node. The runtime does not: it builds the timeline from `video.json` and `voice.json` itself (`videoSchema`,
  `voiceManifestSchema`, `buildTimeline`: what `defineVideo` does, without the component), and renders only the
  composition whose id is `video.json`'s `id`.
- `tsc` never runs the code it checks, and the runtime uses its own `tsconfig.json` (the archive cannot carry
  one). Diagnostics are returned only for files in the project.
- **webpack, though, runs in Node and reads whatever an import names.** Remotion's webpack config turns any file
  whose path ends in `.png` into an emitted asset (`@remotion/bundler/dist/shared-bundler-config.js:119-120`),
  and webpack's match-resource syntax lets an import choose that path. With a probe `videos/zz-probe/index.ts`
  holding `import url from "./leak.png!=!/proc/self/environ"`, `bundle()` (the same call as `scripts/bundle.ts`)
  succeeded and wrote the bundling process's environment, marker variable included, into
  `out/3bcab9b5c66a5511.png`, which the page can fetch and send anywhere. A Lambda's role credentials are in
  that environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`). An inline loader
  (`!!<path to a loader>!<file>`) and a `file:` URL (webpack 5 resolves those itself) read files the same way,
  and an inline loader that names a file from the archive would run the agent's own code in Node. Stripping the
  variables from a child process does not help: every process in the sandbox runs as one user, so
  `/proc/<parent pid>/environ` is readable too.
- **The renderer also fetches in Node.** Remotion downloads remote `<Audio>` and `<OffthreadVideo>` sources, and
  writes `data:` URLs to disk, in the Node process, then ffmpeg reads them. A project can therefore make Node
  send a GET to any address, the Lambda Runtime API on `127.0.0.1:9001` included, and feed hostile media to
  ffmpeg outside the browser.

So the boundary is not "the credentials are unreachable" but "nothing in reach is worth anything beyond this op":

1. **Presigned URLs only, held by the parent** (contract §4.5, wall 3). Neither function's role has any S3 or KMS
   permission. Every read and write is a URL from the event, scoped by Concierge to this project and this op:
   GETs pinned to object versions, writes as presigned POSTs for one exact key with a size limit S3 enforces. The
   handler does all S3 with plain HTTP through those URLs, never through the AWS SDK, and the child never sees
   them.
2. **Roles that are worth nothing.** The studio role may write its own logs and nothing else; the voice role may
   also read the one ElevenLabs parameter, and the voice function never runs project code (wall 2: it reads
   `video.json` through the schema and sends its narration text to the voice). The credentials Lambda puts in
   the environment can then do nothing a leak would matter for.
3. **No project code in Node, enforced by webpack itself** (wall 1). The runtime passes `bundle()` a
   `webpackOverride` with a plugin on webpack's module factory. For every request whose issuer is in
   `videos/<id>/`, it fails the bundle (`bundle_error`) on an inline loader or match resource (`!`), a query, a
   scheme (`file:`, `data:`, `http:`), an absolute path, or a context module. After resolution, it fails any
   resource whose real path is outside the work folder's `videos/<id>/` and `src/` and the image's
   `node_modules`. Remotion's own entries, which are absolute `require.resolve` paths, are not issued from
   `videos/<id>/`, so they pass. webpack has already parsed every import form (static, dynamic, `require`,
   `new URL(..., import.meta.url)`) by then, so there is no source-text check to slip past.
4. **Nothing survives an op** (wall 4): the process model above. One op's child, and anything it started, is
   dead and `/tmp` is empty before the next op's event is fetched.
5. **The Runtime API cannot be turned on another op.** The handler fetches the next event only after step 3
   above, and the child has no request id, so it cannot answer for the op. That a GET to `/next` from the child
   or the page while an op is in flight gets no other op's event is what the Runtime API's one-invocation-at-a-time
   model implies, but AWS does not document it: the smoke test checks it in the emulator and the deploy test on
   Lambda, and if it fails the runtime is not shipped until the PM has ruled on a fix.

With 1 to 5, a bypass of 3 or a Chromium or ffmpeg exploit reaches this op's own files only: the caller's own
project, already in the work folder. Other callers' projects, the ElevenLabs key and the rest of the account
stay out of reach (contract §4.5: "a role credential that project code obtains reaches nothing").

**Logging** (wall 5). The child's output goes to the op's `log`, never to CloudWatch. The handler writes one line
per op to CloudWatch: the op, the op id, the outcome kind and timings. It never logs the event, a URL, a field
value or project content.

**The ElevenLabs key.** For an ElevenLabs project the voice handler reads the key from SSM, from the parameter
named in `CONCIERGE_VIDEO_ELEVENLABS_PARAM`, and passes it to the child over IPC. The voice code's function takes
the key as a parameter (the `pnpm voice` command line passes `ELEVENLABS_API_KEY` to it), so in the runtime the
key is never in an environment variable, the event, a log, a file or S3 (contract §4.1), and the voice child runs
no project code. An unset parameter name or a parameter that cannot be read is `voice_unavailable`.

### 3. The project archive, and how errors come back

The agent uploads its project as `project.tar.gz` to the slot `video_create` or `video_upload` gives it (contract
§2.2, §3.1). The runtime reads it from `input.archive`. Its root is the project's folder, `videos/<id>/` locally:

```text
video.json            required
index.ts              required by stills and render, as the guide shows (imports ./Video, ./video.json, ./voice.json)
Video.tsx             required by stills and render
.studio-commit        required: the commit named at the top of the guide
design.md, NOTES.md   optional
components/*.ts(x)    optional, imported by Video.tsx as ./components/...
assets/**             optional: font files (.woff2 .woff .ttf .otf) and images (.png .jpg .jpeg .webp .svg .gif),
                      such as a logo from the asker, a texture, a user's screenshot
```

The runtime refuses anything else with `invalid_project`, naming the path:

- regular files and folders only: no link, device or FIFO; relative paths of `[A-Za-z0-9._/-]`, no `..`
  segment, no leading `/`;
- `archive_entries` and `archive_unpacked_bytes`, checked while unpacking, so an archive that would pass them is
  never written out in full (`limit_exceeded`);
- no `voice.json`, `audio/` or `research/`: those are the project's state, which the runtime takes from `input`.
  A scene uses a captured screenshot as `staticFile("<id>/research/01-home.png")`, as locally. Every other image
  goes in `assets/`, which is stricter than the local skill (images anywhere); the guide's preface says so.

`voice` reads only `video.json`, so the agent can voice the script before it writes any scene.

**Checks, cheapest first;** the first failure ends the op: the archive rules (`invalid_project`,
`limit_exceeded`), `.studio-commit` (`guide_mismatch`), `video.json`'s schema, voice, size and fps
(`invalid_project`), the `voice` state against `video.json` (`invalid_project`), the length (`too_long`),
`params.frames` (`limit_exceeded`, `invalid_project`), `tsc --noEmit` over the project with the image's full
`node_modules` (`compile_error`), the existing design check (`invalid_project`), webpack (`bundle_error`), then
the frames (`render_error`). The box has no typecheck, so `stills` is where every compile error surfaces;
`render` repeats the checks, so a project changed after its stills cannot reach Chromium unchecked. A typecheck
takes seconds and a bundle about half a minute, so an iteration that fails to compile costs well under a minute.

### 4. The content guide

`guide.md` is one Markdown file built from this repo at the image's commit and baked into the image; the `guide`
op writes it to `out` (contract §4.6) and `video_guide` hands the agent its URL. It holds, in order:

1. A header naming the commit (the value for `.studio-commit`) and the contract (`concierge-video/1`), and a
   table of contents.
2. **Remote preface**, from a tracked `runtime/guide-preface.md` (about 5 KB): the table in goal 1 with the
   contract's tools; the local-only sections to skip; the archive layout and rules from goal 3, with images only
   in `assets/`; that captured full-page screenshots are `-full.jpg`; that videos are 1920x1080 at 30 fps; that
   `stills` is the typecheck and how to read its `diagnostics`; the limits `video_guide` returns; and that the
   voice is fixed when the project is created, with Kokoro's English voices only.
3. **`make-video`'s `SKILL.md`**, verbatim (29 KB).
4. **The kit API**: the declarations `tsc --emitDeclarationOnly` writes for `src/kit/` and `src/video/`, with
   their doc comments, one section per module (50 KB). Generated, so it cannot drift from the code.
5. **One mechanics example**: `videos/openclaw/index.ts` and `Video.tsx` (9 KB), which `SKILL.md` points to for
   wiring audio, timing scenes and tying an animation to a word.
6. **The looks library**: `looks/README.md` and every look, verbatim (52 KB).

About 145 KB, roughly 36,000 tokens. Read in full, parts 1-5 are about 93 KB; of the looks the agent reads the
README and the entries it considers, as the local skill does. The image build fails if the guide passes 160 KiB
(contract §4.6), so growth is a decision, not an accident. `pnpm runtime:guide` builds it alone, for reading or
review.

### 5. The render manifest

`render`'s `out` holds `manifest.json`, which Concierge never reads (contract §4.4); it is for the agent's
hand-off:

```json
{
  "videoId": "acme-onboarding",
  "version": 3,
  "name": "acme-onboarding-v3",
  "durationSeconds": 94.2,
  "width": 1920,
  "height": 1080,
  "fps": 30,
  "video": { "bytes": 14203381, "sha256": "…" },
  "captions": { "bytes": 3120, "sha256": "…" },
  "files": {
    "script": "acme-onboarding-v3.md",
    "notes": "NOTES.md",
    "contact": "contact.jpg",
    "frames": [{ "file": "frames/12.4s.jpg", "seconds": 12.4 }]
  },
  "voice": { "provider": "kokoro", "label": "kokoro af_heart" },
  "look": "blueprint",
  "warnings": ["pause after \"Locked out?\" in reset: no word timings; cut at the longest silence near the estimate"],
  "qa": "passed",
  "studioCommit": "<40 hex>",
  "renderSeconds": 612
}
```

- `version` is the event's `params.version` (the runtime sees no earlier render; Concierge counts them), and
  `name` is `<video.json id>-v<version>`. Renders never overwrite: each render op writes its own keys (contract
  §5.1).
- `voice.label` comes from the timeline, as the local `pnpm render` prints it.
- `look` is the design block's `look`, or `null` without one.
- The assumptions are the agent's own `NOTES.md`, copied from the archive into `out` as it is (`files.notes`,
  `null` without one). No schema change.
- `warnings` are the runtime's own: the pause notes and design notes the local render prints.
- `video.bytes` is also in the `video` link's answer, which delivery uses to choose between sending the file and
  posting the link.

### 6. Rendering: one container Lambda running `renderMedia`, x86_64

**Decision:** the studio function runs the existing `bundle()` and `renderMedia()` itself, in one invocation, on
x86_64, with 10,240 MB (6 vCPU), a 1,800 s timeout and 10,240 MB of `/tmp` (contract §4.1). Not Remotion Lambda.

**Measured here.** The OpenClaw example (62.6 s, neon 3D, the heaviest look the examples have) rendered with
`taskset -c 0-5` on this machine's AMD EPYC (Rome) cores, which were also running other sessions (load 3.6), at
Remotion's default concurrency: 199 s from the start of `renderMedia` to QA passed, 244 s for the whole
`pnpm render` with bundling and seven stills. That is 3.2 minutes per minute of video on 6 cores.

**What that gives a 3-minute video on Lambda.** 180 s at 3.2 minutes per minute is about 9.5 minutes of render,
plus about a minute of typecheck, bundle and transfers, and a cold start of the 2.5 GB image (not measured; tens
of seconds). A Lambda vCPU may be slower than a core here; at 1.4 times slower the render is about 13.5 minutes.
Both fit the 1,800 s timeout with room. The Lambda developer guide gives that maximum: "up to a maximum value of
1,800 seconds (30 minutes)" (<https://docs.aws.amazon.com/lambda/latest/dg/configuration-timeout.html>), raised
from 900 s on 2026-11-19
(<https://aws.amazon.com/blogs/compute/announcing-30-minute-timeout-for-on-demand-aws-lambda-event-functions/>).
Remotion's `concurrency` is set explicitly to the vCPU count, measured by the builder, because its default is half
the CPUs (3 on 6 vCPU).

**A deployment held to 900 s** (an old Terraform provider, say) cannot fit the slower case, so Concierge sends
`max_duration_s` 120 with `function_timeout_s` 900 (contract §4.1, §6): 120 s at 4.5 minutes per minute is
9 minutes of render, plus about a minute of checks and bundle, inside 900 s with room. The runtime only enforces
what the event says. Splitting a render across invocations is chunked rendering, Remotion Lambda's job (below),
not something to rebuild here.

**Why not Remotion Lambda.** Its speed (a chunked render of a 3-minute video in a minute or two) is real, but:

- Remotion Lambda functions are arm64 zip functions built from Remotion's layers, at most 250 MB unzipped, with
  no container images and no code of our own. Kokoro (611 MB), Playwright and the typecheck cannot live there,
  so it would not replace the container: it would be a second system beside it, with its own deploy
  (`deploySite`, `deployFunction`), versions to keep in step with `remotion` and an S3 site per video, which its
  FAQ discourages, to clean up with `deleteSite`. Its functions also read and write S3 with their own role,
  which wall 3 rules out.
- It fans a render out over tens of concurrent Lambdas. Each instance is its own, usually new, AWS account,
  and AWS gives new accounts reduced concurrency quotas; one container render needs one execution.
- Its functions cap at 900 s; the container gets 1,800 s.
- The time it saves is not needed: the container renders a 3-minute video in about 10-14 minutes, inside the
  Lambda limit and inside the agent's 45 minutes (see the budget below).

**x86_64, not arm64.** The render speed above was measured on x86_64, with the same Remotion compositor
(`@remotion/compositor-linux-x64-gnu`) and SwiftShader the image will use; nobody has measured SwiftShader on
Graviton for these scenes, and Remotion publishes no WebGL timings for it. arm64 would save about 20% of a render
that costs about $0.10 (10 GB for 10 minutes at x86 prices). Moving to arm64 later is a platform flag in the build
and a Terraform value, after one benchmark.

### 7. The image and how it is built

- **Build** (contract §4.7): Concierge builds from a `git archive` of the pinned commit, never a working tree,
  with `docker buildx build --platform linux/amd64 --build-arg VIDEO_STUDIO_COMMIT=<40 hex> -f runtime/Dockerfile .`
  at the archive's root. The Dockerfile therefore runs no `git`: the commit comes from the build argument, which
  the image keeps as `VIDEO_STUDIO_COMMIT` and writes into the guide's header. Concierge pushes the image to the
  instance's ECR repository with the commit as its tag and points both functions at its digest.
- **Base:** `node:24-bookworm-slim`. Debian, because Remotion's Docker guide and `playwright install-deps` both
  document their Linux packages for Debian, not Amazon Linux 2023. The handler talks to the Lambda Runtime API
  over HTTP itself, a short loop in plain Node, so the image needs no native runtime-interface client.
- **Contents:** the archive with `pnpm install --frozen-lockfile`; Remotion's Chrome Headless Shell
  (`remotion browser ensure`; Remotion's renderer already passes `--disable-dev-shm-usage`, which Lambda needs);
  Playwright's Chromium for `capture`, installed to and found through `PLAYWRIGHT_BROWSERS_PATH`, launched with
  the same flag; ffmpeg and ffprobe from Debian (the voice and render code call them on `PATH`); a colour-emoji
  font and a fallback font (without a font, text renders invisibly and nothing errors); the Kokoro engine, model
  and the English voice files in `/opt/kokoro`, with `KOKORO_CACHE_DIR=/opt/kokoro`, fetched at build time by the
  existing code with its SHA-256 checks, so a voice never downloads anything at run time; and `guide.md`, which
  the build makes and checks against 160 KiB.
- **Size:** about 2.5 GB (node_modules 1 GB, Kokoro 0.6 GB, two Chromium builds, ffmpeg, base), under Lambda's
  10 GB image limit.
- **Code:** the handler, the op runner and the guide builder live in `scripts/runtime/`; the Dockerfile and the
  guide preface in `runtime/`. The ops call the same code as the pnpm scripts: `render.ts`, `voice.ts` and
  `capture/site.ts` move their bodies into exported functions, and their command lines call those, with the
  same arguments, output and exit codes. The runtime's own dependencies (the SSM client, and the S3 client the
  smoke test uses to mint its URLs) are pinned in `runtime/package.json` with their own lockfile and installed
  only in the Dockerfile, as `scripts/kokoro-engine/` is installed only on first use. The root `package.json`
  and a local `pnpm install` do not change.
- **Local check:** `pnpm runtime:build` runs the contract's build on a `git archive` of `HEAD`, then the smoke
  test (Done means) against the image in the Lambda runtime interface emulator. It is the builder's tool, not
  Concierge's build.

### 8. The local workflow stays as it is

- `make-video`'s `SKILL.md`, the looks, the pnpm scripts, their arguments and output, `videos/`, `out/`,
  `series/`, the render settings and the root dependencies do not change. The refactor in goal 7 is internal to
  the scripts. The remote JPEG full-page screenshot (goal 2) is an option of the capture function that only the
  runtime sets.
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
| Total | | about 30-42 min, inside the agent's 45 |

The render is the one step the agent cannot shorten, so the guide's preface tells it to fix things in the
`stills` rounds, not after the render. The skill's default length (45-120 s) halves the render time; the
duration limit is a ceiling, not a target.

## Non-goals

- The Concierge module, its tools, Terraform, budgets and modes, and the assistant's video skill, its background
  task and delivery: each has its own spec.
- App walkthroughs, series, compare, restore and placeholder narration on the remote path.
- A brief-to-MP4 command without an agent.
- Changing what a video looks or sounds like, or the render settings.
- Remotion licensing: the owner checked it.

## Anti-goals (a failure even if it works)

- Anything heavy on the assistant box: Chromium, Kokoro, a bundle, `node_modules` or a typecheck.
- The ElevenLabs key in an event, an environment variable, a log, a file, S3 or the studio function.
- Project code evaluated by Node, or anything within its reach (a credential, a URL, a file, a process) that
  belongs to another op.
- A failed op that reads like one with nothing to report: zero pages with no `failed` count, a compile error
  reported as a render error, an expired URL reported as `internal`, an unreadable state read as absent.
- Project content, a URL or the event in CloudWatch, or a URL or secret in `diagnostics`.
- A second copy of the content rules that drifts from `SKILL.md` or from the kit.
- Any change to the local workflow or `pnpm install` that a user of this public repo would notice.

## Constraints

- The contract `concierge-video/1` (concierge `55ab288f`, sha256 `f1f9848e…1107ea8`). A change to it goes through
  the PM (contract, Status).
- This repo's `CLAUDE.md`: no video other than the two public examples is committed, renders never overwrite,
  no keys in files, `pnpm typecheck` before rendering. The runtime, the guide and the docs name no client, brand
  or private video.
- The repo is public: the runtime code and Dockerfile are generic. Everything instance-specific comes from the
  event and the environment Concierge sets.
- Remotion `4.0.534`, and every new dependency pinned to an exact version.
- Lambda: 1,800 s (or 900 s, as the event says), 10,240 MB of memory (6 vCPU), 10,240 MB of `/tmp`, 10 GB images,
  1,024 processes and threads.
- The agent's background task stops at 45 minutes.

## Done means

- `pnpm typecheck` and `pnpm test` pass. The pnpm scripts give the same output as on `main`, stills of `openclaw`
  and `getting-started` match `main` at the sampled frames, and the root `package.json` and lockfile are
  unchanged.
- The contract's build command produces the image from a `git archive`; `guide.md` in it names the same commit
  and is under 160 KiB.
- In the runtime interface emulator, with a scratch bucket and URLs the smoke test mints as Concierge would, the
  smoke test passes, and every `result.json` matches contract §4.4 exactly (`facts` `{}` on every failure). Its
  `getting-started` is a copy of the tracked example with `media/` moved to `assets/`, as the archive rules want.
  - `guide` writes the guide, whose commit matches `runtime.commit`, and returns the same result as its response;
  - `capture` of one public page succeeds with `pages` 1; a second capture merges into its state; a capture of
    only unreachable URLs fails `capture_failed`, with no URL in its diagnostics;
  - `voice` of `getting-started` with Kokoro succeeds with every scene `timing: exact` in the log; a second run
    reports every clip cached; a `video.json` naming ElevenLabs in a Kokoro project, or a non-English Kokoro
    voice, fails `invalid_project`; an ElevenLabs project with no key parameter fails `voice_unavailable`;
  - `stills` and `render` of `getting-started` succeed, and the MP4 passes QA; `stills` of a 9-scene project
    with `stills_frames` 5 returns 5 frames;
  - `stills` fails `invalid_project` for an archive with a link, a project with no `voice` state, one at 60 fps,
    and a frame past the end; `compile_error` for a type error, with the file, line and code; `too_long` over
    `max_duration_s`; `guide_mismatch` for another commit; `limit_exceeded` for more frames than
    `stills_frames`; a `render` without `params.version`, or an event missing a `limits` key, fails
    `invalid_event`;
  - `stills` of projects that import `./leak.png!=!/proc/self/environ`, use an inline loader, import
    `file:///proc/self/environ`, import an absolute path or use ``import(`../../${x}`)`` each fail
    `bundle_error`, and no output or diagnostic contains the environment;
  - a project whose page and whose `<Audio>` source GET `http://127.0.0.1:9001/2018-06-01/runtime/invocation/next`
    during the op neither receives another event nor ends the op early, in the emulator and again on Lambda;
  - an op with a `research` input that will not download fails `url_expired` or `internal`, not as if it were
    absent; an op whose `out` slot has expired fails `url_expired` naming `slots.out`; an op on the wrong
    function fails `op_not_allowed`;
  - an op that starts a detached process leaves nothing running when the next op starts, and `/tmp` is empty
    between ops;
  - the handler makes no S3 call but through the event's URLs, and nothing it writes to CloudWatch contains a URL
    or project content.
- Deployed by Concierge's Terraform to a test account, a 3-minute neon-3D test video renders in under 15 minutes,
  measured, with the manifest matching the file.
- The global `video` skill still makes a video on this machine, end to end.

## Left to the builder

- Handler internals, the HTTP code for the URLs, and how the script bodies become functions.
- Remotion's `concurrency` on 6 vCPU, measured.
- The fonts in the image, as long as the examples' stills match local ones.
- The `phase` names in `status.json`.

## Calls made by the PM, not the user

- The owner's split (content on the assistant, runtime on Lambda, Concierge owns the module) and its decisions
  (budgets, the asker picks the voice, Kokoro the default, no licence gate) are taken as given.
- From the assistant side's constraints, ruled by the PM: the project arrives as one archive through a presigned
  upload; the runtime ships the content guide at its pinned commit and a tool returns a URL for it; the box has
  no typecheck, so `stills` typechecks and returns errors as data; every op is asynchronous and polled.
- After the probe in goal 2: the runtime's roles hold no S3 or KMS rights and every S3 access is a presigned URL in
  the event (contract §4.5); the webpack guard and one fresh process per op stay as depth.
- `function_timeout_s` 1,800 with `max_duration_s` 180, or 900 with 120, sent as data in the event.
- The render's version is numbered by Concierge and sent as `params.version`.
