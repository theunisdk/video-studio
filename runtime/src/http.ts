import { createWriteStream, openAsBlob } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebStream } from "node:stream/web";
import { OpFailure } from "./failure.js";
import type { Slot } from "./event.js";

const EXPIRED = /expired/i;

async function reject(res: Response, name: string): Promise<never> {
  const body = res.status === 403 ? await res.text().catch(() => "") : "";
  if (EXPIRED.test(body)) throw new OpFailure("url_expired", [{ message: name }]);
  throw new OpFailure("internal");
}

export async function download(
  url: string,
  dest: string,
  name: string,
  maxBytes?: { key: string; limit: number },
): Promise<void> {
  try {
    const res = await fetch(url);
    if (!res.ok || !res.body) return await reject(res, name);
    let seen = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length;
        if (maxBytes && seen > maxBytes.limit) cb(new OpFailure("limit_exceeded", [{ message: `${maxBytes.key}: ${seen}+ bytes, over the limit of ${maxBytes.limit}` }]));
        else cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as WebStream), counter, createWriteStream(dest));
  } catch (e) {
    throw e instanceof OpFailure ? e : new OpFailure("internal");
  }
}

export async function upload(slot: Slot, file: string, name: string): Promise<void> {
  try {
    const form = new FormData();
    for (const [k, v] of Object.entries(slot.fields)) form.append(k, v);
    form.append("file", await openAsBlob(file), "file");
    const res = await fetch(slot.url, { method: "POST", body: form });
    if (!res.ok) await reject(res, name);
  } catch (e) {
    throw e instanceof OpFailure ? e : new OpFailure("internal");
  }
}
