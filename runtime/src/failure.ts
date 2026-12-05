export type FailureKind =
  | "invalid_project"
  | "guide_mismatch"
  | "too_long"
  | "compile_error"
  | "bundle_error"
  | "render_error"
  | "qa_failed"
  | "capture_failed"
  | "voice_unavailable"
  | "voice_failed"
  | "url_expired"
  | "limit_exceeded"
  | "timeout"
  | "invalid_event"
  | "op_not_allowed"
  | "internal";

export type Diagnostic = { file?: string; line?: number; col?: number; code?: string; message: string };

export class OpFailure extends Error {
  constructor(
    public kind: FailureKind,
    public diagnostics: Diagnostic[] = [],
  ) {
    super(diagnostics[0]?.message ?? kind);
  }
}

const MAX_ITEMS = 30;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const positiveInt = (n: unknown) => (typeof n === "number" && Number.isInteger(n) && n > 0 ? n : undefined);

export function scrubDiagnostics(items: Diagnostic[], workDir: string, secrets: string[] = []): Diagnostic[] {
  const root = escape(workDir.replace(/\/+$/, ""));
  const prefixes = [new RegExp(`${root}/videos/[^/\\s]+/`, "g"), new RegExp(`${root}/`, "g")];
  const hide = (s: string) => secrets.reduce((acc, k) => (k ? acc.split(k).join("<secret>") : acc), s);
  const strip = (s: string) =>
    prefixes.reduce((acc, re) => acc.replace(re, ""), hide(s).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")).replace(/\s+/g, " ").trim();

  return items.slice(0, MAX_ITEMS).map((d) => {
    const message = strip(String(d.message))
      .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
      .replace(/(?<![\w.])\/[^\s'"]+/g, "<path>")
      .slice(0, 500);
    const out: Diagnostic = { message };
    const file = typeof d.file === "string" ? strip(d.file).slice(0, 200) : "";
    if (file && !file.startsWith("/") && !file.split("/").includes("..") && /^[A-Za-z0-9._/-]+$/.test(file)) out.file = file;
    const code = typeof d.code === "string" ? hide(d.code).slice(0, 32) : "";
    if (code && /^[A-Za-z0-9_-]+$/.test(code)) out.code = code;
    const line = positiveInt(d.line);
    if (line) out.line = line;
    const col = positiveInt(d.col);
    if (col) out.col = col;
    return out;
  });
}
