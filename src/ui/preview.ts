// Showing a workspace PDF in the page, and serving the viewer library's own files. Nothing from a request ever becomes a path
// on its own: a PDF name is checked segment by segment and must stay inside the session's workspace folder (no links, no
// hidden names), and the library files come from a table built once at start from fixed folder names.
import fs from "node:fs";
import path from "node:path";
import type { ServerResponse } from "node:http";
import { HttpError } from "./security.ts";
import { checkRelative, DEFAULT_BYTES_MAX_BYTES, FILE_NAME, fold, isDeviceName } from "../workspace.ts";

/** The name split into folder and file names (the host's plain-name rule, then the harness's), or an HttpError (400). */
function checkPdfName(name: unknown): string[] {
  const bad = (): never => {
    throw new HttpError(400, "That is not a PDF name the preview can open.");
  };
  if (typeof name !== "string" || name.length === 0 || name.length > 400) return bad();
  const segments = name.split("/");
  if (segments.length > 8) return bad();
  for (const s of segments) if (!FILE_NAME.test(s) || s.includes("..") || isDeviceName(s)) return bad();
  if (!/\.pdf$/i.test(segments[segments.length - 1])) return bad();
  try {
    checkRelative(name);
  } catch {
    return bad();
  }
  return segments;
}

/** The real path and size of a workspace PDF, or an HttpError: 400 (bad name), 404 (not there, or reached through a link), 413 (too big). */
export function findPdf(dir: string, rawName: unknown, o: { max?: number } = {}): { file: string; size: number } {
  const segments = checkPdfName(rawName);
  const missing = () => new HttpError(404, "That file is not in this workspace.");
  const target = path.join(dir, ...segments);
  let real: string;
  let root: string;
  try {
    root = fs.realpathSync.native(dir);
    real = fs.realpathSync.native(target);
  } catch {
    throw missing();
  }
  // A link or junction anywhere on the way makes the real path differ from the plain one: refused like a missing file.
  if (fold(real) !== fold(path.join(root, ...segments))) throw missing();
  const st = fs.statSync(real, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.size === 0) throw missing();
  const max = o.max ?? DEFAULT_BYTES_MAX_BYTES;
  if (st.size > max) throw new HttpError(413, `That PDF is too large to preview (the limit is ${Math.floor(max / (1024 * 1024))} MB).`);
  return { file: real, size: st.size };
}

/** Sends the PDF's bytes. The type is a download type, so a browser that is sent here directly saves it instead of showing it. */
export function sendPdf(res: ServerResponse, found: { file: string; size: number }, headers: Record<string, string>): void {
  res.writeHead(200, { ...headers, "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=\"source.pdf\"", "Content-Length": found.size });
  const stream = fs.createReadStream(found.file);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

// ---- the viewer library (pdf.js): the few files the page needs, by fixed folder
const FIXED: [url: string, rel: string][] = [
  ["/vendor/pdf.min.mjs", "build/pdf.min.mjs"],
  ["/vendor/pdf.worker.min.mjs", "build/pdf.worker.min.mjs"],
];
const FOLDERS = ["cmaps", "standard_fonts", "iccs"]; // character maps, the 14 standard fonts, a colour profile
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export interface VendorFile {
  file: string;
  type: string;
}

/** url path -> file, for the pdf.js package folder; empty when the package is not installed (the preview is then off). */
export function vendorTable(pkgDir: string | undefined): Map<string, VendorFile> {
  const table = new Map<string, VendorFile>();
  if (!pkgDir) return table;
  const type = (name: string) => (/\.m?js$/.test(name) ? "text/javascript; charset=utf-8" : "application/octet-stream");
  for (const [url, rel] of FIXED) {
    const file = path.join(pkgDir, rel);
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) table.set(url, { file, type: type(rel) });
  }
  for (const folder of FOLDERS) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(pkgDir, folder));
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(pkgDir, folder, name);
      if (PLAIN.test(name) && fs.statSync(file, { throwIfNoEntry: false })?.isFile()) table.set(`/vendor/${folder}/${name}`, { file, type: type(name) });
    }
  }
  // without the viewer script and its worker nothing else is useful
  if (!table.has("/vendor/pdf.min.mjs") || !table.has("/vendor/pdf.worker.min.mjs")) table.clear();
  return table;
}
