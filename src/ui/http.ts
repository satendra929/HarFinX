// The HTTP host: serves the page, answers the API calls and relays each session's events as one SSE stream. It holds no
// session logic (that is sessions.ts); the harness is reached through the session factory, the workspace rules and the file list.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { checkRequest, HttpError, readJson } from "./security.ts";
import { createWorkspaces } from "./workspaces.ts";
import { createSessions, type SessionFactory, type Stream } from "./sessions.ts";
import { drain, saveUpload } from "./upload.ts";
import { findPdf, sendPdf, vendorTable } from "./preview.ts";
import { DEFAULT_BYTES_MAX_BYTES, openWorkspace } from "../workspace.ts";
import type { ModelChoice } from "../config.ts";
import type { ModelCatalog } from "../modelCatalog.ts";

export interface HostOptions {
  sessionFactory: SessionFactory;
  workspacesRoot: string;
  /** The models a session may start on (src/modelCatalog.ts), listed for the page and checked when a session opens. */
  models?: () => Promise<ModelCatalog>;
  token: string;
  /** The folder holding the page files (index.html, app.js, markdown.js, preview.js, style.css). */
  webDir: string;
  maxSessions?: number;
  /** Largest file the page may drop into a workspace (default 50 MB). */
  maxUploadBytes?: number;
  /** The folder of the installed pdf.js package; without it the page cannot show PDFs (everything else works). */
  vendorDir?: string;
  /** Largest PDF the page may open in the preview (default 50 MB). */
  maxPreviewBytes?: number;
  closeAfterMs?: number;
  orphanMs?: number;
  pingMs?: number;
  log?: (message: string) => void;
}

// The page is a few fixed files: no path from a request ever reaches the disk.
const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/preview.js": { file: "preview.js", type: "text/javascript; charset=utf-8" },
  "/markdown.js": { file: "markdown.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

const SECURITY_HEADERS: Record<string, string> = {
  // worker-src and data: fonts are what the PDF viewer needs; there is no eval and no wasm.
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export function createHost(o: HostOptions) {
  const log = o.log ?? ((m: string) => console.error(m));
  const workspaces = createWorkspaces(o.workspacesRoot);
  const sessions = createSessions({
    factory: o.sessionFactory,
    workspaces,
    log,
    ...(o.maxSessions !== undefined ? { maxSessions: o.maxSessions } : {}),
    ...(o.closeAfterMs !== undefined ? { closeAfterMs: o.closeAfterMs } : {}),
    ...(o.orphanMs !== undefined ? { orphanMs: o.orphanMs } : {}),
  });
  const vendor = vendorTable(o.vendorDir);
  const pingMs = o.pingMs ?? 15_000;
  let port = 0;

  /** The files of a workspace as the harness lists them (links and dot-names are skipped). */
  const listOf = (dir: string) => {
    const l = openWorkspace(dir).list();
    return { files: l.files, truncated: l.truncated };
  };

  const send = (res: http.ServerResponse, status: number, body?: unknown): void => {
    const text = body === undefined ? "" : JSON.stringify(body);
    res.writeHead(status, { ...SECURITY_HEADERS, ...(text ? { "Content-Type": "application/json; charset=utf-8" } : {}), "Content-Length": Buffer.byteLength(text) });
    res.end(text);
  };

  /** The model a page asked for, only if it is in the list as it stands now; nothing from the request reaches the settings otherwise. */
  async function modelChoice(provider: unknown, model: unknown): Promise<ModelChoice | undefined> {
    if (provider === undefined && model === undefined) return undefined; // the settings' own model
    if (typeof provider !== "string" || typeof model !== "string" || !o.models) throw new HttpError(400, "Pick a model from the list.");
    const hit = (await o.models()).models.find((m) => m.provider === provider && m.model === model);
    if (!hit) throw new HttpError(400, "That model is not available. Pick one from the list.");
    return { provider: hit.provider, model: hit.model };
  }

  async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
    const method = req.method ?? "GET";
    if (parts[1] === "workspaces" && parts.length === 2 && method === "GET") return send(res, 200, { workspaces: workspaces.list() });
    if (parts[1] === "models" && parts.length === 2 && method === "GET") return send(res, 200, o.models ? await o.models() : { models: [], default: null, notes: [] });
    if (parts[1] !== "sessions") throw new HttpError(404, "Not found.");
    if (parts.length === 2 && method === "GET") return send(res, 200, { sessions: sessions.list() });
    if (parts.length === 2 && method === "POST") {
      const body = await readJson(req);
      return send(res, 201, sessions.open(body.workspace, body.create === true, await modelChoice(body.provider, body.model)));
    }
    const id = parts[2] ?? "";
    const action = parts[3];
    if (parts.length === 3 && method === "DELETE") {
      await sessions.close(id);
      return send(res, 204);
    }
    if (action === "ask" && parts.length === 4 && method === "POST") {
      const body = await readJson(req);
      sessions.ask(id, body.text);
      return send(res, 202, {});
    }
    if (action === "stop" && parts.length === 4 && method === "POST") {
      await readJson(req);
      return send(res, 200, sessions.stop(id));
    }
    if (action === "files" && parts.length === 4 && method === "GET") return send(res, 200, listOf(sessions.workspaceDir(id)));
    if (action === "files" && parts.length === 4 && method === "POST") {
      const max = o.maxUploadBytes ?? DEFAULT_BYTES_MAX_BYTES;
      try {
        const saved = await saveUpload(req, sessions.workspaceDir(id), url.searchParams.get("name"), { max });
        return send(res, 201, saved);
      } catch (err) {
        await drain(req, max * 2); // an early refusal still lets the page read the answer
        throw err;
      }
    }
    if (action === "pdf" && parts.length === 4 && method === "GET") {
      const found = findPdf(sessions.workspaceDir(id), url.searchParams.get("name"), { max: o.maxPreviewBytes ?? DEFAULT_BYTES_MAX_BYTES });
      return sendPdf(res, found, SECURITY_HEADERS);
    }
    if (action === "events" && parts.length === 4 && method === "GET") return events(res, id);
    throw new HttpError(404, "Not found.");
  }

  function events(res: http.ServerResponse, id: string): void {
    let ping: NodeJS.Timeout | undefined;
    const dead = () => res.destroyed || res.writableEnded;
    const stream: Stream = {
      write: (chunk) => {
        if (!dead()) res.write(chunk);
      },
      end: () => {
        if (!res.writableEnded) res.end();
      },
      get dead() {
        return dead();
      },
    };
    const detach = sessions.attach(id, stream); // a missing or closing session is a 404 before any header is sent
    res.on("error", () => {}); // a write to a gone client must never reach the process
    res.on("close", () => {
      clearInterval(ping);
      detach();
    });
    res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive" });
    res.write(": ok\n\n"); // the page knows the stream is open; events cannot be lost before this
    ping = setInterval(() => stream.write(": ping\n\n"), pingMs); // also finds dead clients
    ping.unref?.();
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const isApi = url.pathname.startsWith("/api/");
        const isUpload = req.method === "POST" && /^\/api\/sessions\/[^/]+\/files$/.test(url.pathname);
        checkRequest(req, { port, token: o.token, api: isApi, upload: isUpload });
        if (isApi) return await api(req, res, url);
        const lib = req.method === "GET" ? vendor.get(url.pathname) : undefined;
        if (lib) {
          const body = fs.readFileSync(lib.file);
          res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": lib.type, "Content-Length": body.length });
          return void res.end(body);
        }
        const page = STATIC[url.pathname];
        if (!page || req.method !== "GET") throw new HttpError(404, "Not found.");
        const body = fs.readFileSync(path.join(o.webDir, page.file));
        res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": page.type, "Content-Length": body.length });
        res.end(body);
      } catch (err) {
        if (res.headersSent) return void res.end();
        if (err instanceof HttpError) return send(res, err.status, { error: err.message });
        log(`request failed: ${err instanceof Error ? err.message : String(err)}`);
        send(res, 500, { error: "Something went wrong." });
      }
    })();
  });

  return {
    /** Listens on 127.0.0.1 (port 0 picks a free one). */
    start(wanted = 0): Promise<{ port: number }> {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(wanted, "127.0.0.1", () => {
          port = (server.address() as AddressInfo).port;
          resolve({ port });
        });
      });
    },
    /** Closes every session (a running question is stopped), then the server. */
    async stop(): Promise<void> {
      await sessions.closeAll();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    sessions,
    workspaces,
  };
}
