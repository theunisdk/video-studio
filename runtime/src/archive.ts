import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import * as tar from "tar";
import type { Limits } from "./event.js";
import { OpFailure } from "./failure.js";

export type UnpackRules = {
  allow: (path: string, type: "file" | "dir") => boolean;
  maxEntries?: number;
  maxBytes?: number;
};

const ROOT_FILES = new Set(["video.json", "index.ts", "Video.tsx", ".studio-commit", "design.md", "NOTES.md"]);
const ASSET_EXT = /\.(woff2|woff|ttf|otf|png|jpg|jpeg|webp|svg|gif)$/i;

export const PROJECT_RULES = (limits: Limits): UnpackRules => ({
  allow: (path, type) =>
    type === "dir"
      ? path === "components" || path === "assets" || path.startsWith("assets/")
      : ROOT_FILES.has(path) || /^components\/[^/]+\.tsx?$/.test(path) || (path.startsWith("assets/") && ASSET_EXT.test(path)),
  maxEntries: limits.archive_entries,
  maxBytes: limits.archive_unpacked_bytes,
});

const under = (root: string, path: string) => path === root || path.startsWith(`${root}/`);

export const RESEARCH_RULES: UnpackRules = { allow: (path) => under("research", path) };
export const VOICE_RULES: UnpackRules = {
  allow: (path, type) => (type === "file" && path === "voice.json") || under("audio", path),
};

const notArchive = () => new OpFailure("invalid_project", [{ message: "not a gzip-compressed tar" }]);
const invalid = (path: string, why: string) => new OpFailure("invalid_project", [{ file: path, message: `${path} ${why}` }]);
const exceeded = (key: string, value: number, limit: number) =>
  new OpFailure("limit_exceeded", [{ message: `${key} ${value} is over the limit of ${limit}` }]);

async function isGzip(file: string): Promise<boolean> {
  const fh = await open(file, "r");
  try {
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(2), 0, 2, 0);
    return bytesRead === 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
  } finally {
    await fh.close();
  }
}

function checkPath(raw: string): string {
  const path = raw.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (path === "" || path === ".") return ".";
  if (!/^[A-Za-z0-9._/-]+$/.test(path) || path.startsWith("/") || path.split("/").some((s) => s === ".." || s === "")) {
    throw invalid(raw, "has a path outside [A-Za-z0-9._/-] or climbs out of the project");
  }
  return path;
}

function checkAllowed(path: string, type: "file" | "dir", rules: UnpackRules): void {
  if (rules.allow(path, type)) return;
  const state = path === "voice.json" ? "voice.json" : /^(audio|research)(\/|$)/.test(path) ? `${path.split("/")[0]}/` : "";
  throw invalid(path, state ? `${state} is runtime state; leave it out` : "is not allowed in this archive");
}

export async function unpack(tarGz: string, dest: string, rules: UnpackRules): Promise<void> {
  if (!(await isGzip(tarGz))) throw notArchive();

  let failure: OpFailure | undefined;
  let entries = 0;
  let bytes = 0;
  const src = createReadStream(tarGz);
  const stop = (f: OpFailure) => {
    failure ??= f;
    src.destroy();
  };
  const writes: Promise<void>[] = [];

  const onEntry = (entry: tar.ReadEntry) => {
    if (failure) return entry.resume();
    try {
      if (entry.type !== "File" && entry.type !== "Directory") throw invalid(entry.path, "is not a regular file or directory");
      const type = entry.type === "File" ? "file" : "dir";
      const path = checkPath(entry.path);
      if (path === "." && type === "dir") return entry.resume();
      checkAllowed(path, type, rules);
      entries += 1;
      if (rules.maxEntries !== undefined && entries > rules.maxEntries) throw exceeded("archive_entries", entries, rules.maxEntries);
      bytes += entry.size;
      if (rules.maxBytes !== undefined && bytes > rules.maxBytes) throw exceeded("archive_unpacked_bytes", bytes, rules.maxBytes);
      const target = join(dest, path);
      writes.push(
        (type === "dir"
          ? mkdir(target, { recursive: true }).then(() => void entry.resume())
          : mkdir(dirname(target), { recursive: true }).then(() => pipeline(entry, createWriteStream(target, { flags: "wx" })))
        ).catch((e: NodeJS.ErrnoException) =>
          stop(
            e instanceof OpFailure
              ? e
              : ["EEXIST", "ENOTDIR", "EISDIR"].includes(e.code ?? "")
                ? invalid(path, "clashes with another entry")
                : new OpFailure("internal", [{ message: `could not write ${path}: ${e.code ?? e.message}` }]),
          ),
        ),
      );
    } catch (e) {
      stop(e as OpFailure);
      entry.resume();
    }
  };

  try {
    await pipeline(src, new tar.Parser({ strict: true, onReadEntry: onEntry }));
  } catch {
    failure ??= notArchive();
  }
  await Promise.all(writes);
  if (failure) throw failure;
}

export async function pack(cwd: string, paths: string[], file: string): Promise<void> {
  await tar.c({ gzip: true, portable: true, cwd, file }, paths);
}
