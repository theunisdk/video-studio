import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILL = ".claude/skills/make-video";
const MAX_BYTES = 163_840;

const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");

const fenced = (lang: string, body: string) => {
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${body.trimEnd()}\n${fence}`;
};

function kitApi(): string {
  const sources = ["src/kit", "src/video"].flatMap((dir) =>
    readdirSync(join(REPO, dir))
      .filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".d.ts"))
      .map((f) => `${dir}/${f}`),
  );
  const out = mkdtempSync(join(tmpdir(), "guide-"));
  try {
    execFileSync(
      join(REPO, "node_modules/.bin/tsc"),
      [
        "--ignoreConfig", "--declaration", "--emitDeclarationOnly", "--outDir", out, "--rootDir", "src",
        "--target", "ES2022", "--module", "ESNext", "--moduleResolution", "Bundler", "--jsx", "react-jsx",
        "--strict", "--resolveJsonModule", "--skipLibCheck", "--types", "node",
        ...sources,
      ],
      { cwd: REPO, stdio: ["ignore", "pipe", "pipe"] },
    );
    return sources
      .map((src) => src.replace(/\.tsx?$/, ""))
      .sort()
      .map((mod) => `### ${mod}\n\n${fenced("ts", readFileSync(join(out, `${mod.slice("src/".length)}.d.ts`), "utf8"))}`)
      .join("\n\n");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

const PARTS = [
  ["Remote preface", "remote-preface"],
  ["The make-video skill", "the-make-video-skill"],
  ["The kit API", "the-kit-api"],
  ["Mechanics example", "mechanics-example"],
  ["The looks library", "the-looks-library"],
] as const;

export function buildGuide(commit: string): string {
  const looks = readdirSync(join(REPO, SKILL, "looks"))
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .sort();
  const bodies = [
    read("runtime/guide-preface.md").trimEnd(),
    read(`${SKILL}/SKILL.md`).trimEnd(),
    kitApi(),
    ["index.ts", "Video.tsx"]
      .map((f) => `### videos/openclaw/${f}\n\n${fenced(f.endsWith(".tsx") ? "tsx" : "ts", read(`videos/openclaw/${f}`))}`)
      .join("\n\n"),
    ["README.md", ...looks].map((f) => `### looks/${f}\n\n${read(`${SKILL}/looks/${f}`).trimEnd()}`).join("\n\n"),
  ];
  const header = [
    "# Video Studio content guide",
    "",
    `Commit: ${commit}`,
    "Contract: concierge-video/1",
    "",
    "## Contents",
    "",
    ...PARTS.map(([title, anchor], i) => `${i + 1}. [${title}](#${anchor})`),
  ].join("\n");
  const guide = [header, ...PARTS.map(([title], i) => `## ${title}\n\n${bodies[i]}`)].join("\n\n") + "\n";
  const bytes = Buffer.byteLength(guide);
  if (bytes > MAX_BYTES) throw new Error(`the guide is ${bytes} bytes, over the ${MAX_BYTES}-byte limit`);
  return guide;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv[2];
  if (!out) throw new Error("usage: node --import tsx src/guide.ts <out>");
  const commit = process.env.VIDEO_STUDIO_COMMIT || execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim();
  const guide = buildGuide(commit);
  writeFileSync(out, guide);
  console.log(`${out}: ${Buffer.byteLength(guide)} bytes`);
}
