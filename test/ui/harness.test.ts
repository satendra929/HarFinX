// The host over the real harness: a real createSession on a real workspace with a scripted model (no Ollama, no network).
// This is what a fake session cannot show: the real event stream, the printing switched off, the audit file's place, close().
// Each run leaves its temporary folder in the system temp folder (nothing is deleted by the tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as pi from "@earendil-works/pi-ai";
import { configFrom, modelOf } from "../../src/config.ts";
import { createHost } from "../../src/ui/http.ts";
import { sessionFactory } from "../../src/ui/factory.ts";
import { makePdf } from "../fixtures/makePdf.ts";

const TOKEN = "harness-test-token-0123456789";


const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "harfinx-ui-real-")));
const webDir = path.join(base, "web");
fs.mkdirSync(webDir);
for (const f of ["index.html", "app.js", "style.css"]) fs.writeFileSync(path.join(webDir, f), "x");

// A small synthetic one-page PDF: the tests need a readable file, not a real filing.
const PDF = makePdf([[{ x: 72, y: 700, text: "Consolidated Balance Sheet: total assets 57,517" }]]);

function request(port: number, method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: url, headers: { host: `127.0.0.1:${port}`, "x-ui-token": TOKEN, ...(body !== undefined ? { "content-type": "application/json" } : {}) } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

test("a question through the real harness: events over SSE, the audit file in our folder, nothing printed, a clean close", async () => {
  const faux = pi.fauxProvider();
  const models = pi.createModels({ identity: { attribution: null } });
  models.setProvider(faux.provider);
  faux.setResponses([
    pi.fauxAssistantMessage([pi.fauxToolCall("read_page", { path: "a.pdf", page: 1 }, { id: "t1" })], { stopReason: "toolUse" }),
    pi.fauxAssistantMessage("Total assets were 57,517."),
  ]);
  const auditDir = path.join(base, "audit");
  const root = path.join(base, "workspaces");
  fs.mkdirSync(path.join(root, "Filings"), { recursive: true });
  fs.writeFileSync(path.join(root, "Filings", "a.pdf"), PDF);

  const written: string[] = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  const logs: string[] = [];
  const chosen: string[][] = []; // the provider and model each session was built for
  const host = createHost({
    sessionFactory: sessionFactory(configFrom({ AUDIT_DIR: auditDir }), {
      log: (m) => logs.push(m),
      modelFor: (cfg) => {
        chosen.push([cfg.provider, modelOf(cfg)]);
        return { model: faux.getModel(), streamFn: (m: any, c: any, o: any) => models.streamSimple(m, c, o) };
      },
    }),
    models: async () => ({ models: [{ provider: "bedrock", model: "us.test-1", label: "us.test-1", where: "Amazon Bedrock", local: false }], default: null, notes: [] }),
    workspacesRoot: root,
    token: TOKEN,
    webDir,
    log: (m) => logs.push(m),
  });
  const { port } = await host.start(0);
  const frames: any[] = [];
  let sse: http.ClientRequest | undefined;
  try {
    const opened = await request(port, "POST", "/api/sessions", { workspace: "Filings", create: false });
    assert.equal(opened.status, 201, JSON.stringify(opened.json));
    assert.deepEqual({ ...opened.json, id: "x", model: "x" }, { id: "x", workspace: "Filings", model: "x", provider: "ollama", modelIsLocal: true });
    const id = opened.json.id as string;
    // a second session on a model the page chose: the real createSession is built for that model, and its facts say it is remote
    const other = await request(port, "POST", "/api/sessions", { workspace: "Other", create: true, provider: "bedrock", model: "us.test-1" });
    assert.equal(other.status, 201, JSON.stringify(other.json));
    assert.equal(other.json.provider, "bedrock");
    assert.equal(other.json.modelIsLocal, false);
    assert.deepEqual(chosen, [["ollama", "gemma4:12b"], ["bedrock", "us.test-1"]]);

    assert.deepEqual((await request(port, "GET", `/api/sessions/${id}/files`)).json.files.map((f: any) => f.path), ["a.pdf"]);

    // attach a stream and read its frames
    await new Promise<void>((resolve) => {
      sse = http.request({ host: "127.0.0.1", port, path: `/api/sessions/${id}/events`, headers: { host: `127.0.0.1:${port}`, "x-ui-token": TOKEN } }, (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          raw += c;
          if (raw.includes(": ok")) resolve();
          for (const f of raw.split("\n\n")) if (f.startsWith("data: ")) frames.push(JSON.parse(f.slice(6)));
          raw = raw.slice(raw.lastIndexOf("\n\n") + 2);
        });
      });
      sse.on("error", () => {});
      sse.end();
    });
    process.stdout.write = ((chunk: any, ...rest: any[]) => (written.push(String(chunk)), realWrite(chunk, ...rest))) as typeof process.stdout.write;
    assert.equal((await request(port, "POST", `/api/sessions/${id}/ask`, { text: "What is on page 1?" })).status, 202);
    const end = Date.now() + 10_000;
    while (!frames.some((f) => f.type === "question_end") && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    process.stdout.write = realWrite;

    const types = frames.map((f) => f.type);
    assert.ok(types.includes("progress") && types.includes("answer") && types.includes("usage") && types.at(-1) === "question_end", types.join(","));
    assert.equal(frames.at(-1).outcome, "ok");
    // The page reads these fields by name, so the real events are checked here (src/events.ts has the types, the page is plain JS).
    const answer = frames.find((f) => f.type === "answer");
    assert.deepEqual([answer.kind, answer.withheld, answer.redacted], ["answer", false, 0]);
    assert.match(answer.text, /^Total assets were 57,517\[1\]\.$/); // the figure is cited, so it carries a mark
    const refs = frames.find((f) => f.type === "references");
    assert.ok(refs, `no references event: ${types.join(",")}`);
    assert.equal(refs.items.length, 1);
    assert.deepEqual([refs.items[0].kind, refs.items[0].ref, refs.items[0].file, refs.items[0].page], ["page", 1, "a.pdf", 1]);
    assert.ok(Array.isArray(refs.items[0].lines) && refs.items[0].lines.length >= 2);
    assert.deepEqual(refs.notListed, []);
    assert.equal(typeof refs.note, "string");
    assert.ok(refs.note.length > 0);
    const usage = frames.find((f) => f.type === "usage");
    assert.ok(usage.sessionTokens && usage.context.window > 0); // chat: true
    assert.equal(typeof usage.questionTokens.input, "number");
    assert.equal(typeof usage.questionTokens.output, "number");
    assert.deepEqual(written.filter((w) => /Total assets|read page/.test(w)), []); // the engine printed nothing in the host's terminal

    assert.equal((await request(port, "DELETE", `/api/sessions/${id}`)).status, 204);
    const files = fs.readdirSync(auditDir);
    assert.equal(files.length, 2); // one audit log per session, both in our folder
    const mine = files.filter((f) => f.includes(id));
    assert.equal(mine.length, 1);
    const audit = fs.readFileSync(path.join(auditDir, mine[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(audit.at(-1).type, "session_end");
    assert.ok(audit.some((a: any) => a.type === "tool_end" && !a.isError)); // the PDF was read through the worker
    assert.equal((await request(port, "POST", "/api/sessions", { workspace: "Filings", create: false })).status, 201); // the folder is free again
  } finally {
    process.stdout.write = realWrite;
    sse?.destroy();
    await host.stop();
  }
  assert.deepEqual(logs, []);
});

test("a dropped PDF goes through the harness's own name rules and shows in the harness's file list", async () => {
  const root = path.join(base, "workspaces3");
  fs.mkdirSync(path.join(root, "Drop"), { recursive: true });
  const faux = pi.fauxProvider();
  const models = pi.createModels({ identity: { attribution: null } });
  models.setProvider(faux.provider);
  const host = createHost({
    sessionFactory: sessionFactory(configFrom({ AUDIT_DIR: path.join(base, "audit3") }), { modelFor: () => ({ model: faux.getModel(), streamFn: (m: any, c: any, o: any) => models.streamSimple(m, c, o) }) }),
    workspacesRoot: root,
    token: TOKEN,
    webDir,
    log: () => {},
  });
  const { port } = await host.start(0);
  const upload = (id: string, name: string, bytes: Buffer): Promise<{ status: number; json: any }> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: "POST", path: `/api/sessions/${id}/files?name=${encodeURIComponent(name)}`, headers: { host: `127.0.0.1:${port}`, "x-ui-token": TOKEN, "content-type": "application/octet-stream", "content-length": String(bytes.length) } },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined }));
        },
      );
      req.on("error", reject);
      req.end(bytes);
    });
  try {
    const opened = await request(port, "POST", "/api/sessions", { workspace: "Drop", create: false });
    assert.equal(opened.status, 201, JSON.stringify(opened.json));
    const id = opened.json.id as string;
    const bytes = PDF;
    assert.deepEqual((await request(port, "GET", `/api/sessions/${id}/files`)).json.files, []);
    const saved = await upload(id, "Annual Report (2024).pdf", bytes);
    assert.equal(saved.status, 201, JSON.stringify(saved.json));
    const listed = (await request(port, "GET", `/api/sessions/${id}/files`)).json.files;
    assert.deepEqual(listed.map((f: any) => [f.path, f.size]), [["Annual Report (2024).pdf", bytes.length]]);
    assert.equal((await upload(id, "Annual Report (2024).pdf", bytes)).status, 409);
    assert.deepEqual(fs.readdirSync(path.join(root, "Drop")), ["Annual Report (2024).pdf"]); // no temporary file left
  } finally {
    await host.stop();
  }
});

test("the harness refuses the same folder twice and its error becomes a 409, not a crash", async () => {
  const root = path.join(base, "workspaces2");
  fs.mkdirSync(path.join(root, "One"), { recursive: true });
  const faux = pi.fauxProvider();
  const models = pi.createModels({ identity: { attribution: null } });
  models.setProvider(faux.provider);
  const host = createHost({
    sessionFactory: sessionFactory(configFrom({ AUDIT_DIR: path.join(base, "audit2") }), { modelFor: () => ({ model: faux.getModel(), streamFn: (m: any, c: any, o: any) => models.streamSimple(m, c, o) }) }),
    workspacesRoot: root,
    token: TOKEN,
    webDir,
    log: () => {},
  });
  const { port } = await host.start(0);
  try {
    assert.equal((await request(port, "POST", "/api/sessions", { workspace: "One", create: false })).status, 201);
    assert.equal((await request(port, "POST", "/api/sessions", { workspace: "One", create: false })).status, 409);
  } finally {
    await host.stop();
  }
});
