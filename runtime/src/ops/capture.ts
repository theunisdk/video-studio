import { mkdirSync } from "node:fs";
import { captureSite } from "../../../scripts/capture/site-lib.js";
import { pack } from "../archive.js";
import { OpFailure } from "../failure.js";
import type { OpContext, OpResult } from "./project.js";

export async function capture(ctx: OpContext<{ urls: string[] }>): Promise<OpResult> {
  ctx.status("capturing", 0);
  const urls = ctx.params.urls.map((u) => new URL(u));
  const { pages, failed } = await captureSite("research", urls);
  if (!pages) {
    throw new OpFailure(
      "capture_failed",
      failed.map((f) => {
        const url = urls.find((u) => f.startsWith(`${u.href}: `));
        return { message: url ? `${url.hostname}: ${f.slice(url.href.length + 2)}` : "a page could not be captured" };
      }),
    );
  }
  ctx.status("packing", 0);
  mkdirSync("outputs", { recursive: true });
  await pack(".", ["research"], "outputs/out.tar.gz");
  return { facts: { pages, failed: failed.length }, outputs: { out: "outputs/out.tar.gz" } };
}
