import { readFileSync, writeFileSync } from "node:fs";

export function capLog(file: string, maxBytes: number): void {
  const buf = readFileSync(file);
  if (buf.length <= maxBytes) return;
  const marker = (n: number) => Buffer.from(`\n[… ${n} bytes cut …]\n`);
  const budget = Math.max(0, maxBytes - marker(buf.length).length);
  const head = Math.ceil(budget / 2);
  const tail = budget - head;
  writeFileSync(file, Buffer.concat([buf.subarray(0, head), marker(buf.length - budget), buf.subarray(buf.length - tail)]));
}

// Remotion logs the headers of a page request it saw fail, and the Runtime API's carry the function's ARN and trace id.
export function redactRuntimeHeaders(file: string): void {
  const text = readFileSync(file, "latin1");
  const out = text.replace(/("Lambda-Runtime-[A-Za-z-]+"\s*:\s*)"(?:[^"\\\n]|\\.)*"/gi, '$1"<redacted>"');
  if (out !== text) writeFileSync(file, out, "latin1");
}
