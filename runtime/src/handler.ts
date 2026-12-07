import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, cpSync, createReadStream, mkdtempSync, openSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { PROJECT_RULES, RESEARCH_RULES, unpack, VOICE_RULES, type UnpackRules } from "./archive.js";
import { parseEvent, resultSlot, type Slot, type VideoEvent } from "./event.js";
import { OpFailure, scrubDiagnostics, type Diagnostic, type FailureKind } from "./failure.js";
import { download, upload } from "./http.js";
import { capLog, redactRuntimeHeaders } from "./log.js";
import { stopOp, wipeTmp } from "./sandbox.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../..");

type Fn = "studio" | "voice";
type Written = { bytes: number; sha256: string };

export type ResultDoc = {
  contract: "concierge-video/1";
  op: string;
  op_id: string;
  ok: boolean;
  runtime: { commit: string; function: Fn };
  elapsed_ms: number;
  outputs: Record<string, Written>;
  facts: Record<string, number>;
  failure?: { kind: FailureKind; diagnostics: Diagnostic[] };
};

const OPS = ["capture", "voice", "stills", "render"];

export const cleanEcho = (e: { op: string; op_id: string }) => ({
  op: OPS.includes(e.op) ? e.op : "",
  op_id: /^op_[0-9]{2}$/.test(e.op_id) ? e.op_id : "",
});

export function buildResult(o: {
  echo: { op: string; op_id: string };
  commit: string;
  fn: Fn;
  elapsedMs: number;
  outputs: Record<string, Written>;
  facts?: Record<string, number>;
  failure?: { kind: FailureKind; diagnostics: Diagnostic[] };
  workDir: string;
  secrets?: string[];
}): ResultDoc {
  return {
    contract: "concierge-video/1",
    op: cleanEcho(o.echo).op,
    op_id: cleanEcho(o.echo).op_id,
    ok: !o.failure,
    runtime: { commit: o.commit, function: o.fn },
    elapsed_ms: o.elapsedMs,
    outputs: o.outputs,
    facts: o.failure ? {} : (o.facts ?? {}),
    ...(o.failure
      ? { failure: { kind: o.failure.kind, diagnostics: scrubDiagnostics(o.failure.diagnostics, o.workDir, o.secrets) } }
      : {}),
  };
}

// Concierge presigns every slot with content-length-range from 1, so an empty log is refused.
export function outcomeLine(failure: OpFailure | undefined, workDir: string, secrets: string[] = []): string {
  if (!failure) return "ok\n";
  const first = scrubDiagnostics(failure.diagnostics, workDir, secrets)[0]?.message;
  return `${failure.kind}${first ? `: ${first}` : ""}\n`;
}

type Done =
  | { type: "done"; ok: true; facts: Record<string, number>; outputs: { out: string; video?: string; captions?: string } }
  | { type: "done"; ok: false; kind: FailureKind; diagnostics: Diagnostic[] };
type ChildMessage = { type: "status"; phase: string; percent: number } | Done;

const OUTPUT_LIMITS = { out: "out_bytes", video: "video_bytes", captions: "captions_bytes" } as const;

const asFailure = (e: unknown) => (e instanceof OpFailure ? e : new OpFailure("internal"));

async function written(file: string): Promise<Written> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return { bytes: statSync(file).size, sha256: hash.digest("hex") };
}

const slotOf = (raw: unknown, name: string): Slot | null =>
  resultSlot({ slots: { result: (raw as { slots?: Record<string, unknown> } | null)?.slots?.[name] } });

async function elevenLabsKey(): Promise<string> {
  const name = process.env.CONCIERGE_VIDEO_ELEVENLABS_PARAM;
  let status: number | undefined;
  try {
    if (name) {
      const res = await new SSMClient({}).send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      if (res.Parameter?.Value) return res.Parameter.Value;
    }
  } catch (e) {
    status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  }
  throw new OpFailure("voice_unavailable", [{ message: `the ElevenLabs key parameter could not be read${status ? ` (${status})` : ""}` }]);
}

export async function runOp(raw: unknown, deadlineMs: number): Promise<ResultDoc | null> {
  const started = Date.now();
  const fn = process.env.CONCIERGE_VIDEO_FUNCTION as Fn;
  const commit = process.env.VIDEO_STUDIO_COMMIT ?? "";
  const W = mkdtempSync("/tmp/op-");
  const logFile = join(W, "op.log");
  writeFileSync(logFile, "");

  const parsed = parseEvent(raw, fn);
  const event: VideoEvent | undefined = "event" in parsed ? parsed.event : undefined;
  const echo = cleanEcho(event ? { op: event.op, op_id: event.op_id } : (parsed as { echo: { op: string; op_id: string } }).echo);
  const slots: Partial<Record<string, Slot | null>> = event ? event.slots : { result: slotOf(raw, "result"), log: slotOf(raw, "log") };

  let failure: OpFailure | undefined;
  let facts: Record<string, number> | undefined;
  let done: Done | undefined;
  const outputs: Record<string, Written> = {};
  const secrets: string[] = [];
  let stopped = false;
  let phase = "starting";
  let unpacking: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let opChild: ChildProcess | undefined;

  if ("failure" in parsed) failure = parsed.failure;

  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stopped = true;
      reject(new OpFailure("timeout", [{ message: `still in phase ${phase} 30 s before the time limit` }]));
    }, deadlineMs - 30_000 - Date.now());
  });
  timedOut.catch(() => {});
  const within = <T>(p: Promise<T>): Promise<T> => {
    p.catch(() => {});
    return Promise.race([p, timedOut]);
  };
  const live = () => {
    if (stopped) throw new OpFailure("timeout");
  };

  const load = async (url: string, name: string, rules: UnpackRules, maxBytes?: { key: string; limit: number }) => {
    const file = join(W, `${name}.tar.gz`);
    await download(url, file, `input.${name}`, maxBytes);
    live();
    unpacking = unpack(file, join(W, "project"), rules);
    await (name === "archive" ? unpacking : unpacking.catch(() => Promise.reject(new OpFailure("internal"))));
  };

  const work = async (ev: VideoEvent): Promise<Done> => {
    phase = "downloading";
    cpSync(join(REPO, "src"), join(W, "src"), { recursive: true });
    symlinkSync(join(REPO, "node_modules"), join(W, "node_modules"));
    copyFileSync(join(REPO, "package.json"), join(W, "package.json"));
    const input = ev.input as { archive?: string; research?: string; voice?: string };
    if (input.archive) await load(input.archive, "archive", PROJECT_RULES(ev.limits), { key: "archive_bytes", limit: ev.limits.archive_bytes });
    if (input.research) await load(input.research, "research", RESEARCH_RULES);
    if (input.voice) await load(input.voice, "voice", VOICE_RULES);
    const key = fn === "voice" && ev.voice === "elevenlabs" ? await elevenLabsKey() : undefined;
    if (key) secrets.push(key);
    live();

    phase = "starting";
    const logFd = openSync(logFile, "a");
    const child = fork(join(HERE, "child.ts"), [], {
      cwd: W,
      execArgv: ["--import", "tsx"],
      env: { ...process.env, TMPDIR: W, HOME: W },
      stdio: ["ignore", logFd, logFd, "ipc"],
      detached: true,
    });
    opChild = child;
    closeSync(logFd);
    let statusN = 0;
    let statusChain = Promise.resolve();
    return new Promise<Done>((resolve, reject) => {
      child.on("message", (m: ChildMessage) => {
        if (stopped) return;
        if (m.type === "done") return resolve(m);
        phase = m.phase;
        const file = join(W, `status-${(statusN += 1)}.json`);
        writeFileSync(file, JSON.stringify({ phase: m.phase, percent: m.percent }));
        statusChain = statusChain.then(() => upload(ev.slots.status, file, "slots.status")).catch(() => {});
      });
      child.on("disconnect", () => reject(new OpFailure("internal")));
      child.on("error", () => reject(new OpFailure("internal")));
      child.send({ op: ev.op, params: ev.params, limits: ev.limits, voice: ev.voice, commit, elevenLabsKey: key });
    });
  };

  const send = async (name: string, file: string) => {
    const slot = slots[name];
    if (!slot) throw new OpFailure("internal");
    const w = await written(file);
    await upload(slot, file, `slots.${name}`);
    outputs[name] = w;
  };

  const uploadOutputs = async (ev: VideoEvent, files: Record<string, string | undefined>) => {
    phase = "uploading";
    for (const name of ["out", "video", "captions"] as const) {
      const rel = files[name];
      if (!rel) continue;
      const file = join(W, rel);
      const key = OUTPUT_LIMITS[name];
      const bytes = statSync(file).size;
      if (bytes > ev.limits[key]) throw new OpFailure("limit_exceeded", [{ message: `${key}: ${bytes} bytes, limit ${ev.limits[key]}` }]);
      live();
      await send(name, file);
    }
  };

  let doc: ResultDoc | null = null;
  let unwritten = false;
  try {
    if (event) {
      try {
        done = await within(work(event));
        if (!done.ok) failure = new OpFailure(done.kind, done.diagnostics);
      } catch (e) {
        failure = asFailure(e);
      }
    }
    await stopOp(opChild);
    await unpacking.catch(() => {});
    if (event && done?.ok && !failure) {
      try {
        await within(uploadOutputs(event, done.outputs));
        facts = done.facts;
      } catch (e) {
        failure = asFailure(e);
      }
    }
    clearTimeout(timer);
    stopped = true;
    if (event) capLog(logFile, Math.max(2 * event.limits.log_bytes, 64 << 20));
    redactRuntimeHeaders(logFile);
    const outcome = outcomeLine(failure, W, secrets);
    if (event) capLog(logFile, Math.max(0, event.limits.log_bytes - Buffer.byteLength(outcome)));
    appendFileSync(logFile, outcome);
    try {
      await send("log", logFile);
    } catch (e) {
      failure ??= asFailure(e);
    }
    if (slots.result) {
      doc = buildResult({ echo, commit, fn, elapsedMs: Date.now() - started, outputs, facts, failure, workDir: W, secrets });
      const resultFile = join(W, "result.json");
      writeFileSync(resultFile, JSON.stringify(doc));
      await upload(slots.result, resultFile, "slots.result").catch(() => (unwritten = true));
    }
  } finally {
    clearTimeout(timer);
    wipeTmp();
  }
  console.log(JSON.stringify({ op: echo.op, op_id: echo.op_id, outcome: unwritten ? "result_unwritten" : (failure?.kind ?? "ok"), elapsed_ms: Date.now() - started }));
  return doc;
}

function call(api: string, method: "GET" | "POST", path: string, body?: string): Promise<{ headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(new URL(`http://${api}${path}`), { method }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

export async function main(): Promise<void> {
  const api = process.env.AWS_LAMBDA_RUNTIME_API;
  if (!api) throw new Error("AWS_LAMBDA_RUNTIME_API is not set: the handler runs only inside Lambda");
  if (!["studio", "voice"].includes(process.env.CONCIERGE_VIDEO_FUNCTION ?? "")) throw new Error("CONCIERGE_VIDEO_FUNCTION must be studio or voice");
  if (!/^[0-9a-f]{40}$/.test(process.env.VIDEO_STUDIO_COMMIT ?? "")) throw new Error("VIDEO_STUDIO_COMMIT must be 40 hex");
  wipeTmp();
  for (;;) {
    const next = await call(api, "GET", "/2018-06-01/runtime/invocation/next");
    const id = String(next.headers["lambda-runtime-aws-request-id"]);
    const deadlineMs = Number(next.headers["lambda-runtime-deadline-ms"]);
    let raw: unknown = null;
    try {
      raw = JSON.parse(next.body);
    } catch {}
    const doc = await runOp(raw, deadlineMs).catch(() => process.exit(1));
    await call(api, "POST", `/2018-06-01/runtime/invocation/${encodeURIComponent(id)}/response`, JSON.stringify(doc ?? {}));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
