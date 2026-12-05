import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpFailure } from "../src/failure.js";
import { checkFrames, loadProject, loadTimeline, thinFrames, typecheck, REPO } from "../src/ops/project.js";
import type { Limits } from "../src/event.js";
import type { VideoInfo } from "../../src/video/registry.js";

const COMMIT = "a".repeat(40);
const fixture = join(REPO, "runtime/smoke/fixtures/tiny");
const home = process.cwd();

// A work folder W with the tiny fixture at W/project, entered for the test and removed after it.
function inW<T>(edit: (project: string) => void, run: () => T): T {
  const w = mkdtempSync(join(tmpdir(), "proj-"));
  cpSync(fixture, join(w, "project"), { recursive: true });
  writeFileSync(join(w, "project", ".studio-commit"), `${COMMIT}\n`);
  edit(join(w, "project"));
  process.chdir(w);
  try {
    return run();
  } finally {
    process.chdir(home);
    rmSync(w, { recursive: true, force: true });
  }
}

const editSpec = (project: string, change: (spec: Record<string, unknown>) => void) => {
  const spec = JSON.parse(readFileSync(join(project, "video.json"), "utf8"));
  change(spec);
  writeFileSync(join(project, "video.json"), JSON.stringify(spec));
};

function failure(run: () => unknown): OpFailure {
  try {
    run();
  } catch (e) {
    assert.ok(e instanceof OpFailure, String(e));
    return e;
  }
  assert.fail("expected OpFailure");
}

const load = (voice: "kokoro" | "elevenlabs" = "kokoro", needs: ("index.ts" | "Video.tsx")[] = []) => loadProject({ voice, commit: COMMIT, needs });

test("thinFrames keeps the first and last of an even spread", () => {
  const ten = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90];
  const five = thinFrames(ten, 5);
  assert.equal(five.length, 5);
  assert.equal(five[0], 0);
  assert.equal(five[4], 90);
  assert.deepEqual(thinFrames([1, 2, 3], 5), [1, 2, 3]);
  assert.deepEqual(thinFrames(ten, 1), [90]);
});

test("loadProject refuses another .studio-commit", () => {
  const f = inW((p) => writeFileSync(join(p, ".studio-commit"), "b".repeat(40)), () => failure(() => load()));
  assert.equal(f.kind, "guide_mismatch");
  assert.match(f.diagnostics[0].message, new RegExp(`${"b".repeat(40)}.*${COMMIT}|${COMMIT}.*${"b".repeat(40)}`));
});

test("loadProject refuses 60 fps", () => {
  const f = inW((p) => editSpec(p, (s) => (s.fps = 60)), () => failure(() => load()));
  assert.equal(f.kind, "invalid_project");
});

test("loadProject refuses a video.json voice other than the project's", () => {
  const f = inW(() => {}, () => failure(() => load("elevenlabs")));
  assert.equal(f.kind, "invalid_project");
});

for (const voice of [{ voice: "ef_dora" }, { voice: "af_heart", lang: "fr-fr" }]) {
  test(`loadProject refuses the Kokoro voice ${JSON.stringify(voice)}`, () => {
    const f = inW((p) => editSpec(p, (s) => (s.voice = { provider: "kokoro", ...voice })), () => failure(() => load()));
    assert.equal(f.kind, "invalid_project");
  });
}

test("loadProject refuses a missing file it needs", () => {
  const f = inW((p) => rmSync(join(p, "index.ts")), () => failure(() => load("kokoro", ["index.ts"])));
  assert.equal(f.kind, "invalid_project");
  assert.equal(f.diagnostics[0].file, "index.ts");
});

test("loadProject moves a valid project to videos/<id>", () => {
  const { spec, dir } = inW(() => {}, () => load("kokoro", ["index.ts", "Video.tsx"]));
  assert.equal(spec.id, "tiny");
  assert.equal(dir, join("videos", "tiny"));
});

test("loadTimeline without voice.json says to call voice first", () => {
  const f = inW(
    () => {},
    () => {
      const { spec, dir } = load();
      return failure(() => loadTimeline(spec, dir, { max_duration_s: 180 } as Limits));
    },
  );
  assert.equal(f.kind, "invalid_project");
  assert.match(f.diagnostics[0].message, /call voice first/);
});

test("loadTimeline formats a voice.json that fails its schema", () => {
  const f = inW(
    (p) => writeFileSync(join(p, "voice.json"), `{"x":1}`),
    () => {
      const { spec, dir } = load();
      return failure(() => loadTimeline(spec, dir, { max_duration_s: 180 } as Limits));
    },
  );
  assert.equal(f.kind, "invalid_project");
  assert.equal(f.diagnostics[0].file, "voice.json");
  assert.doesNotMatch(f.diagnostics[0].message, /^\[/);
  assert.match(f.diagnostics[0].message, /call voice again/);
});

test("checkFrames refuses a frame past the last, naming the last", () => {
  const info = { timeline: { durationInFrames: 300 } } as VideoInfo;
  const f = failure(() => checkFrames([99999], info, 24));
  assert.equal(f.kind, "invalid_project");
  assert.match(f.diagnostics[0].message, /99999/);
  assert.match(f.diagnostics[0].message, /299/);
});

const typecheckW = (video: (p: string) => void) =>
  inW(
    (p) => {
      writeFileSync(join(p, "voice.json"), "{}");
      video(p);
    },
    () => {
      cpSync(join(REPO, "src"), "src", { recursive: true });
      symlinkSync(join(REPO, "node_modules"), "node_modules");
      const { dir } = load("kokoro", ["index.ts", "Video.tsx"]);
      return failure(() => typecheck(dir));
    },
  );

test("typecheck reports a type error in the project as compile_error", () => {
  const f = typecheckW((p) => appendFileSync(join(p, "Video.tsx"), `\nexport const n: number = "x";\n`));
  assert.equal(f.kind, "compile_error");
  const d = f.diagnostics.find((x) => x.code === "TS2322");
  assert.ok(d, JSON.stringify(f.diagnostics));
  assert.equal(d.file, "Video.tsx");
  assert.ok(d.line && d.line > 1);
});

test("typecheck reports errors the project causes only in src as compile_error without diagnostics", () => {
  const f = typecheckW((p) =>
    writeFileSync(
      join(p, "Video.tsx"),
      `import "react";\ndeclare module "react" {\n  interface CSSProperties {\n    mustHave: true;\n  }\n}\nexport const TinyVideo = () => null;\n`,
    ),
  );
  assert.equal(f.kind, "compile_error");
  assert.deepEqual(f.diagnostics, []);
});
