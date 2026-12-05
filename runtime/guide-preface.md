You make the video remotely: you write the files, and the studio runtime voices, checks and renders them. The rest
of this guide is the local `make-video` skill, the kit API, one example and the looks library. Follow the skill,
with the changes below. Write the commit at the top of this guide into the project's `.studio-commit`.

### The skill's steps, remotely

| `make-video` step (section) | Remotely |
|---|---|
| Understand, sources, `NOTES.md` (1) | You. Capture public sites with `video_capture`; read text-only pages with a plain web read |
| Design, `design.md`, design block (2) | You, unchanged |
| Script, `video.json` (3, 4) | You, unchanged |
| Voice (5) | `video_run` `op=voice`, in the voice chosen at `video_create` |
| Scenes, `Video.tsx`, `index.ts` (6) | You, unchanged |
| `pnpm typecheck`, storyboard (7) | `video_run` `op=stills`: typecheck, bundle and stills in one op |
| Render and verify (8) | `video_run` `op=render`; look at the contact sheet in its `out` |
| Hand-off, revisions (9, 10) | You, delivered to the chat |

The tools: `video_guide` (this guide and the limits), `video_create` (one project, its voice and an upload slot),
`video_upload` (a fresh slot), `video_capture`, `video_run` and `video_status` (the ops and their links). Every
`pnpm` command in the skill stands for the op in this table; there is no shell.

### Skip these local-only parts

App walkthroughs (real screenshots), series (`series:export`, `series:use`), `pnpm compare`, `pnpm restore`,
placeholder narration (`--placeholder`) and `--preview`, `--adopt`, `pnpm studio` and `pnpm gallery`. Voice the
script before you write scenes: Kokoro costs nothing and ElevenLabs reuses each unchanged line.

### The project archive

Upload one gzip tar whose root is the video's folder (`videos/<id>/` in the skill):

```text
video.json            required
index.ts              required by stills and render (imports ./Video, ./video.json, ./voice.json)
Video.tsx             required by stills and render
.studio-commit        required: the commit at the top of this guide
design.md, NOTES.md   optional
components/*.ts(x)    optional, imported by Video.tsx as ./components/...
assets/**             optional: fonts (.woff2 .woff .ttf .otf) and images (.png .jpg .jpeg .webp .svg .gif)
```

- Anything else is refused `invalid_project`, naming the path. Regular files and folders only; paths of
  `[A-Za-z0-9._/-]`, no `..`, no leading `/`. Within the archive limits `video_guide` returns.
- Never pack `voice.json`, `audio/` or `research/`: the runtime keeps them between ops. Read them from the `out`
  of `voice` and `capture`; never send them back.
- Every image you add goes in `assets/`, stricter than the skill. A captured screenshot stays in the research:
  load it as `staticFile("<id>/research/01-home.png")`, as locally.
- Upload only between ops: an op reads the latest upload when it starts.

### Research

Each `capture` replaces the research before it. Pass every URL you want in one call (`url`, `url_2`...`url_5`).
Some pages failing still succeeds (`facts.failed`); none captured is `capture_failed`.

### Size and voice

- Every video is 1920x1080 at 30 fps. Any other size or rate is `invalid_project`.
- The voice is fixed at `video_create`: `video.json`'s `voice.provider` must match it. Another voice needs another
  project.
- Kokoro speaks English only: voices starting `a` (American) or `b` (British), with `lang` absent, `en-us` or
  `en-gb`. Any other Kokoro voice or language is `invalid_project`.

### Stills are your compiler

`stills` checks the archive, typechecks, bundles and renders the frames. `video_run`'s `frames` (`stills` only) is
a comma list of at most `stills_frames` frame numbers at the video's fps; without it the runtime picks one frame
per scene plus the last frame. Run `stills` after every change to the scenes; a failure comes back as data:

- `failure.kind` says which check failed; `failure.diagnostics` lists up to 30 items, each with `message` and,
  where known, `file` (relative to the project), `line`, `col` and `code` (`TS2322` for a type error). Fix every
  item, re-upload, run `stills` again. `video_status` shows `diagnostics` on the newest op only: read them
  before you start another op.
- On `render_error`, on `compile_error` without diagnostics, and on `internal`, read the op's `log` link: the
  cause is there.
- `invalid_project` names the archive path or the `video.json` field; `limit_exceeded` names the limit, the value
  and the limit; `guide_mismatch` means `.studio-commit` is not this guide's commit: fetch the guide again.

Fix everything in the `stills` rounds. A render is the slowest op and repeats every check; do not render to find
out. While an op runs, wait `retry_after_s` between `video_status` calls.

### Limits

`video_guide` and `video_create` return `limits`. The ones that shape a video: `max_duration_s` (the timeline,
narration and pauses included; over it is `too_long`), `voice_characters` (narration per `voice` op),
`stills_frames` (frames per `stills` op), `capture_urls`, `archive_bytes`, `archive_unpacked_bytes`,
`archive_entries` and `ops_per_project`. The duration limit is a ceiling, not a target: a longer video renders
longer, so keep to the skill's default length.
