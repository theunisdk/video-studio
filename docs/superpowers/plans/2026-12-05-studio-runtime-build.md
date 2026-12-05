# Studio runtime build: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the studio runtime of the merged spec: one Lambda container image from this repo that runs the
ops `capture`, `voice`, `stills` and `render` on a project, writes contract §4.4 results through presigned URLs, and
carries the content guide at `/opt/video-studio/guide.md`.

**Architecture:** The pnpm scripts' bodies move into exported functions that the CLIs and the runtime both call. A
plain-Node handler in `runtime/` polls the Lambda Runtime API, downloads an op's inputs into `/tmp/op-<random>/`
(laid out like the repo), forks one child process per op that runs our code over IPC, then sweeps every process,
uploads outputs and `result.json` through the event's slots, and wipes `/tmp` before it asks for the next event.

**Tech Stack:** Node 24, tsx, TypeScript 7.0.2 (`tsc`), Remotion 4.0.534, Playwright 1.61.1, zod 4, node-tar,
`@aws-sdk/client-ssm`; Docker buildx, the AWS Lambda runtime interface emulator (RIE) and MinIO for the smoke test.

**Spec:** `docs/superpowers/specs/2026-12-05-studio-runtime-design.md` (goals 1–8, Done means). Contract
`concierge-video/1`: `git -C ~/dev/private/concierge show origin/main:docs/superpowers/specs/2026-12-05-concierge-video-contract.md`
(sha256 `c988ac5e…9514250`). Read §2.5, §3.1–§3.3, §4.1–§4.7 and §6 of the contract before any task in `runtime/`.

## Global Constraints

- **Never run the handler, the process sweep or the `/tmp` wipe on this machine.** They kill every process but their
  own ancestors and empty `/tmp`; on a dev box that ends every tmux session. They run only inside the Docker
  container of the smoke test. The handler's `main` refuses to start without `AWS_LAMBDA_RUNTIME_API`.
- No AWS writes, no image push, no real bucket. The smoke test uses MinIO in Docker and URLs it mints.
- Root `package.json`, `pnpm-lock.yaml` and `tsconfig.json` do not change. `pnpm typecheck` and `pnpm test` pass after
  every task that touches the root.
- The pnpm scripts keep their arguments, output lines and exit codes byte for byte (spec goal 8).
- Every new dependency is pinned to an exact version (`pnpm --dir runtime add -E`). Remotion stays `4.0.534`.
- No client, brand or private video named anywhere. No key or password in a file.
- Lean: build what the spec says. No option, flag, retry or check the spec does not ask for. Comments match the
  surrounding density (one-liners or none).
- Only `runtime/` and the refactored `scripts/` files and `src/video/registry.ts` change, plus this plan.
- Commit after each task, message in Conventional Commits, ending with the session's `Claude-Session:` line.

## Review Focus

1. A project archive with a long path (over 100 chars, GNU/pax header) or a directory entry for an allowed folder:
   accepted, unpacked to the same layout. Test in Task 4.
2. An `input` key present whose download fails (404, 403 not expired, a connection error): `internal`; a 403 whose
   body says the request or policy expired: `url_expired`; never treated as absent. Test in Task 4 (http) and smoke.
3. The child crashes or exits without a `done` message (OOM, an uncaught throw in Remotion): the op fails `internal`
   with the log uploaded, and the next op still runs. Test in smoke (Task 9) by an op whose child is killed.
4. A diagnostic message carrying a URL, the work folder's absolute path or a control character: scrubbed to
   project-relative text, at most 500 chars, at most 30 items. Test in Task 3.
5. A log longer than `log_bytes`: head and tail kept around one line naming the bytes cut, total within the limit.
   Test in Task 3.

---

## File structure

| File | Responsibility |
|---|---|
| `src/video/registry.ts` | add `VideoInfo` and `videoInfo(spec, voice)`; `defineVideo` uses it |
| `scripts/bundle.ts` | `bundleForRender(options?)` passes `webpackOverride` and `enableCaching` through |
| `scripts/render-lib.ts` (new) | stills, MP4 + loudness + QA, `.srt`/`.md` writers, shared by `render.ts` and the runtime |
| `scripts/render.ts` | CLI only: args, versions, snapshots; calls `render-lib.ts` |
| `scripts/voice-lib.ts` (new) | `voiceVideo()`: the body of `voice.ts`, key as a parameter |
| `scripts/voice.ts` | CLI only |
| `scripts/capture/site-lib.ts` (new) | `captureSite()`: the body of `site.ts` |
| `scripts/capture/site.ts` | CLI only |
| `scripts/capture/harness.ts` | Chromium launched with `--disable-dev-shm-usage` |
| `scripts/design-check.ts` | takes `VideoInfo` |
| `scripts/kokoro.ts` | export `kokoroPrefetch(voices)` for the image build |
| `runtime/package.json`, `pnpm-lock.yaml`, `tsconfig.json` | the runtime's own package |
| `runtime/project.tsconfig.json` | the tsconfig the typecheck of a project uses |
| `runtime/guide-preface.md` | the guide's remote preface |
| `runtime/src/failure.ts` | `OpFailure`, the failure kinds, diagnostics scrubbing |
| `runtime/src/event.ts` | the §4.3 event schema and `parseEvent` |
| `runtime/src/http.ts` | GET to file and presigned POST, with expired-403 detection |
| `runtime/src/archive.ts` | safe unpack with the §3.1 rules, pack |
| `runtime/src/log.ts` | `capLog` |
| `runtime/src/sandbox.ts` | `sweepProcesses`, `wipeTmp` |
| `runtime/src/handler.ts` | Runtime API loop, `runOp`, `result.json` |
| `runtime/src/child.ts` | child entry: dispatches an op |
| `runtime/src/ops/project.ts` | shared project checks (commit, schema, voice state, length, typecheck, design) |
| `runtime/src/ops/{capture,voice,stills,render}.ts` | one op each |
| `runtime/src/bang-guard.ts` | the `!` rule as a `webpackOverride` |
| `runtime/src/guide.ts` | builds `guide.md`, fails over 160 KiB |
| `runtime/src/prefetch-kokoro.ts` | image build: engine, model, English voices into `/opt/kokoro` |
| `runtime/Dockerfile`, `runtime/build.sh` | the image; `pnpm --dir runtime build` |
| `runtime/test/*.test.ts` | unit tests (`pnpm --dir runtime test`) |
| `runtime/smoke/smoke.test.ts`, `runtime/smoke/fixtures/tiny/` | emulator smoke test |

---

### Task 1: Script bodies into exported functions (root refactor)

**Files:**
- Modify: `src/video/registry.ts`, `scripts/bundle.ts`, `scripts/render.ts`, `scripts/voice.ts`,
  `scripts/capture/site.ts`, `scripts/capture/harness.ts:54`, `scripts/design-check.ts`, `scripts/kokoro.ts`
- Create: `scripts/render-lib.ts`, `scripts/voice-lib.ts`, `scripts/capture/site-lib.ts`, `scripts/render-lib.test.ts`

**Interfaces (Produces):**
- `registry.ts`: `export type VideoInfo = Omit<VideoEntry, "Component">`; `export const videoInfo = (specJson: unknown, voiceJson: unknown, variant?: string): VideoInfo`. `defineVideo` = `{ ...videoInfo(...), Component }`.
- `design-check.ts`: `checkDesign(video: VideoInfo)`.
- `bundle.ts`: `bundleForRender(options?: { webpackOverride?: WebpackOverrideFn; enableCaching?: boolean }) => Promise<string>`.
- `render-lib.ts`:
  - `defaultStillFrames(timeline: Timeline): number[]` (60% into each scene, plus the last frame).
  - `renderStills(o: { serveUrl: string; composition: VideoConfig; inputProps: Record<string, unknown>; frames: number[]; dir: string }): Promise<string[]>` — writes `f<frame padded to 5>.jpg` (JPEG 85, scale 0.5, `gl: "swangle"`) and `contact.jpg` into `dir` (cleared first), prints `still <path>` and `contact sheet <path>` as today; returns the still paths.
  - `class RenderStepError extends Error { step: "render" | "qa" }` — `render` for `renderMedia` and loudness failures, `qa` for the ffprobe problems.
  - `renderAndCheck(o: { serveUrl; composition; inputProps; info: VideoInfo; outDir: string; output: string; concurrency?: number; onProgress?: (percent: number) => void }): Promise<{ seconds: number; video: { codec, width, height }; audio: { codec } }>` — renderMedia (H.264/AAC, JPEG 92) to `render.raw.mp4`, loudnorm pass to `render.candidate.mp4`, ffprobe QA, rename to `output`, temp files removed on every path. `onProgress` gets 0,10,…,100 once each.
  - `writeCaptions(info: VideoInfo, path: string)`, `writeScript(info: VideoInfo, path: string)` — today's `.srt` and `.md`.
- `voice-lib.ts`: `voiceVideo(o: { videoDir: string; videoId: string; adopt?: Map<string,string>; placeholder?: boolean; kokoroFlag?: string | null; elevenLabsKey?: string }): Promise<{ manifest: VoiceManifest; statuses: Record<string, "cached"|"synthesised"|"adopted"|"placeholder">; characters: number }>` — `characters` is the narration length sent to the engine in this run. Prints today's lines. `export class ElevenLabsError extends Error { status: number }` thrown for a non-OK ElevenLabs answer (same message text as today). The missing-key message stays as today.
- `site-lib.ts`: `captureSite(outDir: string, urls: URL[]): Promise<{ pages: number; failed: string[] }>` — today's body; writes `sources.json`; never calls `process.exit`.
- `kokoro.ts`: `kokoroPrefetch(voices: string[]): Promise<void>` — loads the engine once and fetches the model, the tokenizer and each named voice file into the cache with the existing SHA-256 checks.
- `harness.ts`: `chromium.launch({ args: ["--disable-dev-shm-usage"] })`.

- [ ] **Step 1: Capture today's CLI output on `main`.** In a scratch clone at `main` (`git worktree add .claude/worktrees/main-ref origin/main`, symlink `node_modules`), run and save stdout+stderr and exit code of: `pnpm render openclaw --stills-only`, `pnpm render getting-started --stills-only --frames 0,300`, `pnpm voice openclaw` (all cached), `pnpm voice nope` (error), `pnpm render nope`. Keep the stills directories for comparison.
- [ ] **Step 2: Write the failing test** `scripts/render-lib.test.ts`:
  - `defaultStillFrames` on a 3-scene timeline built with `videoInfo(openclaw video.json, voice.json)` equals the scene starts + floor(0.6·duration) and `durationInFrames - 1`, 4 frames for 3 scenes.
  - `videoInfo` of openclaw has `id`, `videoId`, `timeline`, `design` and no `Component`.
- [ ] **Step 3:** Run `pnpm test`; expect the new test to FAIL (module not found).
- [ ] **Step 4:** Move the bodies as in Interfaces. The CLIs keep parsing, version numbering, `--preview` placeholder refusal, snapshots and `process.exit` codes; `render.ts` prints `QA FAILED: <message>` and exits 1 on `RenderStepError` exactly as today.
- [ ] **Step 5:** `pnpm typecheck && pnpm test` pass. Re-run Step 1's commands on the branch: output equal to `main`'s apart from paths and timings; stills equal (`ffmpeg -i a -i b -lavfi ssim -f null -` reports `All:1.000000` or within 0.999).
- [ ] **Step 6:** Remove the `main-ref` worktree (`git worktree remove`, after `rm` of its `node_modules` link). Commit `refactor(scripts): move render, voice and capture bodies into exported functions`.

### Task 2: The runtime package, its event schema and failures

**Files:**
- Create: `runtime/package.json`, `runtime/pnpm-lock.yaml`, `runtime/tsconfig.json`, `runtime/src/failure.ts`, `runtime/src/event.ts`, `runtime/test/event.test.ts`, `runtime/test/failure.test.ts`
- Modify: `.gitignore` (add `runtime/guide.md`, `runtime/.cache/`)

**Interfaces (Produces):**
- `runtime/package.json`: `"type": "module"`, private; deps `@aws-sdk/client-ssm`, `tar` (node-tar 7); devDeps `@aws-sdk/client-s3`, `@aws-sdk/s3-presigned-post`, `@aws-sdk/s3-request-presigner`; scripts `typecheck` (`../node_modules/.bin/tsc -p .`), `test` (`node --import tsx --test test/*.test.ts`), `guide`, `smoke`, `build` (Tasks 8, 9). zod, tsx, Remotion and the scripts resolve from the root `node_modules`.
- `runtime/tsconfig.json`: the root's compiler options, `include: ["src", "test", "smoke"]`.
- `failure.ts`:
  - `type FailureKind` = the 16 runtime kinds of contract §2.5.
  - `type Diagnostic = { file?: string; line?: number; col?: number; code?: string; message: string }`.
  - `class OpFailure extends Error { kind: FailureKind; diagnostics: Diagnostic[] }` (constructor `(kind, diagnostics = [])`).
  - `scrubDiagnostics(items: Diagnostic[], workDir: string): Diagnostic[]` — strips `workDir/` and `workDir/videos/<id>/` prefixes, replaces any remaining URL (`[a-z][a-z0-9+.-]*://\S+`) with `<url>` and absolute path (`(?<![\w.])/[^\s'"]+`) with `<path>`, drops control chars, cuts `message` to 500 chars, `file` to 200 chars of `[A-Za-z0-9._/-]` (dropped otherwise), `code` to 32 of `[A-Za-z0-9_-]`, `line`/`col` kept only as positive integers; at most 30 items.
- `event.ts`:
  - `type Op = "capture" | "voice" | "stills" | "render"`; `type Slot = { url: string; fields: Record<string, string>; max_bytes: number }`; `type Limits = Record<LimitKey, number>`; `type VideoEvent` (contract §4.3).
  - `parseEvent(raw: unknown, fn: "studio" | "voice"): { event: VideoEvent } | { failure: OpFailure; echo: { op: string; op_id: string } }` — strict zod: `contract` `"concierge-video/1"`; `op` enum; `op_id` `^op_[0-9]{2}$`; `project_id` `^vp_[a-z2-7]{26}$`; `voice` enum; `limits` exactly the R keys of §6 (`video_bytes`, `captions_bytes` only and always for `render`), non-negative integers; `slots` exactly `status, result, log, out` (+ `video, captions` for `render`); `input` keys a subset of the op's (`capture` none; `voice` `archive, voice`; `stills`/`render` `archive, research, voice`) and `archive` required for `voice`/`stills`/`render`; `params` strict per op (`capture` `{ urls: https URL strings, min 1 }`, `voice` `{}`, `stills` `{ frames?: int[] }`, `render` exactly `{ version: positive int }`). Any break is `invalid_event` with a diagnostic naming the field path. A `capture` with more URLs than `limits.capture_urls`, or `stills` with more `frames` than `limits.stills_frames`, is `limit_exceeded` naming the key, the value and the limit. A valid event whose op is not the function's (`studio`: capture, stills, render; `voice`: voice) is `op_not_allowed`. `echo` carries `op`/`op_id` as given when they are strings, else `""`.
  - `resultSlot(raw: unknown): Slot | null` — the `slots.result` of an event that failed validation, when it is itself a well-formed slot.

- [ ] **Step 1:** `pnpm --dir runtime add -E @aws-sdk/client-ssm tar` and `-D -E @aws-sdk/client-s3 @aws-sdk/s3-presigned-post @aws-sdk/s3-request-presigner`. Check the root lockfile is untouched (`git diff --stat pnpm-lock.yaml` empty).
- [ ] **Step 2: Write failing tests.** `event.test.ts` builds a valid event per op (helper `validEvent(op)`) and asserts: each is accepted; `contract: "x"` → `invalid_event`; a missing `limits.log_bytes` → `invalid_event`; an extra limits key → `invalid_event`; `render` with `params: {}` or `{ version: 2, x: 1 }` → `invalid_event`; `stills` without `input.archive` → `invalid_event`; `video_bytes` in a `stills` event → `invalid_event`; `capture` with 6 URLs and `capture_urls` 5 → `limit_exceeded`; `stills` with 6 frames and `stills_frames` 5 → `limit_exceeded`; a valid `voice` event on `studio` → `op_not_allowed`; `resultSlot` of an event with a broken `limits` returns the slot. `failure.test.ts`: a message with `https://bucket.s3.amazonaws.com/x?X-Amz-Signature=abc` and `/tmp/op-ab12/videos/demo/Video.tsx:3` scrubs to `<url>` and `Video.tsx:3`; a 600-char message cuts to 500; `\u0007` is dropped; 40 items become 30; `file: "../x"` survives only as allowed chars or is dropped.
- [ ] **Step 3:** `pnpm --dir runtime test` → FAIL. **Step 4:** implement. **Step 5:** PASS, and `pnpm --dir runtime typecheck` passes.
- [ ] **Step 6:** Commit `feat(runtime): event schema, failure kinds and diagnostics scrubbing`.

### Task 3: Logs and archives

**Files:**
- Create: `runtime/src/log.ts`, `runtime/src/archive.ts`, `runtime/test/log.test.ts`, `runtime/test/archive.test.ts`

**Interfaces (Produces):**
- `log.ts`: `capLog(file: string, maxBytes: number): void` — rewrites the file in place when larger: head and tail halves around the line `\n[… <n> bytes cut …]\n`, total ≤ `maxBytes`.
- `archive.ts`:
  - `type UnpackRules = { allow: (path: string, type: "file" | "dir") => boolean; maxEntries?: number; maxBytes?: number }`.
  - `PROJECT_RULES(limits)`: allows `video.json`, `index.ts`, `Video.tsx`, `.studio-commit`, `design.md`, `NOTES.md`, `components/*.ts(x)` (one level), `assets/**` with extensions `.woff2 .woff .ttf .otf .png .jpg .jpeg .webp .svg .gif`, and the directories `components`, `assets`, `assets/**`; `maxEntries` = `archive_entries`, `maxBytes` = `archive_unpacked_bytes`. A leading `./` is stripped and the `.` root entry ignored.
  - `RESEARCH_RULES`: `research` and `research/**`; `VOICE_RULES`: `voice.json`, `audio`, `audio/**`. No size limits.
  - `unpack(tarGz: string, dest: string, rules: UnpackRules): Promise<void>` — node-tar `Parser`, each entry checked as it arrives, files written by our code (never `tar.x`). Rejects: a type other than File/Directory (`invalid_project`, file = the path); a path with a char outside `[A-Za-z0-9._/-]`, a `..` segment or a leading `/` (`invalid_project`); a path `rules.allow` refuses (`invalid_project`, message names it; `voice.json`, `audio/`, `research/` get "is runtime state; leave it out"); the entry count or unpacked bytes past the rule (`limit_exceeded`, `archive_entries` / `archive_unpacked_bytes`, value and limit) before the entry is written; a stream that is not gzip/tar (`invalid_project` "not a gzip-compressed tar"). Throws `OpFailure`.
  - `pack(cwd: string, paths: string[], file: string): Promise<void>` — gzip tar, `portable: true`.
- [ ] **Step 1: Write failing tests.** `log.test.ts`: a 3,000-byte log with cap 1,000 → ≤ 1,000 bytes, starts with the original head, ends with its tail, has `bytes cut`; a 500-byte log is unchanged. `archive.test.ts` (archives made with node-tar in a temp dir): the getting-started layout (with `assets/a.jpg`) unpacks; a symlink entry → `invalid_project` naming it; `../x` → `invalid_project`; `voice.json` → `invalid_project` with "runtime state"; `media/a.jpg` → `invalid_project`; 201 entries with `archive_entries` 200 → `limit_exceeded` and fewer than 201 files on disk; a 2 MB file with `archive_unpacked_bytes` 1 MB → `limit_exceeded` and the file is not fully written; a path of 150 chars under `assets/` unpacks (Review Focus 1); a `./`-prefixed archive with explicit `components/` dir entry unpacks; random bytes → `invalid_project`; `RESEARCH_RULES` refuses `video.json`; `pack` then `unpack` round-trips.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS + typecheck.
- [ ] **Step 5:** Commit `feat(runtime): safe project unpack and capped op log`.

### Task 4: Presigned-URL HTTP

**Files:**
- Create: `runtime/src/http.ts`, `runtime/test/http.test.ts`

**Interfaces (Produces):**
- `download(url: string, dest: string, name: string, maxBytes?: { key: string; limit: number }): Promise<void>` — streams a GET to `dest`. 403 whose body matches `/expired/i` → `OpFailure("url_expired", [{ message: name }])` (`name` like `input.archive`); any other non-2xx, a network error or a truncated body → `OpFailure("internal")`; past `maxBytes` → `limit_exceeded` naming the key.
- `upload(slot: Slot, file: string, name: string): Promise<void>` — `multipart/form-data`, every field first, then `file` from `fs.openAsBlob`. Expired 403 → `url_expired` naming `name` (`slots.out`); other failure → `internal`.
- No AWS SDK in `runtime/src/` except `@aws-sdk/client-ssm` in the handler.
- [ ] **Step 1: Write failing tests** against a local `node:http` server in the test: a 200 download writes the bytes; a 403 `<Message>Request has expired</Message>` → `url_expired` with `input.research`; a 403 `AccessDenied` → `internal`; a 404 → `internal`; a closed port → `internal`; a body past `maxBytes` → `limit_exceeded`; an upload posts the fields in order before `file` (server parses `multipart` boundary order); a 403 `Invalid according to Policy: Policy expired.` on upload → `url_expired` with `slots.out`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS + typecheck. **Step 5:** Commit `feat(runtime): S3 access through presigned URLs only`.

### Task 5: The `!` import rule

**Files:**
- Create: `runtime/src/bang-guard.ts`, `runtime/test/bang-guard.test.ts`

**Interfaces (Produces):**
- `bangGuard(projectDir: string): WebpackOverrideFn` — returns the config with one plugin added that taps `normalModuleFactory.hooks.beforeResolve` (a request containing `!` whose `contextInfo.issuer` is inside `projectDir` throws `Error("<issuer relative path>: import \"<request>\" uses \"!\", which projects may not")`) and `contextModuleFactory.hooks.beforeResolve` (any context request containing `!` throws the same). The thrown error fails the webpack compile, so `bundle()` rejects.
- [ ] **Step 1: Write failing test** (real `bundle()`, about 30 s each): a temp folder laid out like the repo (`src/` copied, `node_modules` symlinked to the root's, `videos/p/` from `runtime/smoke/fixtures/tiny` with a `voice.json` stub is not needed: bundle does not run code) and one variant per case: `import url from "./leak.png!=!/proc/self/environ"`; `import x from "!!./components/x.ts!./video.json"`; `require.context("!!./components/x.ts!./assets", false, /x/)`. `components/x.ts` writes a marker file when loaded. Each `bundleForRender({ webpackOverride: bangGuard(dir), enableCaching: false })` (run with `process.chdir` to the temp folder in a child process) rejects with `uses "!"`, and the marker file does not exist. A clean project bundles.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit `feat(runtime): refuse "!" in project imports and context requests`.

(This task's test needs the tiny fixture: create `runtime/smoke/fixtures/tiny/` here — `video.json` with 9 scenes of one short sentence each, Kokoro `af_heart`, 1920x1080 at 30 fps; `index.ts` as the guide shows; `Video.tsx` drawing each scene's headline with the kit's `Stage`-free minimum (`AbsoluteFill`, `Audio` per scene from `staticFile("<id>/audio/<file>")`); `.studio-commit` is written by the tests.)

### Task 6: The ops (child side)

**Files:**
- Create: `runtime/src/child.ts`, `runtime/src/ops/project.ts`, `runtime/src/ops/capture.ts`, `runtime/src/ops/voice.ts`, `runtime/src/ops/stills.ts`, `runtime/src/ops/render.ts`, `runtime/project.tsconfig.json`, `runtime/test/project.test.ts`

**Interfaces:**
- Consumes: Task 1 (`videoInfo`, `checkDesign`, `bundleForRender`, `render-lib`, `voiceVideo`, `ElevenLabsError`, `captureSite`), Task 2 (`OpFailure`, `VideoEvent`), Task 3 (`pack`), Task 5 (`bangGuard`).
- Produces, the IPC protocol (`child.ts`):
  - parent → child, once: `{ op, params, limits, voice, commit, elevenLabsKey? }`. The child's cwd is the work folder `W`; the project (archive plus unpacked state) is at `W/project/`.
  - child → parent: `{ type: "status", phase: string, percent: number }` any number of times; then exactly one `{ type: "done", ok: true, facts, outputs: { out: string; video?: string; captions?: string } }` (paths relative to `W`) or `{ type: "done", ok: false, kind, diagnostics }` (unscrubbed; the parent scrubs). The child exits after `done`.
- `project.ts`:
  - `loadProject(o: { voice: "kokoro" | "elevenlabs"; commit: string; needs: ("index.ts" | "Video.tsx")[] }): { spec: VideoSpec; dir: string }` — in order: required files (`video.json`, `.studio-commit`, plus `needs`) → `invalid_project`; `.studio-commit` (trimmed) ≠ `commit` → `guide_mismatch` (message names both); `videoSchema` → `invalid_project` with `file: "video.json"` and message `<path like scenes[2].narration>: <zod message>`; `spec.voice.provider` ≠ event voice → `invalid_project`; Kokoro voice not English-and-baked (`/^[ab]/` and in `scripts/kokoro-engine/voices.json`, `lang` absent, `en-us` or `en-gb`) → `invalid_project`; not 1920x1080 at 30 → `invalid_project`. Then renames `W/project` to `W/videos/<spec.id>` and returns that dir.
  - `loadTimeline(spec, dir, limits): VideoInfo` — no `voice.json` → `invalid_project` "no voice state: call voice first"; `videoInfo` throwing (stale clips, other fingerprint) or a placeholder clip → `invalid_project` with the message and "call voice again"; duration over `max_duration_s` → `too_long` "<s>s, limit <n>s".
  - `checkFrames(frames: number[] | undefined, info, limit): number[]` — given frames: any ≥ `durationInFrames` → `invalid_project` naming it and the last frame; absent: `thinFrames(defaultStillFrames(timeline), limit)`.
  - `thinFrames(frames: number[], n: number): number[]` — `frames` when `≤ n`, else `n` picks at `round(i·(len−1)/(n−1))` (first and last kept; `n = 1` → the last frame).
  - `typecheck(dir: string): void` — copies `runtime/project.tsconfig.json` to `W/tsconfig.json` (includes `src`, `videos/<id>`), runs the root `tsc -p W/tsconfig.json --noEmit --pretty false`; on failure, `compile_error` with one diagnostic per `file(line,col): error TSxxxx: message` line whose file is inside `videos/<id>/` (first line of the message), path relative to the project.
  - `designCheck(info)`: `checkDesign`; errors → `invalid_project` (`file: "video.json"`); returns its warnings and notes.
- Op order (spec goal 3, cheapest first). `stills`/`render`: `loadProject` (needs both files) → `loadTimeline` → frames (`stills`) → `typecheck` → `designCheck` → `bundleForRender({ webpackOverride: bangGuard(dir), enableCaching: false })` (`bundle_error`, the first line of the webpack error as message, file/line when webpack names one) → `selectComposition({ id: spec.id })` and stills (`render_error`, frame and message). `voice`: `loadProject` (no `needs`) → total narration chars over `voice_characters` → `limit_exceeded` → `voiceVideo({ videoDir: dir, videoId: spec.id, elevenLabsKey })` (`ElevenLabsError` status 401 or 402 → `voice_unavailable` with the status; other `ElevenLabsError` or a Kokoro throw → `voice_failed`) → prune `audio/` to the manifest's files and their `.alignment.json` → `pack` `voice.json` and `audio` to `W/outputs/out.tar.gz`. Facts `{ clips: scenes, cached: count of "cached", characters, seconds: sum of durationSeconds rounded to 0.01 }`.
- `capture`: `captureSite(W/research, urls)` → none captured → `capture_failed`, one diagnostic per failure `"<host>: <reason>"` (no URL) → `pack` `research` → facts `{ pages, failed: failed.length }`.
- `stills`: stills to `W/outputs/stills/`, `pack` the `f*.jpg` and `contact.jpg` → `out`. Facts `{ frames: count }`.
- `render`: default stills + contact sheet (thinned to `stills_frames`), `status` `rendering` every 10% from `onProgress`, `renderAndCheck` with `concurrency: os.availableParallelism()` (`RenderStepError` `render` → `render_error`, `qa` → `qa_failed`), name `<id>-v<version>`, `.mp4` → `video`, `.srt` → `captions`, `out` = `manifest.json` (spec goal 5, exactly its keys; `warnings` = pause notes as the CLI prints them plus design warnings and notes; `look` = `design?.look ?? null`; `renderSeconds` whole seconds of the op), `<name>.md`, `contact.jpg`. Facts `{ width, height, fps, duration_s, version }`.
- Any other throw → `internal`. The voice log keeps `voiceVideo`'s lines.
- [ ] **Step 1: Write failing tests** `project.test.ts` (pure, no bundle): `thinFrames` of 10 frames to 5 gives 5 including first and last, of 3 to 5 gives the 3, to 1 gives the last; `loadProject` in a temp `W` (`process.chdir`) with the tiny fixture: `.studio-commit` other → `guide_mismatch`; `fps: 60` → `invalid_project`; event voice `elevenlabs` with a Kokoro `video.json` → `invalid_project`; `ef_dora` and `af_heart` with `lang: "fr-fr"` → `invalid_project`; a missing `index.ts` with `needs: ["index.ts"]` → `invalid_project`; valid → returns `videos/<id>`; `loadTimeline` without `voice.json` → `invalid_project` with "call voice first"; `checkFrames([99999])` → `invalid_project` naming the last frame; `typecheck` of a `Video.tsx` with `const n: number = "x"` → `compile_error` with `file: "Video.tsx"`, a line, `code: "TS2322"`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS + typecheck. The ops' end-to-end behaviour is proven in the smoke test (Task 9).
- [ ] **Step 5:** Commit `feat(runtime): capture, voice, stills and render ops`.

### Task 7: The handler

**Files:**
- Create: `runtime/src/handler.ts`, `runtime/src/sandbox.ts`, `runtime/test/result.test.ts`

**Interfaces:**
- Consumes: Tasks 2–4, 6.
- `sandbox.ts`: `sweepProcesses(): Promise<void>` — reads `/proc/<pid>/stat`, spares `process.pid` and its ancestors (ppid chain) and zombies, `SIGKILL`s the rest, repeats until none is left (at most 5 s). `wipeTmp(): void` — removes every entry of `/tmp`. Called only from `runOp`.
- `handler.ts`:
  - `buildResult(o: { event echo; commit; fn; elapsedMs; outputs: Record<string, { bytes: number; sha256: string }>; facts?; failure? }): ResultDoc` — exactly contract §4.4's keys; `facts` `{}` and `failure` present when not ok; diagnostics scrubbed and capped. Exported for the test.
  - `runOp(raw: unknown, deadlineMs: number): Promise<ResultDoc | null>`:
    1. `parseEvent`; on failure write `log` (one line naming the field) and `result` if `resultSlot` gives one, then the cleanup below.
    2. `W = mkdtemp("/tmp/op-")`; `W/src` copied from `/opt/video-studio/src`, `W/node_modules` → symlink to `/opt/video-studio/node_modules`; download `input.archive` (limit `archive_bytes`) and unpack with `PROJECT_RULES` into `W/project`; `input.research` with `RESEARCH_RULES`, `input.voice` with `VOICE_RULES` into the same folder (a state that will not unpack → `internal`).
    3. Voice function, ElevenLabs project: read the key with `GetParameter({ Name: CONCIERGE_VIDEO_ELEVENLABS_PARAM, WithDecryption: true })`; unset name or any error → `voice_unavailable`.
    4. `fork(child.ts, { cwd: W, execArgv: ["--import", "tsx"], env: { ...process.env, TMPDIR: W, HOME: W }, stdio: ["ignore", logFd, logFd, "ipc"] })`; send the message; relay `status` messages to `slots.status` (`{ phase, percent }`, failures ignored); a timer at `deadlineMs − 30 s` stops waiting with `timeout`, message naming the last phase; a child exit without `done` → `internal`.
    5. Then, whatever happened, in this order: `sweepProcesses()`; `capLog(log, log_bytes)`; on success upload each output after checking its size against its limit key (`out_bytes`, `video_bytes`, `captions_bytes`; over → `limit_exceeded`, nothing more uploaded); upload `log`; write `result.json` to `slots.result` last (an upload failure of an output turns the result into that failure, with `outputs` naming only what was written; a failed `result` upload leaves nothing to write); `wipeTmp()`.
    6. One CloudWatch line on stdout: `JSON.stringify({ op, op_id, outcome: "ok" | kind, elapsed_ms })`. Nothing else is ever printed by the handler.
  - `main()`: refuses to start without `AWS_LAMBDA_RUNTIME_API`; `CONCIERGE_VIDEO_FUNCTION` must be `studio` or `voice`; `VIDEO_STUDIO_COMMIT` 40 hex. Loop: `GET /2018-06-01/runtime/invocation/next` with `node:http` (no timeout), take `Lambda-Runtime-Aws-Request-Id` and `Lambda-Runtime-Deadline-Ms`, `runOp`, `POST /invocation/<id>/response` with the result (or `{}`), then the next `/next`.
- [ ] **Step 1: Write failing test** `result.test.ts` for `buildResult`: an ok stills result has exactly `contract, op, op_id, ok, runtime, elapsed_ms, outputs, facts` and no `failure`; a failed one has `facts: {}` and `failure.kind`; 35 diagnostics become 30; serialized size under 256 KiB.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS + typecheck. `runOp` and `main` are exercised only in Docker (Task 9).
- [ ] **Step 5:** Commit `feat(runtime): Lambda handler with process sweep and /tmp wipe after each op`.

### Task 8: Guide and image

**Files:**
- Create: `runtime/guide-preface.md`, `runtime/src/guide.ts`, `runtime/src/prefetch-kokoro.ts`, `runtime/Dockerfile`, `runtime/build.sh`, `runtime/test/guide.test.ts`

**Interfaces:**
- `guide.ts`: `buildGuide(commit: string): string` and a CLI `node --import tsx src/guide.ts <out>` (`pnpm --dir runtime guide` writes `runtime/guide.md`; commit from `VIDEO_STUDIO_COMMIT`, else `git rev-parse HEAD`). Parts in the spec's order (goal 4): header (`# Video Studio content guide`, `Commit: <40 hex>` — the value for `.studio-commit`, `Contract: concierge-video/1`, a table of contents), the preface, `SKILL.md` verbatim, the kit API (`tsc --declaration --emitDeclarationOnly` over `src/kit` and `src/video` into a temp dir, one `### src/<module>` section per `.d.ts` with its content in a `ts` fence), `videos/openclaw/index.ts` and `Video.tsx` in fences, `looks/README.md` and every look verbatim. Throws when the result passes 163,840 bytes.
- `guide-preface.md` (~5 KB): the goal 1 table with the contract's tools; the local-only sections to skip (app walkthroughs, series, compare, restore, placeholder narration, `--preview`, `--adopt`, studio, gallery); the archive layout and rules of goal 3, images only in `assets/` and screenshots as `staticFile("<id>/research/…")`; each `capture` replaces the research before it; 1920x1080 at 30 fps only; `stills` is the typecheck, how to read `diagnostics`; the limits `video_guide` returns; the voice fixed at `video_create`, Kokoro's English voices only (`a*`, `b*`); fix things in the `stills` rounds, not after the render. Names no client or brand.
- `prefetch-kokoro.ts`: `kokoroPrefetch` with every `a*`/`b*` voice of `voices.json`.
- `Dockerfile` (spec goal 7): `FROM node:24.<x>.<y>-bookworm-slim` (exact tag); `ARG VIDEO_STUDIO_COMMIT` checked as 40 hex; apt: `ffmpeg`, `fonts-noto-color-emoji`, `fonts-dejavu-core`, `ca-certificates`; `ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright KOKORO_CACHE_DIR=/opt/kokoro VIDEO_STUDIO_COMMIT=$VIDEO_STUDIO_COMMIT`; `WORKDIR /opt/video-studio`; `COPY . .`; corepack pnpm; `pnpm install --frozen-lockfile`; `pnpm --dir runtime install --frozen-lockfile --prod`; `npx playwright install --with-deps chromium`; `npx remotion browser ensure`; `node --import tsx runtime/src/prefetch-kokoro.ts`; `node --import tsx runtime/src/guide.ts /opt/video-studio/guide.md`; `chmod -R a+rX /opt`; `ENTRYPOINT ["node", "--import", "tsx", "runtime/src/handler.ts"]`. No `git`. Nothing at build or run time writes under `/opt` after the build.
- `build.sh`: `set -euo pipefail`; `commit=$(git rev-parse HEAD)`; `git archive HEAD` into a fresh `mktemp -d` under `runtime/.cache/`; `docker buildx build --platform linux/amd64 --build-arg VIDEO_STUDIO_COMMIT=$commit -f runtime/Dockerfile -t video-studio-runtime:$commit --load .` at its root; remove the archive dir; then `IMAGE=video-studio-runtime:$commit pnpm --dir runtime smoke`. It refuses a dirty tree (the archive is `HEAD`, so a dirty tree is not what gets tested).
- [ ] **Step 1: Write failing test** `guide.test.ts`: `buildGuide("a".repeat(40))` starts with the header naming the commit and `concierge-video/1`; contains `SKILL.md`'s first heading, a `### src/kit/` section with `export declare`, `videos/openclaw/Video.tsx`'s first line, and `looks/README.md`'s first heading; is under 163,840 bytes; names neither `getting-started` research hosts nor any `series/` name except `demo`.
- [ ] **Step 2:** FAIL. **Step 3:** implement guide and preface. **Step 4:** PASS + typecheck; `pnpm --dir runtime guide` prints its size.
- [ ] **Step 5:** Write the Dockerfile and `build.sh`; build the image once by hand from a commit of this branch (`git archive` + the contract's command). Check: `docker run --rm --entrypoint sh <image> -c 'head -5 /opt/video-studio/guide.md; stat -c %s /opt/video-studio/guide.md; echo $VIDEO_STUDIO_COMMIT'` names the same commit, size < 163,840; `docker image inspect` size noted.
- [ ] **Step 6:** Commit `feat(runtime): content guide and the runtime image`.

### Task 9: The emulator smoke test

**Files:**
- Create: `runtime/smoke/smoke.test.ts`, `runtime/smoke/minio.ts` (start/stop, mint), `runtime/smoke/fixtures/` (variants written by the test from `tiny/`; only `tiny/` is tracked)

**Interfaces:**
- Setup: download the pinned RIE release binary (`aws-lambda-rie`, x86_64) to `runtime/.cache/`; a Docker network `vsr-smoke-<pid>`; MinIO (exact release tag) as `vsr-minio-<pid>`, published on a random host port; two runtime containers `vsr-studio-<pid>` and `vsr-voice-<pid>` from `$IMAGE` with `--read-only --tmpfs /tmp:rw,exec,size=6g --entrypoint /rie/aws-lambda-rie -v runtime/.cache:/rie:ro`, `AWS_LAMBDA_FUNCTION_TIMEOUT=1800`, `CONCIERGE_VIDEO_FUNCTION`, and no AWS credentials. Teardown removes exactly those names and the network.
- `mintEvent(op, o)`: keys under `video/projects/<project_id>/…` (contract §5.1) in a bucket made for the run; GET URLs and presigned POSTs signed for host `vsr-minio-<pid>:9000` (`content-length-range` = the slot's `max_bytes`), `limits` exactly §6's R values (180/1,800 by default); `input` only for states that exist. `invoke(fn, event)` POSTs to the RIE port and waits. After each op the test reads `result.json` through the SDK (host port) and checks it with a strict zod schema of §4.4 (exact keys, `facts` `{}` on failure, kinds of §2.5's first sixteen), and that every output it names exists with that size and sha256. On success it copies `out` of `capture`/`voice` to the project's `research.tar.gz`/`voice.tar.gz`, as Concierge would.
- Fixtures: `getting-started` built from the tracked example as the spec's Done means says (`media/` → `assets/`, the three `staticFile("getting-started/media/…")` paths rewritten, Kokoro `af_heart`, research as `input.research`, no `voice.json`/`audio/`, `.studio-commit` = the image's commit); `tiny` and its variants.
- Cases (each one `test()`, in this order; the spec's Done means list):
  1. `capture` of `https://example.com` → ok, `pages` 1; a second capture of `https://example.org` → its `out` holds only its own pages; `capture` of `https://nonexistent.invalid` → `capture_failed`, no `://` in any diagnostic.
  2. `voice` of `getting-started` → ok, every scene line in the log has `timing: exact`; again → `cached` = `clips`; Kokoro project whose `video.json` names ElevenLabs → `invalid_project`; `ef_dora` and `af_heart` + `lang: "fr-fr"` → `invalid_project`; an ElevenLabs project on the voice function with no key parameter → `voice_unavailable`.
  3. `stills` of `getting-started` → ok; `render` (`version` 1) → ok, facts 1920/1080/30, `video` passes `ffprobe`, manifest matches the file's bytes and sha256; `stills` of `tiny` (9 scenes, voiced first) with `stills_frames` 5 → `frames` 5.
  4. `stills` fails `invalid_project` for an archive with a symlink, no `voice` state, `fps: 60`, frame 99999; `compile_error` for a type error with file, line and `TS2322`; `too_long` with `max_duration_s` 5; `guide_mismatch` with another commit; `limit_exceeded` with 6 frames and `stills_frames` 5; `invalid_event` for a `render` without `params.version`, a `stills` without `input.archive`, an event missing `limits.log_bytes`.
  5. The three `!` projects → `bundle_error`; the loader file (which would `writeFileSync("/tmp/loader-ran")`) never ran: `docker exec` finds no `/tmp/loader-ran` during the op (sampled) and the op's log has no marker line.
  6. A `tiny` variant whose page `fetch`es and whose `<Audio>` source is `http://127.0.0.1:9001/2018-06-01/runtime/invocation/next` (`render`, then a normal `stills` right after): the render op's result is its own (`op_id` matches; not ended early), and the next invocation gets its own event. If this fails, stop and report to the PM (spec goal 2, item 5): it blocks shipping.
  7. A `research` URL pointing at a missing key → `internal`; an expired `research` URL (signed for 1 s, used after 3 s) → `url_expired`; an `out` slot whose policy expired → `url_expired` naming `slots.out`; a `voice` event on the studio function → `op_not_allowed`.
  8. During a long op, `docker exec -d <studio> setsid sleep 600`; after the op, `docker exec <studio> ps -eo pid,args` lists only the RIE and the handler, and `ls -A /tmp` is empty. Same after a stills op whose child is killed mid-op by `docker exec … pkill -KILL -f src/child.ts` — that kill runs **inside the container**, never on the host — the op ends `internal` with its log uploaded (Review Focus 3).
  9. `docker logs` of both containers: every line the handler printed parses as `{ op, op_id, outcome, elapsed_ms }`; no line contains `http`, `X-Amz`, `vsr-minio`, or any narration sentence of the fixtures. `grep -r "client-s3" runtime/src` is empty.
- [ ] **Step 1:** Write the smoke test and fixtures. **Step 2:** `pnpm --dir runtime build` (commits first; it refuses a dirty tree). Fix what fails, in the task that owns the code, test-first where a unit test can pin it. **Step 3:** All cases pass; note the timings of `stills` and `render` of `getting-started` and the image size for the PR.
- [ ] **Step 4:** Commit `test(runtime): emulator smoke test against MinIO`.

### Task 10: Final verification

- [ ] `pnpm typecheck`, `pnpm test`, `pnpm --dir runtime typecheck`, `pnpm --dir runtime test` pass.
- [ ] `git diff origin/main -- package.json pnpm-lock.yaml tsconfig.json` is empty.
- [ ] Re-run Task 1 Step 1's commands on the branch head and compare with `main` once more (output and stills).
- [ ] The runtime's `stills` of `openclaw` (as an ElevenLabs project with its tracked voice state) match the local stills at the same frames (SSIM ≥ 0.99): the image's fonts render like the local ones.
- [ ] `pnpm render openclaw` runs end to end locally (MP4 written as a new version under `out/openclaw/`, not committed).
