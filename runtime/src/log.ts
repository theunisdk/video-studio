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
