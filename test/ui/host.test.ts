// The host with a fake session: security, workspaces, session rules, the event stream and the close timers.
// Each run leaves its temporary folder in the system temp folder (nothing is deleted by the tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost } from "../../src/ui/http.ts";
import type { HostSession } from "../../src/ui/sessions.ts";
import type { ModelCatalog } from "../../src/modelCatalog.ts";

const TOKEN = "test-token-0123456789";
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "harfinx-ui-host-")));
const webDir = path.join(base, "web");
fs.mkdirSync(webDir);
fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>t</title>");
fs.writeFileSync(path.join(webDir, "app.js"), "// app");
fs.writeFileSync(path.join(webDir, "preview.js"), "// preview");
fs.writeFileSync(path.join(webDir, "markdown.js"), "// markdown");
fs.writeFileSync(path.join(webDir, "style.css"), "/* css */");

interface Fake {
  session: HostSession;
  emit(e: unknown): void;
  closed: number;
  asked: string[];
  stopCalls: number;
  busy: boolean;
  stopWorksAfter: number;
  askFails?: boolean;
  /** The model the page chose when it opened the session (none: the settings' own). */
  model?: { provider: string; model: string };
}

function rig(opts: { maxSessions?: number; closeAfterMs?: number; orphanMs?: number; maxUploadBytes?: number; maxPreviewBytes?: number; vendorDir?: string; models?: () => Promise<ModelCatalog> } = {}) {
  const root = path.join(base, `root-${Math.random().toString(36).slice(2)}`);
  const fakes: Fake[] = [];
  const logs: string[] = [];
  let n = 0;
  const host = createHost({
    sessionFactory: ({ onEvent, model }) => {
      const f = { closed: 0, asked: [] as string[], stopCalls: 0, busy: false, stopWorksAfter: 1, ...(model ? { model } : {}) } as Fake;
      f.emit = onEvent;
      f.session = {
        id: `s${++n}`,
        info: { provider: model?.provider ?? "ollama", modelIsLocal: (model?.provider ?? "ollama") === "ollama" },
        engine: {
          get busy() {
            return f.busy;
          },
          modelId: () => model?.model ?? "fake-model",
          ask: (text: string) => {
            f.asked.push(text);
            if (f.askFails) return Promise.reject(new Error("boom"));
            f.busy = true;
            return Promise.resolve(true);
          },
          stop: () => ++f.stopCalls >= f.stopWorksAfter,
        },
        close: () => {
          f.closed++;
          return Promise.resolve();
        },
      };
      fakes.push(f);
      return f.session;
    },
    workspacesRoot: root,
    token: TOKEN,
    webDir,
    pingMs: 60_000,
    log: (m) => void logs.push(m),
    ...opts,
  });
  return { host, fakes, logs, root };
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}
function call(port: number, method: string, url: string, o: { headers?: Record<string, string>; body?: string | Buffer; token?: string | null; host?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}`, ...(o.token === null ? {} : { "x-ui-token": o.token ?? TOKEN }), ...o.headers };
    if (o.body !== undefined) headers["content-type"] ??= "application/json";
    const req = http.request({ host: "127.0.0.1", port, method, path: url, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: any;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}
const post = (port: number, url: string, body: unknown, o: Parameters<typeof call>[3] = {}) => call(port, "POST", url, { body: JSON.stringify(body), ...o });

/** Opens an SSE stream; `events()` returns the data frames received so far. */
function stream(port: number, id: string): Promise<{ events: () => any[]; raw: () => string; close: () => void; res: http.IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: `/api/sessions/${id}/events`, headers: { host: `127.0.0.1:${port}`, "x-ui-token": TOKEN } }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (raw += c));
      res.on("error", () => {});
      if (res.statusCode !== 200) return reject(new Error(`status ${res.statusCode}`));
      const poll = setInterval(() => {
        if (raw.includes(": ok")) {
          clearInterval(poll);
          resolve({
            events: () => raw.split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6))),
            raw: () => raw,
            close: () => req.destroy(),
            res,
          });
        }
      }, 5);
    });
    req.on("error", () => {});
    req.end();
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(5);
  }
}

async function started(opts: Parameters<typeof rig>[0] = {}) {
  const r = rig(opts);
  const { port } = await r.host.start(0);
  return { ...r, port };
}

// ---- security

test("the Host header must be ours; the page and the API refuse another one", async () => {
  const { host, port } = await started();
  try {
    assert.equal((await call(port, "GET", "/", { host: "evil.example:80", token: null })).status, 403);
    assert.equal((await call(port, "GET", "/api/sessions", { host: "evil.example:80" })).status, 403);
    assert.equal((await call(port, "GET", "/", { token: null })).status, 200);
    assert.equal((await call(port, "GET", "/", { token: null, host: `localhost:${port}` })).status, 200);
  } finally {
    await host.stop();
  }
});

test("a foreign Origin, Origin null and a cross-site fetch are refused; our own Origin passes", async () => {
  const { host, port } = await started();
  try {
    for (const origin of ["http://evil.example", "null", `http://127.0.0.1:${port + 1}`]) assert.equal((await call(port, "GET", "/api/sessions", { headers: { origin } })).status, 403, origin);
    assert.equal((await call(port, "GET", "/api/sessions", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    assert.equal((await call(port, "GET", "/api/sessions", { headers: { origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" } })).status, 200);
  } finally {
    await host.stop();
  }
});

test("the API needs the token: none, wrong, and one of another length are 401 and nothing throws", async () => {
  const { host, port } = await started();
  try {
    assert.equal((await call(port, "GET", "/api/sessions", { token: null })).status, 401);
    assert.equal((await call(port, "GET", "/api/sessions", { token: "wrong" })).status, 401);
    assert.equal((await call(port, "GET", "/api/sessions", { token: TOKEN + "x" })).status, 401);
    assert.equal((await call(port, "GET", "/api/sessions", { token: "" })).status, 401);
    assert.equal((await call(port, "GET", "/api/sessions")).status, 200);
  } finally {
    await host.stop();
  }
});

test("bodies: not JSON is 415, too large 413, broken 400, null and arrays 400; the host survives each", async () => {
  const { host, port } = await started();
  try {
    assert.equal((await call(port, "POST", "/api/sessions", { body: "workspace=a", headers: { "content-type": "text/plain" } })).status, 415);
    assert.equal((await post(port, "/api/sessions", { workspace: "x".repeat(70_000) })).status, 413);
    assert.equal((await call(port, "POST", "/api/sessions", { body: "{not json" })).status, 400);
    assert.equal((await call(port, "POST", "/api/sessions", { body: "null" })).status, 400);
    assert.equal((await call(port, "POST", "/api/sessions", { body: "[1]" })).status, 400);
    assert.equal((await call(port, "GET", "/api/sessions")).status, 200);
  } finally {
    await host.stop();
  }
});

test("the page is three fixed files with the security headers; no other path is served", async () => {
  const { host, port } = await started();
  try {
    const page = await call(port, "GET", "/", { token: null });
    assert.match(page.headers["content-security-policy"] as string, /default-src 'none'/);
    assert.equal(page.headers["x-content-type-options"], "nosniff");
    assert.equal(page.headers["cache-control"], "no-store");
    for (const p of ["/app.js", "/style.css"]) assert.equal((await call(port, "GET", p, { token: null })).status, 200);
    for (const p of ["/..%2f..%2fpackage.json", "/package.json", "/index.html", "/%2e%2e/secret"]) assert.equal((await call(port, "GET", p, { token: null })).status, 404, p);
    assert.equal((await call(port, "POST", "/", { token: null, body: "{}" })).status, 404);
  } finally {
    await host.stop();
  }
});

// ---- workspaces

test("workspace names: plain names only; the real path must stay in the root; links are refused and not listed", async () => {
  const { host, port, root } = await started();
  try {
    const bad = ["..", "a/b", "a\\b", ".hidden", "CON", "com1", "nul.txt", "x.", "x ", "a:b", "", " lead", "x".repeat(65), "..\\..\\Windows"];
    for (const name of bad) assert.equal((await post(port, "/api/sessions", { workspace: name, create: true })).status, 400, JSON.stringify(name));
    assert.equal((await post(port, "/api/sessions", { workspace: 5, create: true })).status, 400);
    assert.deepEqual(fs.readdirSync(root), []); // nothing was created by the refused names
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    fs.mkdirSync(path.join(root, "Real One"));
    fs.writeFileSync(path.join(root, "a-file.txt"), "x");
    assert.deepEqual((await call(port, "GET", "/api/workspaces")).json.workspaces, ["Real One"]);
    assert.equal((await post(port, "/api/sessions", { workspace: "linked", create: false })).status, 400); // a junction out of the root
    assert.equal((await post(port, "/api/sessions", { workspace: "linked", create: true })).status, 400);
    assert.equal((await post(port, "/api/sessions", { workspace: "missing", create: false })).status, 404);
    assert.equal((await post(port, "/api/sessions", { workspace: "New one", create: true })).status, 201);
  } finally {
    await host.stop();
  }
});

// ---- sessions

test("open, list, held folder 409 (also by case), cap 429, ask rules, stop, close frees the folder", async () => {
  const { host, port, fakes, root } = await started({ maxSessions: 2 });
  try {
    const a = await post(port, "/api/sessions", { workspace: "Apple", create: true });
    assert.equal(a.status, 201);
    assert.deepEqual({ ...a.json, id: "x" }, { id: "x", workspace: "Apple", model: "fake-model", provider: "ollama", modelIsLocal: true });
    assert.equal((await post(port, "/api/sessions", { workspace: "Apple", create: true })).status, 409);
    if (process.platform === "win32") assert.equal((await post(port, "/api/sessions", { workspace: "APPLE", create: false })).status, 409);
    assert.equal((await post(port, "/api/sessions", { workspace: "Tesla", create: true })).status, 201);
    assert.equal((await post(port, "/api/sessions", { workspace: "Third", create: true })).status, 429);
    assert.deepEqual((await call(port, "GET", "/api/sessions")).json.sessions.map((s: any) => [s.workspace, s.busy]), [["Apple", false], ["Tesla", false]]);

    const id = a.json.id as string;
    assert.equal((await post(port, `/api/sessions/${id}/ask`, { text: "hi" })).status, 409); // no page attached yet
    const s = await stream(port, id);
    assert.equal((await post(port, `/api/sessions/${id}/ask`, { text: "   " })).status, 400);
    assert.equal((await post(port, `/api/sessions/${id}/ask`, { text: "x".repeat(20_001) })).status, 400);
    assert.equal((await post(port, `/api/sessions/${id}/ask`, { text: "What was revenue?" })).status, 202);
    assert.deepEqual(fakes[0].asked, ["What was revenue?"]);
    assert.equal((await post(port, `/api/sessions/${id}/ask`, { text: "again" })).status, 409); // busy
    assert.equal((await call(port, "GET", "/api/sessions")).json.sessions[0].busy, true);
    assert.deepEqual((await post(port, `/api/sessions/${id}/stop`, {})).json, { stopped: true });
    fs.writeFileSync(path.join(root, "Apple", "a.pdf"), "abc"); // the host lists the real folder
    const listed = (await call(port, "GET", `/api/sessions/${id}/files`)).json;
    assert.deepEqual([listed.files.map((f: any) => [f.path, f.size]), listed.truncated], [[["a.pdf", 3]], false]);

    assert.equal((await call(port, "DELETE", `/api/sessions/${id}`)).status, 204);
    assert.equal(fakes[0].closed, 1);
    assert.equal((await post(port, `/api/sessions/${id}/ask`, { text: "late" })).status, 404);
    s.close();
    assert.equal((await post(port, "/api/sessions", { workspace: "Apple", create: false })).status, 201); // the folder is free again
    assert.equal((await call(port, "DELETE", "/api/sessions/nope")).status, 404);
  } finally {
    await host.stop();
  }
});

test("an ask that rejects is logged and never reaches the process", async () => {
  const { host, port, fakes, logs } = await started();
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    const s = await stream(port, json.id);
    fakes[0].askFails = true;
    assert.equal((await post(port, `/api/sessions/${json.id}/ask`, { text: "q" })).status, 202);
    await until(() => logs.some((l) => /ask failed/.test(l)));
    assert.equal((await call(port, "GET", "/api/sessions")).status, 200); // the host is alive
    s.close();
  } finally {
    await host.stop();
  }
});

test("stop: between phases the engine's stop is tried again until it takes", async () => {
  const { host, port, fakes } = await started();
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    const s = await stream(port, json.id);
    await post(port, `/api/sessions/${json.id}/ask`, { text: "q" });
    fakes[0].stopWorksAfter = 4; // refused three times, then taken
    assert.deepEqual((await post(port, `/api/sessions/${json.id}/stop`, {})).json, { stopped: false });
    await until(() => fakes[0].stopCalls >= 4, 4000);
    s.close();
  } finally {
    await host.stop();
  }
});

// ---- the event stream and the timers

test("events reach every attached stream as SSE data frames, after an immediate ': ok'", async () => {
  const { host, port, fakes } = await started();
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    const one = await stream(port, json.id);
    const two = await stream(port, json.id);
    assert.ok(one.raw().startsWith(": ok"));
    fakes[0].emit({ type: "progress", text: "reading page 1", seq: 1 });
    await until(() => one.events().length === 1 && two.events().length === 1);
    assert.deepEqual(one.events()[0], { type: "progress", text: "reading page 1", seq: 1 });
    assert.equal(one.res.headers["content-type"], "text/event-stream; charset=utf-8");
    one.close();
    two.close();
  } finally {
    await host.stop();
  }
});

test("the last stream ends: the session closes after the timer; a stream back in time cancels it", async () => {
  const { host, port, fakes } = await started({ closeAfterMs: 120 });
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    const first = await stream(port, json.id);
    first.close();
    await sleep(40);
    const second = await stream(port, json.id); // a reload reattaches within the time
    await sleep(200);
    assert.equal(fakes[0].closed, 0);
    second.close();
    await until(() => fakes[0].closed === 1);
    assert.equal((await call(port, "GET", "/api/sessions")).json.sessions.length, 0);
    assert.equal((await post(port, "/api/sessions", { workspace: "A", create: false })).status, 201); // freed
  } finally {
    await host.stop();
  }
});

test("a session that never gets a stream closes on its own; DELETE during a timer closes once", async () => {
  const { host, port, fakes } = await started({ orphanMs: 100, closeAfterMs: 100 });
  try {
    await post(port, "/api/sessions", { workspace: "Lonely", create: true });
    await until(() => fakes[0].closed === 1);
    const { json } = await post(port, "/api/sessions", { workspace: "B", create: true });
    const s = await stream(port, json.id);
    s.close();
    await sleep(30);
    await call(port, "DELETE", `/api/sessions/${json.id}`);
    await sleep(250);
    assert.equal(fakes[1].closed, 1);
  } finally {
    await host.stop();
  }
});

test("a stream that dies abruptly never crashes the host, and more events are fine", async () => {
  const { host, port, fakes } = await started({ closeAfterMs: 5_000 });
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    const s = await stream(port, json.id);
    s.res.socket?.destroy();
    for (let i = 0; i < 20; i++) fakes[0].emit({ type: "progress", text: `line ${i}` });
    await sleep(50);
    assert.equal((await call(port, "GET", "/api/sessions")).status, 200);
  } finally {
    await host.stop();
  }
});

// ---- file upload (drag and drop)

const pdf = (extra = "body") => Buffer.from(`%PDF-1.4\n${extra}\n%%EOF`);
/** A raw upload as the page sends it: octet-stream with its length. */
const put = (port: number, id: string, name: string | null, body: Buffer, o: Parameters<typeof call>[3] = {}) =>
  call(port, "POST", `/api/sessions/${id}/files${name === null ? "" : `?name=${encodeURIComponent(name)}`}`, { body, headers: { "content-type": "application/octet-stream", "content-length": String(body.length) }, ...o });

test("upload: a PDF lands in the session's workspace under its own name, whole, with no temporary file left", async () => {
  const { host, port, root } = await started();
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    const bytes = pdf("x".repeat(100_000));
    const r = await put(port, json.id, "Annual Report (2024).pdf", bytes);
    assert.equal(r.status, 201);
    assert.deepEqual(r.json, { name: "Annual Report (2024).pdf", size: bytes.length });
    assert.deepEqual(fs.readdirSync(path.join(root, "A")), ["Annual Report (2024).pdf"]);
    assert.ok(fs.readFileSync(path.join(root, "A", "Annual Report (2024).pdf")).equals(bytes));
    assert.equal((await put(port, json.id, "UPPER.PDF", pdf())).status, 201); // the extension may be in capitals
  } finally {
    await host.stop();
  }
});

test("upload: names that are not plain PDF file names are refused and nothing is written", async () => {
  const { host, port, root } = await started();
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    const bad = ["a.txt", "a.pdf.exe", "../x.pdf", "..\\x.pdf", "a/b.pdf", "a\\b.pdf", "CON.pdf", "nul.pdf", ".hidden.pdf", "x:y.pdf", "a*.pdf", ".pdf", "x".repeat(130) + ".pdf", "", "a.pdf "];
    for (const name of bad) assert.equal((await put(port, json.id, name, pdf())).status, 400, JSON.stringify(name));
    assert.equal((await put(port, json.id, null, pdf())).status, 400); // no name at all
    assert.deepEqual(fs.readdirSync(path.join(root, "A")), []);
  } finally {
    await host.stop();
  }
});

test("upload: bytes that are not a PDF, an empty body and a short one are refused, with no partial file left", async () => {
  const { host, port, root } = await started();
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    assert.equal((await put(port, json.id, "fake.pdf", Buffer.from("<html>not a pdf, but long enough</html>"))).status, 400);
    assert.equal((await put(port, json.id, "short.pdf", Buffer.from("%PD"))).status, 400);
    assert.equal((await put(port, json.id, "empty.pdf", Buffer.alloc(0))).status, 400);
    assert.deepEqual(fs.readdirSync(path.join(root, "A")), []);
    assert.equal((await call(port, "GET", "/api/sessions")).status, 200);
  } finally {
    await host.stop();
  }
});

test("upload: an existing file is never replaced (also by another case on Windows)", async () => {
  const { host, port, root } = await started();
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    const first = pdf("first");
    assert.equal((await put(port, json.id, "Filing.pdf", first)).status, 201);
    assert.equal((await put(port, json.id, "Filing.pdf", pdf("second"))).status, 409);
    if (process.platform === "win32") assert.equal((await put(port, json.id, "FILING.PDF", pdf("third"))).status, 409);
    assert.deepEqual(fs.readdirSync(path.join(root, "A")), ["Filing.pdf"]);
    assert.ok(fs.readFileSync(path.join(root, "A", "Filing.pdf")).equals(first));
  } finally {
    await host.stop();
  }
});

test("upload: over the size limit is 413 and nothing is written; a file at the limit is taken; no length is 411", async () => {
  const { host, port, root } = await started({ maxUploadBytes: 100 });
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    assert.equal((await put(port, json.id, "big.pdf", pdf("y".repeat(120)))).status, 413); // read and dropped, so the answer arrives
    assert.deepEqual(fs.readdirSync(path.join(root, "A")), []);
    // far over the limit: the host stops reading and the connection goes (the page tells the user the file is too large)
    await assert.rejects(put(port, json.id, "huge.pdf", pdf("y".repeat(5000))));
    assert.equal((await call(port, "GET", "/api/sessions")).status, 200);
    const exact = Buffer.concat([pdf(), Buffer.alloc(100 - pdf().length, 0x20)]);
    assert.equal(exact.length, 100);
    assert.equal((await put(port, json.id, "exact.pdf", exact)).status, 201);
    // chunked (no Content-Length): the length is required
    const chunked = await call(port, "POST", `/api/sessions/${json.id}/files?name=c.pdf`, { body: pdf(), headers: { "content-type": "application/octet-stream" } });
    assert.equal(chunked.status, 411);
    assert.deepEqual(fs.readdirSync(path.join(root, "A")), ["exact.pdf"]);
  } finally {
    await host.stop();
  }
});

test("upload: the token and the octet-stream type are required; an unknown or closed session is 404", async () => {
  const { host, port } = await started();
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    assert.equal((await put(port, json.id, "a.pdf", pdf(), { token: null })).status, 401);
    assert.equal((await put(port, json.id, "a.pdf", pdf(), { headers: { "content-type": "application/json", "content-length": String(pdf().length) } })).status, 415);
    assert.equal((await put(port, json.id, "a.pdf", pdf(), { headers: { "content-type": "text/plain", "content-length": String(pdf().length) } })).status, 415);
    assert.equal((await put(port, json.id, "a.pdf", pdf(), { headers: { origin: "http://evil.example", "content-type": "application/octet-stream", "content-length": String(pdf().length) } })).status, 403);
    assert.equal((await put(port, "nope", "a.pdf", pdf())).status, 404);
    await call(port, "DELETE", `/api/sessions/${json.id}`);
    assert.equal((await put(port, json.id, "a.pdf", pdf())).status, 404);
    assert.equal((await post(port, "/api/sessions", { workspace: "A", create: false })).status, 201);
  } finally {
    await host.stop();
  }
});

test("upload: the folder is always the session's own, so two sessions never mix their files", async () => {
  const { host, port, root } = await started();
  try {
    const a = (await post(port, "/api/sessions", { workspace: "A", create: true })).json;
    const b = (await post(port, "/api/sessions", { workspace: "B", create: true })).json;
    assert.equal((await put(port, a.id, "one.pdf", pdf())).status, 201);
    assert.equal((await put(port, b.id, "one.pdf", pdf("b"))).status, 201); // same name, other workspace
    assert.deepEqual(fs.readdirSync(path.join(root, "A")), ["one.pdf"]);
    assert.deepEqual(fs.readdirSync(path.join(root, "B")), ["one.pdf"]);
  } finally {
    await host.stop();
  }
});

// ---- the source page: a workspace PDF served to the page, and the viewer library's own files

const getPdf = (port: number, id: string, name: string, o: Parameters<typeof call>[3] = {}) => call(port, "GET", `/api/sessions/${id}/pdf?name=${encodeURIComponent(name)}`, o);

test("pdf preview: a workspace PDF comes back whole, as a download type, behind the token; a subfolder works", async () => {
  const { host, port, root } = await started();
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    const bytes = pdf("x".repeat(5000));
    fs.writeFileSync(path.join(root, "A", "Report (2024).pdf"), bytes);
    fs.mkdirSync(path.join(root, "A", "sub"));
    fs.writeFileSync(path.join(root, "A", "sub", "inner.pdf"), pdf("inner"));
    const r = await getPdf(port, json.id, "Report (2024).pdf");
    assert.equal(r.status, 200);
    assert.equal(r.text, bytes.toString("latin1").replace(/[^\x00-\x7f]/g, "?"));
    assert.equal(r.headers["content-type"], "application/pdf");
    assert.match(String(r.headers["content-disposition"]), /^attachment/);
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    assert.equal(r.headers["content-length"], String(bytes.length));
    assert.equal((await getPdf(port, json.id, "sub/inner.pdf")).status, 200);
    assert.equal((await getPdf(port, json.id, "Report (2024).pdf", { token: null })).status, 401);
    assert.equal((await getPdf(port, json.id, "Report (2024).pdf", { token: "wrong" })).status, 401);
  } finally {
    await host.stop();
  }
});

test("pdf preview: names that leave the workspace, hidden names, other types and odd shapes are refused", async () => {
  const { host, port, root } = await started();
  try {
    const { json } = await post(port, "/api/sessions", { workspace: "A", create: true });
    fs.writeFileSync(path.join(root, "A", "ok.pdf"), pdf());
    fs.writeFileSync(path.join(root, "A", "note.txt"), "text");
    fs.writeFileSync(path.join(root, "secret.pdf"), pdf("outside")); // next to the workspace, not in it
    const bad = ["../secret.pdf", "..\\secret.pdf", "sub/../ok.pdf", "/ok.pdf", "C:/x.pdf", "C:\\x.pdf", ".hidden.pdf", "a/.harfinx/x.pdf", "note.txt", "ok.pdf.exe", "CON.pdf", "ok.pdf/", "a//b.pdf", "", "x".repeat(300) + ".pdf", "a/b/c/d/e/f/g/h/i.pdf"];
    for (const name of bad) assert.equal((await getPdf(port, json.id, name)).status, 400, JSON.stringify(name));
    assert.equal((await call(port, "GET", `/api/sessions/${json.id}/pdf`)).status, 400); // no name
    assert.equal((await getPdf(port, json.id, "missing.pdf")).status, 404);
    assert.equal((await getPdf(port, json.id, "sub/missing.pdf")).status, 404);
    assert.equal((await getPdf(port, "nope", "ok.pdf")).status, 404);
    assert.equal((await call(port, "POST", `/api/sessions/${json.id}/pdf?name=ok.pdf`, { body: "{}" })).status, 404);
  } finally {
    await host.stop();
  }
});

test("pdf preview: a link out of the workspace is refused; too big is 413; an empty file is 404; two sessions never mix", async () => {
  const { host, port, root } = await started({ maxPreviewBytes: 200 });
  try {
    const a = (await post(port, "/api/sessions", { workspace: "A", create: true })).json;
    const b = (await post(port, "/api/sessions", { workspace: "B", create: true })).json;
    fs.writeFileSync(path.join(root, "A", "small.pdf"), pdf());
    fs.writeFileSync(path.join(root, "A", "big.pdf"), pdf("y".repeat(300)));
    fs.writeFileSync(path.join(root, "A", "empty.pdf"), "");
    assert.equal((await getPdf(port, a.id, "small.pdf")).status, 200);
    assert.equal((await getPdf(port, a.id, "big.pdf")).status, 413);
    assert.equal((await getPdf(port, a.id, "empty.pdf")).status, 404);
    assert.equal((await getPdf(port, b.id, "small.pdf")).status, 404); // B has no such file
    fs.writeFileSync(path.join(root, "outside.pdf"), pdf("outside"));
    let linked = true;
    try {
      fs.symlinkSync(path.join(root, "outside.pdf"), path.join(root, "A", "link.pdf"), "file");
    } catch {
      linked = false; // creating links needs a privilege on some Windows setups
    }
    if (linked) assert.equal((await getPdf(port, a.id, "link.pdf")).status, 404);
    let junction = true;
    try {
      fs.mkdirSync(path.join(root, "elsewhere"));
      fs.writeFileSync(path.join(root, "elsewhere", "in.pdf"), pdf("in"));
      fs.symlinkSync(path.join(root, "elsewhere"), path.join(root, "A", "dir"), "junction");
    } catch {
      junction = false;
    }
    if (junction) assert.equal((await getPdf(port, a.id, "dir/in.pdf")).status, 404);
  } finally {
    await host.stop();
  }
});

test("viewer files: only the fixed table is served, without a token, and nothing else under /vendor", async () => {
  const pkg = path.join(base, `pkg-${Math.random().toString(36).slice(2)}`);
  for (const d of ["build", "cmaps", "standard_fonts", "iccs", "secret"]) fs.mkdirSync(path.join(pkg, d), { recursive: true });
  fs.writeFileSync(path.join(pkg, "build", "pdf.min.mjs"), "// lib");
  fs.writeFileSync(path.join(pkg, "build", "pdf.worker.min.mjs"), "// worker");
  fs.writeFileSync(path.join(pkg, "build", "pdf.mjs"), "// not listed");
  fs.writeFileSync(path.join(pkg, "cmaps", "Adobe-Japan1-UCS2.bcmap"), "map");
  fs.writeFileSync(path.join(pkg, "standard_fonts", "FoxitFixed.pfb"), "font");
  fs.writeFileSync(path.join(pkg, "standard_fonts", "bad name.pfb"), "font");
  fs.writeFileSync(path.join(pkg, "secret", "x.txt"), "no");
  const { host, port } = await started({ vendorDir: pkg });
  try {
    const lib = await call(port, "GET", "/vendor/pdf.min.mjs", { token: null });
    assert.equal(lib.status, 200);
    assert.equal(lib.text, "// lib");
    assert.match(String(lib.headers["content-type"]), /^text\/javascript/);
    assert.equal((await call(port, "GET", "/vendor/pdf.worker.min.mjs", { token: null })).status, 200);
    assert.equal((await call(port, "GET", "/vendor/cmaps/Adobe-Japan1-UCS2.bcmap", { token: null })).text, "map");
    assert.equal((await call(port, "GET", "/vendor/standard_fonts/FoxitFixed.pfb", { token: null })).status, 200);
    for (const url of ["/vendor/pdf.mjs", "/vendor/standard_fonts/bad%20name.pfb", "/vendor/secret/x.txt", "/vendor/../package.json", "/vendor/cmaps/../../secret/x.txt", "/vendor/cmaps/%2e%2e/secret/x.txt", "/vendor/"]) {
      assert.equal((await call(port, "GET", url, { token: null })).status, 404, url);
    }
    assert.equal((await call(port, "POST", "/vendor/pdf.min.mjs", { token: null, body: "{}" })).status, 404);
    assert.equal((await call(port, "GET", "/vendor/pdf.min.mjs", { token: null, host: "evil.example" })).status, 403); // the usual request checks still apply
    assert.equal((await call(port, "GET", "/markdown.js", { token: null })).text, "// markdown"); // the answer reader is served like the other page scripts
    const page = await call(port, "GET", "/preview.js", { token: null });
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"] as string, /worker-src 'self'/);
    assert.doesNotMatch(page.headers["content-security-policy"] as string, /unsafe-eval|wasm|blob:/);
  } finally {
    await host.stop();
  }
});

test("viewer files: with no package, or one missing its worker, nothing is served", async () => {
  const none = await started();
  const half = path.join(base, `half-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(path.join(half, "build"), { recursive: true });
  fs.writeFileSync(path.join(half, "build", "pdf.min.mjs"), "// lib only");
  const partial = await started({ vendorDir: half });
  try {
    assert.equal((await call(none.port, "GET", "/vendor/pdf.min.mjs", { token: null })).status, 404);
    assert.equal((await call(partial.port, "GET", "/vendor/pdf.min.mjs", { token: null })).status, 404);
  } finally {
    await none.host.stop();
    await partial.host.stop();
  }
});

test("stopping the host closes every session", async () => {
  const { host, port, fakes } = await started();
  await post(port, "/api/sessions", { workspace: "A", create: true });
  await post(port, "/api/sessions", { workspace: "B", create: true });
  await host.stop();
  assert.deepEqual(fakes.map((f) => f.closed), [1, 1]);
});

const CATALOG: ModelCatalog = {
  models: [
    { provider: "ollama", model: "gemma4:12b", label: "gemma4:12b (gemma)", where: "this machine", local: true },
    { provider: "bedrock", model: "us.example-1", label: "us.example-1", where: "Amazon Bedrock (us-west-2)", local: false },
  ],
  default: { provider: "ollama", model: "gemma4:12b" },
  notes: [],
};

test("GET /api/models lists what a session may start on; without a list the answer is empty; the token is needed", async () => {
  const { host, port } = await started({ models: async () => CATALOG });
  try {
    assert.deepEqual((await call(port, "GET", "/api/models")).json, CATALOG);
    assert.equal((await call(port, "GET", "/api/models", { token: null })).status, 401);
  } finally {
    await host.stop();
  }
  const bare = await started();
  try {
    assert.deepEqual((await call(bare.port, "GET", "/api/models")).json, { models: [], default: null, notes: [] });
  } finally {
    await bare.host.stop();
  }
});

test("a session opens on the model the page chose: local or remote alike, with no extra gate; one that is not listed is refused", async () => {
  const { host, port, fakes } = await started({ models: async () => CATALOG });
  try {
    const remote = await post(port, "/api/sessions", { workspace: "Acme", create: true, provider: "bedrock", model: "us.example-1" });
    assert.equal(remote.status, 201);
    assert.deepEqual({ ...remote.json, id: "x" }, { id: "x", workspace: "Acme", model: "us.example-1", provider: "bedrock", modelIsLocal: false });
    assert.deepEqual(fakes[0].model, { provider: "bedrock", model: "us.example-1" });
    const local = await post(port, "/api/sessions", { workspace: "Beta", create: true, provider: "ollama", model: "gemma4:12b" });
    assert.equal(local.status, 201);
    assert.equal(local.json.modelIsLocal, true);
    // an upload into a session on a remote model is taken like any other: there is no per-model gate
    const up = await call(port, "POST", `/api/sessions/${remote.json.id}/files?name=a.pdf`, { body: Buffer.from("%PDF-1.4 x"), headers: { "content-type": "application/octet-stream", "content-length": "10" } });
    assert.equal(up.status, 201);
    for (const body of [{ provider: "ollama", model: "not-installed" }, { provider: "anthropic", model: "us.example-1" }, { provider: "bedrock" }, { model: "gemma4:12b" }, { provider: 1, model: 2 }]) {
      const bad = await post(port, "/api/sessions", { workspace: "Gamma", create: true, ...body });
      assert.equal(bad.status, 400, JSON.stringify(body));
    }
    assert.equal(fakes.length, 2, "a refused choice opens nothing");
    // no choice at all: the settings' own model
    const plain = await post(port, "/api/sessions", { workspace: "Delta", create: true });
    assert.equal(plain.status, 201);
    assert.equal(fakes[2].model, undefined);
  } finally {
    await host.stop();
  }
});

test("a model choice is refused when the host has no list to check it against", async () => {
  const { host, port } = await started();
  try {
    assert.equal((await post(port, "/api/sessions", { workspace: "Acme", create: true, provider: "ollama", model: "m" })).status, 400);
  } finally {
    await host.stop();
  }
});
