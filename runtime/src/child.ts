import type { Limits, Op } from "./event.js";
import { OpFailure } from "./failure.js";
import { capture } from "./ops/capture.js";
import type { OpContext, OpResult } from "./ops/project.js";
import { render } from "./ops/render.js";
import { stills } from "./ops/stills.js";
import { voice } from "./ops/voice.js";

type Request = { op: Op; params: unknown; limits: Limits; voice: "kokoro" | "elevenlabs"; commit: string; elevenLabsKey?: string };

const OPS = { capture, voice, stills, render } as Record<Op, (ctx: OpContext<unknown>) => Promise<OpResult>>;

const send = (message: object) => process.send!(message);

process.once("message", async (req: Request) => {
  let done: object;
  try {
    const { facts, outputs } = await OPS[req.op]({
      params: req.params,
      limits: req.limits,
      voice: req.voice,
      commit: req.commit,
      elevenLabsKey: req.elevenLabsKey,
      status: (phase, percent = 0) => send({ type: "status", phase, percent }),
    });
    done = { type: "done", ok: true, facts, outputs };
  } catch (e) {
    if (e instanceof OpFailure) {
      done = { type: "done", ok: false, kind: e.kind, diagnostics: e.diagnostics };
    } else {
      console.error((e as Error)?.message ?? String(e));
      done = { type: "done", ok: false, kind: "internal", diagnostics: [] };
    }
  }
  process.send!(done, undefined, {}, () => process.exit(0));
});
