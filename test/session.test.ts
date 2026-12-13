// Sessions (src/session.ts): opening from settings with a scripted model, startup notes, the model switch, two sessions side by
// side on two folders, and the rule "one workspace, one session" in this process. No Ollama, no network beyond a closed
// loopback port (the context check gets no answer). Temporary folders are left in the system temp folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { configFrom, type Config } from "../src/config.ts";
import { createSession, type ModelClient, type Session, type SessionOptions } from "../src/session.ts";
import type { HarnessEvent } from "../src/events.ts";

const CLOSED_PORT = "http://127.0.0.1:9/v1"; // loopback (the model counts as local) and nothing listens

function tempBase(): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "finh-session-")));
}

function folder(base: string, name: string, files: Record<string, string> = {}): string {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
}

function config(base: string, env: Record<string, string> = {}): Config {
  return configFrom({ AUDIT_DIR: path.join(base, "audit"), SKILLS_DIR: "off", OLLAMA_BASE_URL: CLOSED_PORT, ...env });
}

/** A scripted model client; `id` names its one model. */
function scripted(id = "fake") {
  const faux = fauxProvider({ models: [{ id }] });
  const models = createModels({ identity: { attribution: null } });
  models.setProvider(faux.provider);
  const client: ModelClient = { model: faux.getModel(), streamFn: (m, c, o) => models.streamSimple(m, c, o) };
  return { faux, client };
}

interface Opened {
  session: Session;
  out: string[];
}

function open(o: Omit<SessionOptions, "chat"> & { chat?: boolean }): Opened {
  const out: string[] = [];
  const session = createSession({ chat: false, io: { write: (t) => void out.push(t), error: (l) => void out.push(l) }, ...o });
  return { session, out };
}

const auditLines = (s: Session) =>
  fs
    .readFileSync(s.auditPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string; session: string; [k: string]: unknown });

test("a session opens from settings: id, workspace, audit file, plain facts; close writes session_end once", async () => {
  const base = tempBase();
  const ws = folder(base, "ws", { "notes.txt": "Revenue was $1,234 million." });
  const { faux, client } = scripted();
  faux.setResponses([fauxAssistantMessage("Hello.")]);
  const { session } = open({ config: config(base), workspaceDir: ws, modelFor: () => client });
  try {
    assert.match(session.id, /^[0-9a-f]{6}$/);
    assert.equal(session.workspaceRoot, fs.realpathSync.native(ws));
    assert.equal(path.dirname(session.auditPath), path.join(base, "audit"));
    assert.deepEqual({ provider: session.info.provider, local: session.info.modelIsLocal, files: session.info.filesEnabled }, { provider: "ollama", local: true, files: true });
    assert.equal(await session.engine.ask("Hi?"), true);
  } finally {
    await session.close();
  }
  await session.close();
  const lines = auditLines(session);
  assert.equal(lines[0].type, "session_start");
  assert.equal(lines[0].workspace, session.workspaceRoot);
  assert.ok(lines.every((l) => l.session === session.id));
  assert.deepEqual(lines.filter((l) => l.type === "session_end").length, 1);
  assert.equal(lines[lines.length - 1].type, "session_end");
});

test("startup notes arrive through `note`, in the order the CLI printed them", async () => {
  const base = tempBase();
  const notes: string[] = [];
  const { client } = scripted();
  const { session } = open({ config: config(base, { PROVIDER: "anthropic", ALLOW_CLOUD_FILES: "off", PAGE_RERANK: "on", FACTS: "ask" }), workspaceDir: folder(base, "ws"), modelFor: () => client, note: (l) => notes.push(l) });
  try {
    assert.deepEqual(notes, ["PAGE_RERANK=on is ignored: it needs a local Ollama model and file tools.", "FACTS=ask is ignored: saved facts need file access."]);
    assert.equal(session.info.filesEnabled, false);
    assert.equal(session.info.facts, undefined);
  } finally {
    await session.close();
  }
});

test("switchModel: the next request goes to the new client and the engine reports the new model", async () => {
  const base = tempBase();
  const a = scripted("fake");
  const b = scripted("other");
  a.faux.setResponses([fauxAssistantMessage("From fake.")]);
  b.faux.setResponses([fauxAssistantMessage("From other.")]);
  const { session, out } = open({ config: config(base), workspaceDir: folder(base, "ws"), modelFor: (cfg) => (cfg.ollamaModel === "other" ? b.client : a.client) });
  try {
    session.switchModel("other");
    assert.equal(session.engine.modelId(), "other");
    await session.engine.ask("Who answers?");
    assert.match(out.join(""), /From other\./);
    assert.equal(a.faux.getPendingResponseCount(), 1);
    assert.ok(auditLines(session).some((l) => l.type === "model_switch" && l.to === "other"));
  } finally {
    await session.close();
  }
});

test("two sessions on two folders, asked at the same time: own audit files, own files, own figures", async () => {
  const base = tempBase();
  const wsA = folder(base, "a", { "a.txt": "Revenue in 2023 was $1,234 million." });
  const wsB = folder(base, "b", { "b.txt": "Headcount was 900." });
  const A = scripted();
  const B = scripted();
  A.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read_file", { path: "b.txt" }, { id: "a1" })], { stopReason: "toolUse" }), // B's file: not in A's folder
    fauxAssistantMessage([fauxToolCall("read_file", { path: "a.txt" }, { id: "a2" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Revenue in 2023 was $1,234 million."),
  ]);
  B.faux.setResponses([fauxAssistantMessage("Revenue in 2023 was $1,234 million."), fauxAssistantMessage("Revenue in 2023 was $1,234 million.")]); // read nowhere in B
  const a = open({ config: config(base), workspaceDir: wsA, modelFor: () => A.client });
  const b = open({ config: config(base), workspaceDir: wsB, modelFor: () => B.client });
  try {
    assert.notEqual(a.session.id, b.session.id);
    assert.notEqual(a.session.auditPath, b.session.auditPath);
    await Promise.all([a.session.engine.ask("What was revenue in 2023?"), b.session.engine.ask("What was revenue in 2023?")]);
    const ends = auditLines(a.session).filter((l) => l.type === "tool_end");
    assert.equal(ends[0].isError, true); // b.txt refused in A
    assert.equal(ends[1].isError, false);
    assert.match(a.out.join(""), /\$1,234 million/); // cited from A's own file
    assert.doesNotMatch(b.out.join(""), /1,234/); // the same figure in B was never read there: taken out
    assert.ok(auditLines(b.session).some((l) => l.type === "gate_decision" && (l.figures as number) > 0)); // by B's own gate, not by silence
    assert.ok(!auditLines(a.session).some((l) => l.type === "gate_decision" && (l.figures as number) > 0)); // A's figure was cited
    assert.ok(auditLines(b.session).every((l) => l.session === b.session.id));
  } finally {
    await Promise.all([a.session.close(), b.session.close()]);
  }
});

test("one workspace, one session: the same, a nested and a containing folder are refused, with no audit file", async () => {
  const base = tempBase();
  const outer = folder(base, "outer");
  const inner = folder(base, "outer/inner");
  const { client } = scripted();
  const first = open({ config: config(base), workspaceDir: inner, modelFor: () => client });
  try {
    const before = fs.readdirSync(path.join(base, "audit")).length;
    for (const dir of [inner, outer, folder(base, "outer/inner/deeper")]) {
      assert.throws(() => open({ config: config(base), workspaceDir: dir, modelFor: () => client }), new RegExp(`already open in session ${first.session.id}`));
    }
    assert.equal(fs.readdirSync(path.join(base, "audit")).length, before);
    const other = open({ config: config(base), workspaceDir: folder(base, "elsewhere"), modelFor: () => client }); // a separate folder opens
    await other.session.close();
  } finally {
    await first.session.close();
  }
  const again = open({ config: config(base), workspaceDir: inner, modelFor: () => client }); // freed by close
  await again.session.close();
});

test("the workspace is freed when opening fails after the claim, and when close cannot write session_end", async () => {
  const base = tempBase();
  const ws = folder(base, "ws");
  const { client } = scripted();
  const outside = folder(base, "skills-outside-the-project");
  assert.throws(() => open({ config: config(base, { SKILLS_DIR: outside }), workspaceDir: ws, modelFor: () => client }), /must be a folder inside the project/);
  const s = open({ config: config(base), workspaceDir: ws, modelFor: () => client }); // not held by the failed opening
  fs.chmodSync(s.session.auditPath, 0o444); // the log can no longer be written
  try {
    await s.session.close();
    assert.ok(s.session.engine.auditError());
  } finally {
    fs.chmodSync(s.session.auditPath, 0o644);
  }
  const again = open({ config: config(base), workspaceDir: ws, modelFor: () => client });
  await again.session.close();
});

test("onEvent reaches the engine: a question's events arrive through the session", async () => {
  const base = tempBase();
  const ws = folder(base, "ws");
  const { faux, client } = scripted();
  faux.setResponses([fauxAssistantMessage("Hello.")]);
  const events: HarnessEvent[] = [];
  const { session } = open({ config: config(base), workspaceDir: ws, modelFor: () => client, onEvent: (e) => void events.push(e) });
  try {
    assert.equal(await session.engine.ask("Hi?"), true);
  } finally {
    await session.close();
  }
  assert.deepEqual(events.map((e) => e.type).filter((t) => t === "answer" || t === "question_end"), ["answer", "question_end"]);
});
