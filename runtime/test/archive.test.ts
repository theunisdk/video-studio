import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tar from "tar";
import { OpFailure } from "../src/failure.js";
import type { Limits } from "../src/event.js";
import { PROJECT_RULES, RESEARCH_RULES, VOICE_RULES, pack, unpack, type UnpackRules } from "../src/archive.js";

const limits = { archive_entries: 200, archive_unpacked_bytes: 50 * 1024 * 1024 } as Limits;
const tmp = () => mkdtempSync(join(tmpdir(), "arc-"));

function stage(files: Record<string, string | Buffer>): string {
  const dir = tmp();
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}

async function archive(cwd: string, paths: string[], preservePaths = false): Promise<string> {
  const file = join(tmp(), "p.tar.gz");
  await tar.c({ gzip: true, file, cwd, preservePaths }, paths);
  return file;
}

async function failure(p: Promise<unknown>): Promise<OpFailure> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof OpFailure, String(e));
    return e;
  }
  assert.fail("expected OpFailure");
}

const count = (dir: string) => readdirSync(dir, { recursive: true }).length;

test("unpacks the getting-started layout", async () => {
  const src = stage({
    "video.json": "{}",
    "index.ts": "x",
    "Video.tsx": "x",
    ".studio-commit": "abc",
    "design.md": "d",
    "NOTES.md": "n",
    "components/A.tsx": "a",
    "components/b.ts": "b",
    "assets/a.jpg": "j",
    "assets/fonts/f.woff2": "f",
  });
  const dest = tmp();
  await unpack(await archive(src, ["."]), dest, PROJECT_RULES(limits));
  assert.equal(readFileSync(join(dest, "assets/fonts/f.woff2"), "utf8"), "f");
  assert.equal(readFileSync(join(dest, "components/A.tsx"), "utf8"), "a");
  assert.equal(readFileSync(join(dest, "video.json"), "utf8"), "{}");
});

test("unpacks ./-prefixed paths with an explicit components/ entry", async () => {
  const src = stage({ "video.json": "{}", "components/A.tsx": "a" });
  const dest = tmp();
  await unpack(await archive(src, ["./video.json", "./components/"]), dest, PROJECT_RULES(limits));
  assert.ok(existsSync(join(dest, "components/A.tsx")));
});

test("a symlink entry is invalid_project and names the path", async () => {
  const src = stage({ "video.json": "{}" });
  symlinkSync("/etc/passwd", join(src, "assets.png"));
  const f = await failure(unpack(await archive(src, ["video.json", "assets.png"]), tmp(), PROJECT_RULES(limits)));
  assert.equal(f.kind, "invalid_project");
  assert.match(f.diagnostics[0].message, /assets\.png/);
  assert.equal(f.diagnostics[0].file, "assets.png");
});

test("a .. path is invalid_project and writes nothing outside dest", async () => {
  const root = stage({ "x": "evil", "sub/video.json": "{}" });
  const dest = join(root, "dest");
  mkdirSync(dest);
  const file = await archive(join(root, "sub"), ["../x"], true);
  const f = await failure(unpack(file, dest, PROJECT_RULES(limits)));
  assert.equal(f.kind, "invalid_project");
  assert.equal(readFileSync(join(root, "x"), "utf8"), "evil");
  assert.equal(count(dest), 0);
});

test("a char outside the allowed set is invalid_project", async () => {
  const src = stage({ "assets/a b.png": "x" });
  const f = await failure(unpack(await archive(src, ["assets"]), tmp(), PROJECT_RULES(limits)));
  assert.equal(f.kind, "invalid_project");
});

test("voice.json is refused as runtime state", async () => {
  const src = stage({ "voice.json": "{}" });
  const f = await failure(unpack(await archive(src, ["voice.json"]), tmp(), PROJECT_RULES(limits)));
  assert.equal(f.kind, "invalid_project");
  assert.match(f.diagnostics[0].message, /runtime state/);
});

test("audio/ and research/ are refused as runtime state", async () => {
  for (const name of ["audio/a.mp3", "research/p.txt"]) {
    const src = stage({ [name]: "x" });
    const f = await failure(unpack(await archive(src, [name.split("/")[0]]), tmp(), PROJECT_RULES(limits)));
    assert.equal(f.kind, "invalid_project");
    assert.match(f.diagnostics[0].message, /runtime state/);
  }
});

test("a path the rules do not allow is invalid_project", async () => {
  const src = stage({ "media/a.jpg": "x" });
  const f = await failure(unpack(await archive(src, ["media"]), tmp(), PROJECT_RULES(limits)));
  assert.equal(f.kind, "invalid_project");
  assert.match(f.diagnostics[0].message, /media/);
});

test("components/ allows one level and ts/tsx only", async () => {
  for (const name of ["components/deep/A.tsx", "components/a.js", "assets/a.mp4", "assets/a"]) {
    const src = stage({ [name]: "x" });
    const f = await failure(unpack(await archive(src, [name.split("/")[0]]), tmp(), PROJECT_RULES(limits)));
    assert.equal(f.kind, "invalid_project", name);
  }
});

test("more entries than archive_entries is limit_exceeded before the rest are written", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 201; i++) files[`assets/f${i}.png`] = "x";
  const dest = tmp();
  const f = await failure(
    unpack(await archive(stage(files), ["assets"]), dest, PROJECT_RULES({ ...limits, archive_entries: 200 })),
  );
  assert.equal(f.kind, "limit_exceeded");
  assert.match(f.diagnostics[0].message, /archive_entries/);
  assert.match(f.diagnostics[0].message, /200/);
  assert.ok(readdirSync(join(dest, "assets")).length < 201);
});

test("more bytes than archive_unpacked_bytes is limit_exceeded and the file is not written in full", async () => {
  const src = stage({ "assets/big.png": Buffer.alloc(2 * 1024 * 1024, 1) });
  const dest = tmp();
  const f = await failure(
    unpack(await archive(src, ["assets"]), dest, PROJECT_RULES({ ...limits, archive_unpacked_bytes: 1024 * 1024 })),
  );
  assert.equal(f.kind, "limit_exceeded");
  assert.match(f.diagnostics[0].message, /archive_unpacked_bytes/);
  const big = join(dest, "assets/big.png");
  assert.ok(!existsSync(big) || statSync(big).size < 2 * 1024 * 1024);
});

test("a 150-char path under assets/ unpacks", async () => {
  const name = `assets/${"a".repeat(146)}.png`;
  assert.ok(name.length >= 150);
  const src = stage({ [name]: "x" });
  const dest = tmp();
  await unpack(await archive(src, ["assets"]), dest, PROJECT_RULES(limits));
  assert.ok(existsSync(join(dest, name)));
});

test("random bytes are invalid_project", async () => {
  const file = join(tmp(), "r.tar.gz");
  writeFileSync(file, Buffer.from(Array.from({ length: 2000 }, (_, i) => (i * 37 + 11) % 251)));
  const f = await failure(unpack(file, tmp(), PROJECT_RULES(limits)));
  assert.equal(f.kind, "invalid_project");
  assert.match(f.diagnostics[0].message, /not a gzip-compressed tar/);
});

test("RESEARCH_RULES refuses video.json and allows research/", async () => {
  const f = await failure(unpack(await archive(stage({ "video.json": "{}" }), ["video.json"]), tmp(), RESEARCH_RULES));
  assert.equal(f.kind, "invalid_project");
  const dest = tmp();
  await unpack(await archive(stage({ "research/a/p.txt": "x" }), ["research"]), dest, RESEARCH_RULES);
  assert.ok(existsSync(join(dest, "research/a/p.txt")));
});

test("VOICE_RULES allows voice.json and audio/", async () => {
  const dest = tmp();
  await unpack(await archive(stage({ "voice.json": "{}", "audio/a.wav": "x" }), ["voice.json", "audio"]), dest, VOICE_RULES);
  assert.ok(existsSync(join(dest, "audio/a.wav")));
});

test("pack then unpack round-trips", async () => {
  const src = stage({ "video.json": "{}", "assets/a.jpg": "jpg", "components/A.tsx": "a" });
  const file = join(tmp(), "out.tar.gz");
  await pack(src, ["video.json", "assets", "components"], file);
  const dest = tmp();
  const rules: UnpackRules = PROJECT_RULES(limits);
  await unpack(file, dest, rules);
  assert.equal(readFileSync(join(dest, "assets/a.jpg"), "utf8"), "jpg");
  assert.equal(readFileSync(join(dest, "components/A.tsx"), "utf8"), "a");
});
