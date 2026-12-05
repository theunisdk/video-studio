import { readdirSync } from "node:fs";
import { pack } from "../archive.js";
import { prepare, stillsTo, type OpContext, type OpResult } from "./project.js";

export async function stills(ctx: OpContext<{ frames?: number[] }>): Promise<OpResult> {
  const p = await prepare(ctx, ctx.params.frames);
  ctx.status("stills", 0);
  await stillsTo(p, "outputs/stills");
  ctx.status("packing", 0);
  const files = readdirSync("outputs/stills").filter((f) => /^f\d+\.jpg$/.test(f) || f === "contact.jpg");
  await pack("outputs/stills", files, "outputs/out.tar.gz");
  return { facts: { frames: p.frames.length }, outputs: { out: "outputs/out.tar.gz" } };
}
