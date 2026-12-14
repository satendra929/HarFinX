// The request checks of the host: who may call it and how. Pure helpers plus a bounded JSON body reader. The host listens on
// 127.0.0.1 only; these checks stop other websites (DNS rebinding, cross-site requests) and other programs without the token.
import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";

/** An error that becomes an HTTP answer: the status and a short message for the page. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const digest = (s: string) => crypto.createHash("sha256").update(s).digest();

/** Compares in constant time; a token of another length is simply wrong (hashing makes the lengths equal). */
function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== "string") return false;
  return crypto.timingSafeEqual(digest(provided), digest(expected));
}

const allowedHosts = (port: number): string[] => [`127.0.0.1:${port}`, `localhost:${port}`];

/**
 * Throws an HttpError for a request that must not go on. Every request: the Host header must be one of ours (DNS rebinding),
 * an Origin (sent by browsers on cross-site and on POST requests) must be ours, and Sec-Fetch-Site may not say cross-site.
 * `api` requests also need the token header and, when they are POST, a JSON content type (which forces a CORS preflight in
 * any other website's request, and nothing here answers a preflight).
 */
export function checkRequest(req: IncomingMessage, o: { port: number; token: string; api: boolean; upload?: boolean }): void {
  const hosts = allowedHosts(o.port);
  if (!hosts.includes((req.headers.host ?? "").toLowerCase())) throw new HttpError(403, "Forbidden.");
  const origin = req.headers.origin;
  if (origin !== undefined && !hosts.some((h) => origin.toLowerCase() === `http://${h}`)) throw new HttpError(403, "Forbidden.");
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") throw new HttpError(403, "Forbidden.");
  if (!o.api) return;
  const given = req.headers["x-ui-token"];
  if (!tokenMatches(typeof given === "string" ? given : undefined, o.token)) throw new HttpError(401, "Unauthorized.");
  // A file upload is raw bytes; like JSON, that type is not one a plain cross-site form can send.
  const wanted = o.upload ? /^application\/octet-stream\s*(;|$)/i : /^application\/json\s*(;|$)/i;
  if (req.method === "POST" && !wanted.test(req.headers["content-type"] ?? "")) throw new HttpError(415, o.upload ? "Send the file as application/octet-stream." : "Send JSON.");
}

const MAX_BODY_BYTES = 64 * 1024;

/**
 * The JSON object in a request body, at most `max` bytes. Anything else is a 400, or a 413 when too big: a body over the limit
 * is read and dropped (up to ten times the limit, then the connection goes) so the answer can still reach the client.
 */
export function readJson(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max * 10) return void req.destroy();
      if (size <= max) chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      if (size > max) return reject(new HttpError(413, "That request is too large."));
      let value: unknown;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        return reject(new HttpError(400, "Send a JSON object."));
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) return reject(new HttpError(400, "Send a JSON object."));
      resolve(value as Record<string, unknown>);
    });
  });
}
