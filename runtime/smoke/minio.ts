import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CopyObjectCommand,
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

// MinIO RELEASE.2026-11-23T00-10-37Z: minio/minio is no longer published, so the Chainguard build, pinned by digest.
export const MINIO_IMAGE = "cgr.dev/chainguard/minio@sha256:7cba7a29c46ea160cf4680fec4071732fb46837c2ef403bd322cd8ed8a7c2589";

export const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 }).trim();

export const dockerAsync = (...args: string[]): Promise<{ code: number; stdout: string }> =>
  new Promise((resolve) =>
    execFile("docker", args, { encoding: "utf8", maxBuffer: 64 << 20 }, (e, stdout) =>
      resolve({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, stdout }),
    ),
  );

export type Op = "capture" | "voice" | "stills" | "render";
export type SlotName = "status" | "result" | "log" | "out" | "video" | "captions";
export type Project = { id: string; ops: number };
export type Minted = { event: Record<string, any>; opId: string; keys: Record<SlotName, string> };

export const LIMITS = {
  capture_urls: 5,
  archive_bytes: 26_214_400,
  archive_unpacked_bytes: 52_428_800,
  archive_entries: 200,
  stills_frames: 24,
  function_timeout_s: 1_800,
  max_duration_s: 180,
  voice_characters: 6_000,
  log_bytes: 1_048_576,
  status_bytes: 4_096,
};
const OUT_BYTES: Record<Op, number> = { capture: 52_428_800, voice: 52_428_800, stills: 26_214_400, render: 26_214_400 };
const RENDER_LIMITS = { video_bytes: 209_715_200, captions_bytes: 1_048_576 };
const RESULT_BYTES = 262_144;
const FILES: Record<SlotName, string> = {
  status: "status.json",
  result: "result.json",
  log: "log.txt",
  out: "out.tar.gz",
  video: "video.mp4",
  captions: "video.srt",
};
const INPUTS: Record<Op, ("archive" | "research" | "voice")[]> = {
  capture: [],
  voice: ["archive", "voice"],
  stills: ["archive", "research", "voice"],
  render: ["archive", "research", "voice"],
};
const OP_DEADLINE_S = 36 * 60;

export const newProject = (): Project => {
  const a = "abcdefghijklmnopqrstuvwxyz234567";
  return { id: `vp_${[...randomBytes(26)].map((b) => a[b % 32]).join("")}`, ops: 0 };
};
export const stateKey = (p: Project, name: "archive" | "research" | "voice") => `video/projects/${p.id}/${name}.tar.gz`;

export type MintOptions = {
  project: Project;
  voice?: "kokoro" | "elevenlabs";
  params?: Record<string, unknown>;
  input?: Partial<Record<"archive" | "research" | "voice", string | null>>;
  limits?: Partial<Record<string, number>>;
  expiresS?: Partial<Record<SlotName, number>>;
};

export async function startMinio(name: string, network: string) {
  const user = `smoke${randomBytes(4).toString("hex")}`;
  const pass = randomBytes(18).toString("hex");
  docker(
    "run", "-d", "--name", name, "--network", network, "-p", "127.0.0.1::9000",
    "--tmpfs", "/data:rw,size=4g,uid=65532", "-e", `MINIO_ROOT_USER=${user}`, "-e", `MINIO_ROOT_PASSWORD=${pass}`,
    MINIO_IMAGE, "server", "/data",
  );
  const port = Number(docker("port", name, "9000/tcp").split("\n")[0].split(":").pop());
  for (let i = 0; ; i += 1) {
    const ok = await fetch(`http://127.0.0.1:${port}/minio/health/live`).then((r) => r.ok, () => false);
    if (ok) break;
    if (i > 120) throw new Error("MinIO did not come up");
    await sleep(500);
  }
  const config = { forcePathStyle: true, region: "us-east-1", credentials: { accessKeyId: user, secretAccessKey: pass } };
  const s3 = new S3Client({ ...config, endpoint: `http://127.0.0.1:${port}` });
  const signer = new S3Client({ ...config, endpoint: `http://${name}:9000` });
  const bucket = `smoke-${process.pid}`;
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));

  const get = async (key: string): Promise<Buffer> => {
    const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return Buffer.from(await r.Body!.transformToByteArray());
  };
  const exists = (key: string) => s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key })).then(() => true, () => false);
  const put = (key: string, body: Buffer) => s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }));
  const copy = (from: string, to: string) => s3.send(new CopyObjectCommand({ Bucket: bucket, Key: to, CopySource: `${bucket}/${from}` }));
  const signGet = (key: string, expiresIn = OP_DEADLINE_S) => getSignedUrl(signer, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn });

  async function mintEvent(op: Op, o: MintOptions): Promise<Minted> {
    o.project.ops += 1;
    const opId = `op_${String(o.project.ops).padStart(2, "0")}`;
    const names: SlotName[] = ["status", "result", "log", "out", ...(op === "render" ? (["video", "captions"] as const) : [])];
    const limits: Record<string, number> = { ...LIMITS, out_bytes: OUT_BYTES[op], ...(op === "render" ? RENDER_LIMITS : {}), ...o.limits };
    const max: Record<SlotName, number> = {
      status: limits.status_bytes,
      result: RESULT_BYTES,
      log: limits.log_bytes,
      out: limits.out_bytes,
      video: limits.video_bytes,
      captions: limits.captions_bytes,
    };
    const keys = {} as Record<SlotName, string>;
    const slots: Record<string, unknown> = {};
    for (const n of names) {
      keys[n] = `video/projects/${o.project.id}/ops/${opId}/${FILES[n]}`;
      const post = await createPresignedPost(signer, {
        Bucket: bucket,
        Key: keys[n],
        Conditions: [["content-length-range", 0, max[n]]],
        Expires: o.expiresS?.[n] ?? OP_DEADLINE_S,
      });
      slots[n] = { url: post.url, fields: post.fields, max_bytes: max[n] };
    }
    const input: Record<string, string> = {};
    for (const n of INPUTS[op]) {
      const given = o.input?.[n];
      if (given === null) continue;
      if (given !== undefined) input[n] = given;
      else if (await exists(stateKey(o.project, n))) input[n] = await signGet(stateKey(o.project, n));
    }
    const params = o.params ?? { capture: {}, voice: {}, stills: {}, render: { version: 1 } }[op];
    const event = {
      contract: "concierge-video/1",
      op,
      op_id: opId,
      project_id: o.project.id,
      voice: o.voice ?? "kokoro",
      params,
      input,
      slots,
      limits,
    };
    return { event, opId, keys };
  }

  return { bucket, port, get, exists, put, copy, signGet, mintEvent };
}

export type Store = Awaited<ReturnType<typeof startMinio>>;
