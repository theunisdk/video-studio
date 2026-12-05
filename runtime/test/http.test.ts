import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { download, upload } from "../src/http.js";
import { OpFailure } from "../src/failure.js";

let server: http.Server;
let base = "";
let dir = "";
let posted: { names: string[]; file: string } | null = null;

const expiredXml = "<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>";
const deniedXml = "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>";

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "http-test-"));
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "";
      if (req.method === "POST") {
        const body = Buffer.concat(chunks).toString("latin1");
        if (url === "/up-expired") {
          res.writeHead(403).end("<Error><Message>Invalid according to Policy: Policy expired.</Message></Error>");
          return;
        }
        if (url === "/up-denied") {
          res.writeHead(403).end(deniedXml);
          return;
        }
        const names = [...body.matchAll(/Content-Disposition: form-data; name="([^"]+)"/g)].map((m) => m[1]);
        const file = body.split("\r\n\r\n").slice(-1)[0].split("\r\n--")[0];
        posted = { names, file };
        res.writeHead(204).end();
        return;
      }
      if (url === "/ok") res.writeHead(200).end("hello bytes");
      else if (url === "/expired") res.writeHead(403).end(expiredXml);
      else if (url === "/denied") res.writeHead(403).end(deniedXml);
      else if (url === "/big") res.writeHead(200).end(Buffer.alloc(100, 1));
      else if (url === "/truncated") {
        res.writeHead(200, { "content-length": "100" });
        res.write("short");
        setTimeout(() => res.destroy(), 20);
      } else res.writeHead(404).end("nope");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function failure(p: Promise<unknown>): Promise<OpFailure> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof OpFailure, String(e));
    return e;
  }
  assert.fail("expected OpFailure");
}

test("download writes the bytes", async () => {
  const dest = path.join(dir, "ok.bin");
  await download(`${base}/ok`, dest, "input.archive");
  assert.equal(readFileSync(dest, "utf8"), "hello bytes");
});

test("download 403 expired is url_expired naming the input", async () => {
  const f = await failure(download(`${base}/expired`, path.join(dir, "a"), "input.research"));
  assert.equal(f.kind, "url_expired");
  assert.deepEqual(f.diagnostics, [{ message: "input.research" }]);
});

test("download other 403 is internal", async () => {
  const f = await failure(download(`${base}/denied`, path.join(dir, "b"), "input.archive"));
  assert.equal(f.kind, "internal");
});

test("download 404 is internal", async () => {
  const f = await failure(download(`${base}/missing`, path.join(dir, "c"), "input.archive"));
  assert.equal(f.kind, "internal");
});

test("download to a closed port is internal", async () => {
  const f = await failure(download("http://127.0.0.1:1/x", path.join(dir, "d"), "input.archive"));
  assert.equal(f.kind, "internal");
});

test("download truncated body is internal", async () => {
  const f = await failure(download(`${base}/truncated`, path.join(dir, "e"), "input.archive"));
  assert.equal(f.kind, "internal");
});

test("download past maxBytes is limit_exceeded naming the key, the value and the limit", async () => {
  const f = await failure(
    download(`${base}/big`, path.join(dir, "f"), "input.archive", { key: "archive_bytes", limit: 50 }),
  );
  assert.equal(f.kind, "limit_exceeded");
  const m = /^archive_bytes: (\d+)\+ bytes, over the limit of 50$/.exec(f.diagnostics[0].message);
  assert.ok(m && Number(m[1]) > 50, f.diagnostics[0].message);
});

test("download within maxBytes succeeds", async () => {
  await download(`${base}/ok`, path.join(dir, "g"), "input.archive", { key: "archive_bytes", limit: 11 });
});

test("upload sends fields in order before file", async () => {
  const src = path.join(dir, "up.bin");
  writeFileSync(src, "payload-bytes");
  await upload({ url: `${base}/up`, fields: { key: "k/1", policy: "p", "x-amz-signature": "s" }, max_bytes: 100 }, src, "slots.out");
  assert.deepEqual(posted?.names, ["key", "policy", "x-amz-signature", "file"]);
  assert.equal(posted?.file, "payload-bytes");
});

test("upload expired policy is url_expired naming the slot", async () => {
  const src = path.join(dir, "up2.bin");
  writeFileSync(src, "x");
  const f = await failure(upload({ url: `${base}/up-expired`, fields: { key: "k" }, max_bytes: 10 }, src, "slots.out"));
  assert.equal(f.kind, "url_expired");
  assert.deepEqual(f.diagnostics, [{ message: "slots.out" }]);
});

test("upload other 403 and network error are internal", async () => {
  const src = path.join(dir, "up3.bin");
  writeFileSync(src, "x");
  const a = await failure(upload({ url: `${base}/up-denied`, fields: {}, max_bytes: 10 }, src, "slots.out"));
  assert.equal(a.kind, "internal");
  const b = await failure(upload({ url: "http://127.0.0.1:1/", fields: {}, max_bytes: 10 }, src, "slots.out"));
  assert.equal(b.kind, "internal");
});
