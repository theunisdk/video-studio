import { z } from "zod";
import { OpFailure, type Diagnostic } from "./failure.js";

export type Op = "capture" | "voice" | "stills" | "render";

const nonNegInt = z.int().nonnegative();
const slot = z.strictObject({
  url: z.url(),
  fields: z.record(z.string(), z.string()),
  max_bytes: z.int().positive(),
});
export type Slot = z.infer<typeof slot>;

const LIMIT_KEYS = [
  "capture_urls",
  "archive_bytes",
  "archive_unpacked_bytes",
  "archive_entries",
  "stills_frames",
  "function_timeout_s",
  "max_duration_s",
  "voice_characters",
  "out_bytes",
  "log_bytes",
  "status_bytes",
] as const;
type LimitKey = (typeof LIMIT_KEYS)[number] | "video_bytes" | "captions_bytes";
export type Limits = Record<LimitKey, number>;

const limitShape = (render: boolean) =>
  Object.fromEntries([...LIMIT_KEYS, ...(render ? ["video_bytes", "captions_bytes"] : [])].map((k) => [k, nonNegInt]));
const slotShape = (render: boolean) =>
  Object.fromEntries(["status", "result", "log", "out", ...(render ? ["video", "captions"] : [])].map((k) => [k, slot]));

const getUrl = z.url();


const renderInput = z.strictObject({ archive: getUrl, research: getUrl.optional(), voice: getUrl.optional() });

const base = <O extends Op, P extends z.ZodType, I extends z.ZodType>(op: O, params: P, input: I) =>
  z.strictObject({
    contract: z.literal("concierge-video/1"),
    op: z.literal<O>(op),
    op_id: z.string().regex(/^op_[0-9]{2}$/),
    project_id: z.string().regex(/^vp_[a-z2-7]{26}$/),
    voice: z.enum(["kokoro", "elevenlabs"]),
    params,
    input,
    slots: z.strictObject(slotShape(op === "render")),
    limits: z.strictObject(limitShape(op === "render")),
  });

const schema = z.discriminatedUnion("op", [
  base(
    "capture",
    z.strictObject({ urls: z.array(z.url({ protocol: /^https$/ })).min(1) }),
    z.strictObject({}),
  ),
  base("voice", z.strictObject({}), z.strictObject({ archive: getUrl, voice: getUrl.optional() })),
  base("stills", z.strictObject({ frames: z.array(z.int()).optional() }), renderInput),
  base("render", z.strictObject({ version: z.int().positive() }), renderInput),
]);

type Typed<E> = E extends unknown
  ? Omit<E, "limits" | "slots"> & {
      limits: Limits;
      slots: Record<"status" | "result" | "log" | "out", Slot> & Partial<Record<"video" | "captions", Slot>>;
    }
  : never;
export type VideoEvent = Typed<z.infer<typeof schema>>;

const ALLOWED: Record<"studio" | "voice", Op[]> = {
  studio: ["capture", "stills", "render"],
  voice: ["voice"],
};

const str = (v: unknown) => (typeof v === "string" ? v : "");

export function parseEvent(
  raw: unknown,
  fn: "studio" | "voice",
): { event: VideoEvent } | { failure: OpFailure; echo: { op: string; op_id: string } } {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const echo = { op: str(o.op), op_id: str(o.op_id) };
  const fail = (kind: "invalid_event" | "limit_exceeded" | "op_not_allowed", diagnostics: Diagnostic[]) => ({
    failure: new OpFailure(kind, diagnostics),
    echo,
  });

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return fail(
      "invalid_event",
      parsed.error.issues.map((i) => {
        const path = i.path.join(".") || "(event)";
        const keys = i.code === "unrecognized_keys" ? `: ${i.keys.join(", ")}` : "";
        return { message: `${path}: ${i.message}${keys}` };
      }),
    );
  }
  const event = parsed.data as VideoEvent;

  if (!ALLOWED[fn].includes(event.op)) {
    return fail("op_not_allowed", [{ message: `op ${event.op} is not served by the ${fn} function` }]);
  }
  if (event.op === "capture" && event.params.urls.length > event.limits.capture_urls) {
    return fail("limit_exceeded", [
      { message: `capture_urls: ${event.params.urls.length} urls, limit ${event.limits.capture_urls}` },
    ]);
  }
  if (event.op === "stills" && (event.params.frames?.length ?? 0) > event.limits.stills_frames) {
    return fail("limit_exceeded", [
      { message: `stills_frames: ${event.params.frames?.length} frames, limit ${event.limits.stills_frames}` },
    ]);
  }
  return { event };
}

export function resultSlot(raw: unknown): Slot | null {
  const slots = (raw as { slots?: { result?: unknown } } | null | undefined)?.slots;
  const r = slot.safeParse(slots?.result);
  return r.success ? r.data : null;
}
