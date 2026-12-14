// Saving one dropped file into a workspace folder. The page gives a plain file name and the bytes; the folder is always the
// session's own (the caller passes it), so no path from a request ever reaches the disk. A file is written under a hidden
// temporary name and only then given its real one, so the harness never sees a half-written PDF, and an existing file is
// never replaced.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage } from "node:http";
import { HttpError } from "./security.ts";
import { checkRelative, DEFAULT_BYTES_MAX_BYTES, FILE_NAME, isDeviceName } from "../workspace.ts";

// A file name is a plain name that ends in .pdf (the only kind the harness reads).

/** The name when it is acceptable (the host's plain-name rule, then the harness's); an HttpError (400) when not. */
function checkFileName(name: unknown): string {
  const bad = (): never => {
    throw new HttpError(400, "Use a plain file name ending in .pdf: letters, digits, spaces, dashes and underscores, up to 128 characters.");
  };
  if (typeof name !== "string" || !FILE_NAME.test(name) || !/\.pdf$/i.test(name) || isDeviceName(name)) return bad();
  try {
    checkRelative(name);
  } catch {
    return bad();
  }
  return name;
}

/** Reads and drops the rest of a request body (up to `limit` bytes, then the connection goes) so an error answer can reach the client. */
export function drain(req: IncomingMessage, limit: number): Promise<void> {
  if (req.readableEnded || req.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let n = 0;
    req.on("data", (chunk: Buffer) => {
      n += chunk.length;
      if (n > limit) req.destroy();
    });
    req.on("end", () => resolve());
    req.on("close", () => resolve());
    req.on("error", () => resolve());
    req.resume();
  });
}

// Removes a file this module made itself (a partial upload); never anything else.
function dropOwn(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // already gone
  }
}

export interface UploadOptions {
  max?: number;
}

/** Saves the request body as `rawName` in `dir`: 201-ready `{name, size}`, or an HttpError (400, 409, 411, 413). */
export async function saveUpload(req: IncomingMessage, dir: string, rawName: unknown, o: UploadOptions = {}): Promise<{ name: string; size: number }> {
  const max = o.max ?? DEFAULT_BYTES_MAX_BYTES;
  const name = checkFileName(rawName);
  const declared = req.headers["content-length"];
  const len = declared === undefined ? NaN : Number(declared);
  if (!Number.isInteger(len) || len < 0) throw new HttpError(411, "Send the file with its length.");
  if (len === 0) throw new HttpError(400, "That file is empty.");
  if (len > max) throw new HttpError(413, `That file is too large (the limit is ${Math.floor(max / (1024 * 1024))} MB).`);
  const target = path.join(dir, name);
  if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new HttpError(409, "A file with that name is already in the workspace.");

  // The whole body is always read (it is at most `max`), even when it turns out not to be a PDF, so the answer reaches the page.
  const temp = path.join(dir, `.upload-${crypto.randomBytes(8).toString("hex")}.part`);
  let size = 0;
  let head = Buffer.alloc(0);
  let problem: HttpError | undefined;
  const notPdf = () => new HttpError(400, "That file is not a PDF.");
  const guard = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (problem) return cb();
      if (head.length < 5) {
        head = Buffer.concat([head, chunk.subarray(0, 5 - head.length)]);
        if (head.length >= 5 && head.toString("latin1") !== "%PDF-") problem = notPdf();
      }
      if (problem) return cb();
      cb(null, chunk);
    },
    flush(cb) {
      if (!problem && head.length < 5) problem = notPdf();
      cb();
    },
  });
  try {
    await pipeline(req, guard, fs.createWriteStream(temp, { flags: "wx" }));
  } catch (err) {
    dropOwn(temp);
    throw err;
  }
  if (problem) {
    dropOwn(temp);
    throw problem;
  }
  try {
    fs.linkSync(temp, target); // fails when the name appeared meanwhile: nothing is ever replaced
    dropOwn(temp);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST" || fs.lstatSync(target, { throwIfNoEntry: false })) {
      dropOwn(temp);
      throw new HttpError(409, "A file with that name is already in the workspace.");
    }
    try {
      fs.renameSync(temp, target); // a file system without hard links
    } catch (err2) {
      dropOwn(temp);
      throw err2;
    }
  }
  return { name, size };
}
