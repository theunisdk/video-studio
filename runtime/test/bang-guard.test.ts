import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const helper = fileURLToPath(new URL("./bang-guard-bundle.ts", import.meta.url));

// A work folder laid out like the repo, with the tiny fixture as videos/tiny and the project's extra source appended to its index.ts.
function bundleProject(extra: string): { status: number | null; output: string; loaderRan: boolean } {
  const dir = mkdtempSync(join(tmpdir(), "bang-"));
  try {
    cpSync(join(repo, "src"), join(dir, "src"), { recursive: true });
    symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
    for (const id of ["openclaw", "getting-started"]) {
      for (const file of ["video.json", "voice.json"]) cpSync(join(repo, "videos", id, file), join(dir, "videos", id, file));
    }
    const project = join(dir, "videos", "tiny");
    cpSync(join(repo, "runtime/smoke/fixtures/tiny"), project, { recursive: true });
    writeFileSync(join(project, "voice.json"), "{}");
    const marker = join(dir, "loader-ran");
    mkdirSync(join(project, "components"));
    writeFileSync(join(project, "components", "x.ts"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\nexport default (source: string) => source;\n`);
    mkdirSync(join(project, "assets"));
    writeFileSync(join(project, "assets", "x.txt"), "x");
    appendFileSync(join(project, "index.ts"), extra);
    const r = spawnSync(process.execPath, ["--import", "tsx", helper, project], { cwd: dir, encoding: "utf8", timeout: 300_000 });
    return { status: r.status, output: `${r.stdout}${r.stderr}`, loaderRan: existsSync(marker) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const dataUri = (inner: string) => `data:text/javascript;base64,${Buffer.from(inner).toString("base64")}`;
const insideData = (inner: string) => `import "${dataUri(inner)}";\n`;
const fromData = /data:text\/javascript;base64: import ".+" uses "!", which projects may not/;

const refused: [string, string, RegExp?][] = [
  ["a match resource", `import url from "./leak.png!=!/proc/self/environ";\nconsole.log(url);\n`],
  ["an inline loader", `import x from "!!./components/x.ts!./video.json";\nconsole.log(x);\n`],
  ["a require inside try/catch", `try { console.log(require("!!./components/x.ts!./video.json")); } catch {}\n`],
  ["a context request", `console.log(require.context("!!./components/x.ts!./assets", false, /x/));\n`],
  ["an inline loader inside a data: module", insideData(`import x from "!!/proc/self/cwd/videos/tiny/components/x.ts!/proc/self/cwd/videos/tiny/video.json";\nconsole.log(x);\n`), fromData],
  ["a match resource inside a data: module", insideData(`import url from "/proc/self/cwd/videos/tiny/leak.png!=!/proc/self/environ";\nconsole.log(url);\n`), fromData],
];

for (const [name, source, message = /index\.ts: import ".+" uses "!", which projects may not/] of refused) {
  test(`a project import with ${name} fails the bundle`, () => {
    const r = bundleProject(source);
    assert.equal(r.loaderRan, false, "the project's file ran as a loader");
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, message);
  });
}

test("a clean project bundles", () => {
  const r = bundleProject("");
  assert.equal(r.status, 0, r.output);
});
