import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { openWorkspace, type Workspace } from "../src/workspace.ts";
import { createDocStore } from "../src/documents/store.ts";
import { PdfError, type ParsedPdf } from "../src/documents/pdf.ts";
import { createEngine, type Engine } from "../src/engine.ts";
import { ENVELOPE } from "../src/audit.ts";
import { DEFAULT_FEATURES } from "../src/config.ts";
import { reasoningProfile } from "../src/reasoning.ts";
import type { EventSink, HarnessEvent } from "../src/events.ts";
import { parseContextConfig } from "../src/contextSettings.ts";
import { extractNumbers, normalise } from "../src/provenance.ts";
import * as D from "./fixtures/docKinds.ts";

const createNum = (s: string) => extractNumbers(normalise(s))[0];

// Whole questions through the real engine (real Pi agent, tools, guard, ledger, checks, references, audit records) with a
// scripted model: no Ollama, no network.
const PAGE = ["Consolidated Statements of Income", "(in millions)", "Year ended December 31  |  2022  |  2021", "Net sales  |  32,765  |  31,009", "Net income  |  5,921  |  5,100"].join("\n");

let base: string;
let ws: Workspace;
before(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "finh-engine-")));
  fs.mkdirSync(path.join(base, "ws"), { recursive: true });
  fs.mkdirSync(path.join(base, "project"));
  fs.writeFileSync(path.join(base, "ws", "a.pdf"), "fake");
  ws = openWorkspace(path.join(base, "ws"), path.join(base, "project"), []);
});
after(() => fs.rmSync(base, { recursive: true, force: true }));

interface Rig {
  engine: Engine;
  faux: ReturnType<typeof fauxProvider>;
  audit: { type: string; data: Record<string, any> }[];
  out: string[];
  err: string[];
  text: () => string;
}

interface RigOptions {
  failAuditAfter?: number;
  pages?: string[];
  docs?: ReturnType<typeof createDocStore>;
  statementTool?: boolean;
  fileListFirst?: boolean;
  workspace?: Workspace;
  filesEnabled?: boolean;
  chat?: boolean;
  /** The scripted model's context window and output cap (tokens). */
  window?: number;
  maxTokens?: number;
  serverContext?: (modelId: string) => Promise<number | undefined>;
  /** What happens to a figure that cannot be cited after the one repair (default: redact). */
  figureFallback?: "redact" | "warn";
  /** The read check (default 0: off, so the other tests are unchanged). */
  readMinPages?: number;
  /** The search-first part of the read check (default off, like the product). */
  readSearchFirst?: boolean;
  /** The model id the reasoning profile is chosen for (default "fake"; a Gemma tag has no thinking-off switch). */
  reasoningId?: string;
  /** The retry of an empty reply sends the fixed nudge (the engine default is on). */
  emptyReplyNudge?: boolean;
  /** Refuse a calculator call with an untraceable number (the rig default is off so the tests of the gate keep their calls; the engine default is on). */
  calcRefuse?: boolean;
  /** The ratio sentences in the system prompt (default off, like the product). */
  ratioGuidance?: boolean;
  /** Token limits (default 0: off, like the product). */
  tokenLimitQuestion?: number;
  tokenLimitSession?: number;
  /** Called after each audit record is kept (the lifecycle tests close the engine at a chosen record). */
  onAudit?: (type: string) => void;
  /** Told what happens while a question runs (src/events.ts). */
  onEvent?: EventSink;
}

function rig(opts: RigOptions = {}): Rig {
  const faux = fauxProvider(opts.window || opts.maxTokens ? { models: [{ id: "fake", ...(opts.window ? { contextWindow: opts.window } : {}), ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}) }] } : {});
  const models = createModels({ identity: { attribution: null } });
  models.setProvider(faux.provider);
  const audit: Rig["audit"] = [];
  const out: string[] = [];
  const err: string[] = [];
  const engine = createEngine({
    io: { write: (t) => void out.push(t), error: (l) => void err.push(l) },
    provider: "ollama",
    model: faux.getModel(),
    modelId: "fake",
    reasoning: reasoningProfile("ollama", undefined, opts.reasoningId ?? "fake"),
    streamFn: (m, c, o) => models.streamSimple(m, c, o),
    workspace: opts.workspace ?? ws,
    audit: {
      write(type, data) {
        if (opts.failAuditAfter !== undefined && audit.length >= opts.failAuditAfter) throw new Error("disk full");
        for (const k of ENVELOPE) if (data && k in data) throw new Error(`audit data may not use the reserved key "${k}"`); // as the real log does (src/audit.ts)
        audit.push({ type, data: (data ?? {}) as Record<string, any> });
        opts.onAudit?.(type);
      },
    },
    filesEnabled: opts.filesEnabled ?? true,
    // Left undefined, a switch takes the settings' default; the read check and the refusal are off unless a test asks for them.
    features: {
      calcShape: "expr",
      statementTool: opts.statementTool,
      fileListFirst: opts.fileListFirst,
      figureFallback: opts.figureFallback,
      readMinPages: opts.readMinPages ?? 0,
      readSearchFirst: opts.readSearchFirst,
      emptyReplyNudge: opts.emptyReplyNudge,
      calcRefuse: opts.calcRefuse ?? false,
      ratioGuidance: opts.ratioGuidance,
      tokenLimitQuestion: opts.tokenLimitQuestion,
      tokenLimitSession: opts.tokenLimitSession,
    },
    context: parseContextConfig({}),
    docs: opts.docs ?? createDocStore(ws, async (): Promise<ParsedPdf> => ({ pages: opts.pages ?? [PAGE] })),
    chat: opts.chat ?? false,
    links: false,
    ...(opts.serverContext ? { serverContext: opts.serverContext } : {}),
    ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
  });
  return { engine, faux, audit, out, err, text: () => out.join("") };
}
const types = (r: Rig) => r.audit.map((a) => a.type);
const find = (r: Rig, type: string) => r.audit.filter((a) => a.type === type);
const read = fauxToolCall("read_page", { path: "a.pdf", page: 1 }, { id: "t1" });

test("a read, a calculation and an answer: marks, references, checks and the audit trail", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("calculate", { inputs: { a: "32,765", b: "31,009" }, expr: "(a - b) / b", dp: 1, pct: true }, { id: "t2" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales were 32,765 in 2022, up 5.7%."),
  ]);
  const ok = await r.engine.ask("What were net sales in 2022, and the change from 2021?");
  assert.equal(ok, true);
  assert.deepEqual(r.err, []);
  assert.match(r.text(), /read page 1 of a.pdf/); // the dim tool-call line
  assert.match(r.text(), /Net sales were 32,765/);
  assert.match(r.text(), /\[1\]/); // the figure read from the page carries a reference mark
  const t = types(r);
  assert.equal(t[0], "session_start");
  for (const want of ["run_start", "tool_start", "tool_end", "message", "answer_shape", "provenance", "sources", "run_end"]) assert.ok(t.includes(want), `missing ${want}`);
  assert.equal(find(r, "tool_start").length, 2);
  assert.equal(find(r, "run_end")[0].data.outcome, "ok");
  assert.equal(find(r, "provenance")[0].data.unverified.length, 0);
  assert.ok(find(r, "sources")[0].data.entries.length >= 1);
  assert.equal(find(r, "period_units").length, 0); // the named year is the column the figure sits under
});

test("FIGURE_FALLBACK=warn: an answer that still has an uncited figure after the one repair is shown with a warning line", async () => {
  const r = rig({ figureFallback: "warn" });
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 99,999."), fauxAssistantMessage("Net sales were 99,999 in 2022.")]);
  assert.equal(await r.engine.ask("What were net sales in 2022?"), true);
  assert.match(r.text(), /Net sales were 99,999 in 2022\./);
  assert.match(r.text(), /\[check\] 1 figure not traced/);
  assert.equal(find(r, "provenance")[0].data.unverified.length, 1);
  assert.deepEqual(find(r, "gate_decision").map((d) => [d.data.stage, d.data.figures]), [["first", 1], ["repaired", 1]]);
});

test("a figure printed under another year than the question names is logged, never shown", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 31,009.")]);
  await r.engine.ask("What were net sales in 2022?");
  const found = find(r, "period_units")[0]?.data.findings;
  assert.equal(found?.length, 1);
  assert.match(found[0].detail, /31,009 is printed under the 2021 column; the question names 2022/);
  assert.doesNotMatch(r.text(), /printed under the 2021 column/);
});

test("a reply with no answer is retried once, then the answer is shown", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([]), fauxAssistantMessage("Hello there.")]);
  assert.equal(await r.engine.ask("hi"), true);
  assert.equal(find(r, "repair").length, 1);
  assert.match(r.text(), /\[repair\] the model returned an empty reply/);
  assert.match(r.text(), /Hello there\./);
  assert.equal(r.faux.state.callCount, 2);
});

test("a reply with no answer twice ends with a note, not a loop", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([]), fauxAssistantMessage([])]);
  await r.engine.ask("hi");
  assert.equal(find(r, "repair_failed").length, 1);
  assert.equal(r.faux.state.callCount, 2); // one retry only
  assert.match(r.text(), /the model returned no answer/);
});

test("a call that repeats an earlier one is not run: the model is told, the budget is not spent, the audit says so", async () => {
  const r = rig();
  let seen = "";
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("read_page", { path: "a.pdf", page: 1 }, { id: "t9" })], { stopReason: "toolUse" }),
    (context) => {
      seen = JSON.stringify(context.messages);
      return fauxAssistantMessage("Net sales were 32,765.");
    },
  ]);
  const ok = await r.engine.ask("What were net sales in 2022?");
  assert.equal(ok, true);
  assert.match(seen, /same call as one already made/);
  assert.deepEqual(find(r, "guard").filter((g) => g.data.kind === "repeat").map((g) => g.data.free), [true]);
  assert.equal(find(r, "guard").filter((g) => g.data.kind === "call").length, 1); // only the first read counted
  assert.equal(find(r, "run_end")[0].data.outcome, "ok");
  assert.equal(find(r, "budget_note").length, 0);
});

test("a model that never stops calling tools is stopped by the guard", async () => {
  const r = rig();
  const call = (i: number) => fauxAssistantMessage([fauxToolCall("list_files", { path: "." }, { id: `c${i}` })], { stopReason: "toolUse" });
  r.faux.setResponses(Array.from({ length: 40 }, (_, i) => call(i)));
  const ok = await r.engine.ask("list everything forever");
  assert.equal(ok, false);
  assert.equal(find(r, "run_end")[0].data.outcome, "guard_tripped");
  // The guard counts ten calls (eight allowed, one refused softly, one more that trips) and the model is asked ten times, not forty.
  assert.deepEqual(find(r, "guard").map((g) => g.data.kind), [...Array(10).fill("call"), "tripped"]);
  assert.equal(r.faux.state.callCount, 10);
  assert.match(r.err.join("\n"), /Stopped: tool-call limit reached \(8 per question\)/);
});

test("a model error is reported once and the question ends in error", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "model exploded" })]);
  assert.equal(await r.engine.ask("hi"), false);
  assert.equal(find(r, "run_end")[0].data.outcome, "error");
  assert.match(r.err.join("\n"), /Error:/);
});

test("the audit log fails closed: after a write error nothing more runs", async () => {
  const r = rig({ failAuditAfter: 3 });
  r.faux.setResponses([fauxAssistantMessage("fine"), fauxAssistantMessage("never asked")]);
  assert.equal(await r.engine.ask("hi"), false);
  assert.match(r.engine.auditError() ?? "", /disk full/);
  assert.match(r.err.join("\n"), /Audit log write failed/);
  assert.equal(r.faux.state.callCount, 1); // the second reply was never requested
});

test("/new clears the ledger, /context shows or changes the level, /model switch is recorded", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 32,765.")]);
  await r.engine.ask("What were net sales in 2022?");
  assert.ok(r.engine.ledger.findAll(createNum("32,765")).length > 0);
  r.engine.newConversation();
  assert.equal(r.engine.ledger.findAll(createNum("32,765")).length, 0);
  assert.deepEqual(r.engine.agent.state.messages.filter((m: any) => m.role !== "system"), []);
  assert.ok(types(r).includes("session_reset"));

  r.out.length = 0;
  r.engine.contextCommand("strict");
  assert.equal(find(r, "context_level")[0].data.to, "strict");
  r.engine.contextCommand("nonsense");
  assert.match(r.text(), /Unknown level/);

  r.engine.useModel(r.faux.getModel(), "other", reasoningProfile("ollama", undefined, "other"));
  assert.equal(find(r, "model_switch")[0].data.to, "other");
});


test("the structured content of a read reaches the host but never the model", async () => {
  const r = rig();
  let seen = "";
  let host: any;
  r.engine.agent.subscribe((e) => {
    if (e.type === "tool_execution_end") host = e.result.structuredContent;
  });
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    (context) => {
      seen = JSON.stringify(context.messages);
      return fauxAssistantMessage("Net sales were 32,765.");
    },
  ]);
  await r.engine.ask("What were net sales in 2022?");
  assert.match(seen, /Net sales/); // the page text is there
  assert.doesNotMatch(seen, /pageLines|structuredContent|lineOffset/); // the host's side data is not
  assert.equal(host.shown[0].meta.page, 1); // the host did get it
});

test("a guard cut of a long result keeps the structured content", async () => {
  const { createGuard } = await import("../src/guard.ts");
  const guard = createGuard({ maxCallsPerRun: 8, maxOutputChars: 10, maxTotalChars: 1000, log: () => {} });
  const structured = { shown: [{ label: "x", text: "y", meta: { file: "x" } }] };
  const after = await guard.afterToolCall({ toolCall: { name: "read_page" }, result: { content: [{ type: "text", text: "z".repeat(50) }], details: {}, structuredContent: structured } } as never);
  assert.match((after?.content?.[0] as { text: string }).text, /output truncated/);
  assert.deepEqual(after?.structuredContent, structured);
});

test("a read and a calculation in one reply: the ledger is fed before the calculation is checked", async () => {
  const r = rig();
  let calcText = "";
  r.faux.setResponses([
    fauxAssistantMessage([read, fauxToolCall("calculate", { inputs: { a: "32,765", b: "31,009" }, expr: "(a - b) / b", dp: 1, pct: true }, { id: "t2" })], { stopReason: "toolUse" }),
    (context) => {
      calcText = JSON.stringify(context.messages.filter((m: any) => m.role === "toolResult" && m.toolName === "calculate"));
      return fauxAssistantMessage("Net sales rose 5.7%.");
    },
  ]);
  await r.engine.ask("What was the change in net sales from 2021 to 2022?");
  assert.match(calcText, /5\.7%/);
  assert.doesNotMatch(calcText, /not found in the file text/);
});

test("a read of the whole page and of a passage both feed the ledger (read_file too)", async () => {
  fs.writeFileSync(path.join(base, "ws", "n.txt"), "Revenue was 777 in the year.");
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read_page", { path: "a.pdf", page: 1, find: "net income" }, { id: "p" }), fauxToolCall("read_file", { path: "n.txt" }, { id: "f" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net income was 5,921 and revenue 777."),
  ]);
  await r.engine.ask("net income and revenue?");
  assert.equal(find(r, "provenance")[0].data.unverified.length, 0);
});

test("stop() ends an answer in progress as aborted; it does nothing when idle", async () => {
  const r = rig();
  assert.equal(r.engine.stop(), false);
  r.faux.setResponses([(() => { r.engine.stop(); return fauxAssistantMessage("late"); }) as never]);
  await r.engine.ask("hi");
  assert.equal(find(r, "run_end")[0].data.outcome, "aborted");
});

test("get_line_item: the structured row is traced, referenced and counted like a page read; the prompt tells the model to call it first", async () => {
  const r = rig({ pages: D.REAL_10K, statementTool: true });
  r.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("get_line_item", { path: "a.pdf", concept: "total_assets", period: "2022" }, { id: "g1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Total assets were 5,600 at the end of 2022."),
  ]);
  assert.equal(await r.engine.ask("What were total assets at the end of 2022?"), true);
  assert.deepEqual(r.err, []);
  assert.match(r.text(), /\[1\]/); // the figure carries a reference mark
  assert.equal(find(r, "provenance")[0].data.unverified.length, 0);
  assert.ok(find(r, "sources")[0].data.entries.length >= 1);
  const start = find(r, "session_start")[0].data;
  assert.ok(start.tools.includes("get_line_item"));
  assert.match(start.systemPrompt, /call get_line_item first/);
  assert.equal(find(r, "period_units").length, 0);
});

test("get_line_item: it is off unless asked for: no tool and no prompt sentence", async () => {
  const r = rig();
  const start = find(r, "session_start")[0].data;
  assert.ok(!start.tools.includes("get_line_item"));
  assert.doesNotMatch(start.systemPrompt, /get_line_item/);
});

const seenFirst = (r: Rig) => {
  const box = { text: "" };
  r.faux.setResponses([
    (context) => {
      box.text = JSON.stringify(context.messages.filter((m: any) => m.role === "user"));
      return fauxAssistantMessage("ok");
    },
  ]);
  return box;
};

const COVER_PAGE = "UNITED STATES\nSECURITIES AND EXCHANGE COMMISSION\nFORM 10-K\nANNUAL REPORT PURSUANT TO SECTION 13 OR 15(d) OF THE SECURITIES EXCHANGE ACT OF 1934\nFor the fiscal year ended January 28, 2023\nCommission file number 1-1234\nACME CORP\n(Exact name of registrant as specified in its charter)\nDelaware | 12-3456789\n(State or other jurisdiction of | (I.R.S. Employer";

test("the file list in the first message says which filing each PDF is; the audit counts them; /files shows the same to the user", async () => {
  const r = rig({ pages: [COVER_PAGE] });
  const first = seenFirst(r);
  await r.engine.ask("What were net sales?");
  assert.match(first.text, /a\.pdf {2}\(4 B\) {2}— {2}ACME CORP · 10-K · FY ended January 28, 2023/);
  assert.match(first.text, /read from each PDF's cover/);
  assert.equal(find(r, "file_listing")[0].data.identified, 1);

  const before = r.out.length;
  await r.engine.filesCommand();
  const shown = r.out.slice(before).join("");
  assert.match(shown, /\[2 files in the workspace\]/);
  assert.match(shown, /a\.pdf {2}\(4 B\) {2}— {2}ACME CORP · 10-K · FY ended January 28, 2023/);
  assert.deepEqual(find(r, "files_command").map((a) => a.data), [{ count: 2, identified: 1 }]);

  const off = rig({ filesEnabled: false });
  await off.engine.filesCommand();
  assert.match(off.text(), /File access is off/);
  assert.equal(find(off, "files_command").length, 0);
});

test("Ctrl+C while the covers are being read stops the question before the model is asked; the next question still carries the list", async () => {
  let looks = 0;
  let lookBegun!: () => void;
  const begun = new Promise<void>((res) => (lookBegun = res)); // resolved by the loader itself: no guess about how long the look takes to start
  const hang = createDocStore(ws, undefined, (_b, signal) => (++looks > 1 ? Promise.resolve({ pages: [PAGE] }) : new Promise<ParsedPdf>((_, reject) => { lookBegun(); signal?.addEventListener("abort", () => reject(new PdfError("aborted", "cancelled"))); })));
  const r = rig({ docs: hang });
  let asked = 0;
  r.faux.setResponses([() => (asked++, fauxAssistantMessage("ok"))]);
  const q = r.engine.ask("What were net sales?");
  await begun;
  assert.equal(r.engine.stop(), true); // the look is running: Ctrl+C is taken
  await q;
  assert.equal(asked, 0); // the model was never asked
  assert.equal(find(r, "run_end")[0].data.outcome, "aborted");
  assert.equal(find(r, "file_listing").length, 0);
  assert.equal(r.engine.stop(), false); // nothing is running any more
  const next = seenFirst(r);
  await r.engine.ask("Again?");
  assert.match(next.text, /Files in the workspace/); // the list was not used up
});

test("the first question of a conversation carries the small workspace's file list; later ones and the checks do not", async () => {
  const r = rig();
  const first = seenFirst(r);
  await r.engine.ask("What were net sales in 2022?");
  assert.match(first.text, /What were net sales in 2022\?/);
  assert.match(first.text, /Files in the workspace, listed by the harness/);
  assert.match(first.text, /\[2 files in the workspace\]/); // a.pdf and a text file another test wrote
  assert.match(first.text, /a\.pdf {2}\(4 B\)/);
  assert.equal(find(r, "file_listing").length, 1);
  assert.equal(find(r, "file_listing")[0].data.count, 2);
  assert.equal(find(r, "run_start")[0].data.text, "What were net sales in 2022?"); // the audit keeps the user's own words
  // second question in the same conversation: no list
  const second = seenFirst(r);
  await r.engine.ask("And net income?");
  assert.doesNotMatch(second.text.split("And net income?")[1] ?? "", /Files in the workspace/);
  assert.equal(find(r, "file_listing").length, 1);
  // a new conversation lists again
  r.engine.newConversation();
  const third = seenFirst(r);
  await r.engine.ask("Again?");
  assert.match(third.text, /Files in the workspace/);
  assert.equal(find(r, "file_listing").length, 2);
});

test("the file list is left out when the switch is off, when the workspace is large or empty", async () => {
  const off = rig({ fileListFirst: false });
  const a = seenFirst(off);
  await off.engine.ask("Q?");
  assert.doesNotMatch(a.text, /Files in the workspace/);
  const big = path.join(base, "big");
  fs.mkdirSync(big);
  for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(big, `f${i}.pdf`), "x");
  const bigRig = rig({ workspace: openWorkspace(big, path.join(base, "project"), []) });
  const b = seenFirst(bigRig);
  await bigRig.engine.ask("Q?");
  assert.doesNotMatch(b.text, /Files in the workspace/);
  assert.equal(find(bigRig, "file_listing").length, 0);
  const none = path.join(base, "none");
  fs.mkdirSync(none);
  const emptyRig = rig({ workspace: openWorkspace(none, path.join(base, "project"), []) });
  const e = seenFirst(emptyRig);
  await emptyRig.engine.ask("Q?");
  assert.doesNotMatch(e.text, /Files in the workspace/);
});

test("each assistant reply is recorded with its timing and character counts", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 32,765.")]);
  await r.engine.ask("What were net sales in 2022?");
  const replies = find(r, "message").filter((m) => m.data.message.role === "assistant");
  assert.equal(replies.length, 2);
  for (const m of replies) {
    const t = m.data.timing;
    assert.equal(typeof t.totalMs, "number");
    assert.ok(t.totalMs >= 0);
    assert.ok(t.ttftMs === null || t.ttftMs <= t.totalMs);
    for (const k of ["thinkingChars", "textChars", "callChars"]) assert.equal(typeof t[k], "number");
  }
  assert.ok(replies[0].data.timing.callChars > 0); // the tool call
  assert.equal(replies[1].data.timing.textChars, "Net sales were 32,765.".length);
  assert.equal(find(r, "message").find((m) => m.data.message.role === "toolResult")!.data.timing, undefined); // only replies carry timing
});

test("a prompt near the window gives the context warning once, and the meter with the /new hint in chat", async () => {
  const r = rig({ window: 1000, chat: true });
  r.faux.setResponses([fauxAssistantMessage("Fine.")]);
  await r.engine.ask("pad ".repeat(850));
  assert.match(r.text(), /\[context\] this step's prompt used \d+ of 1000 tokens/);
  assert.equal(find(r, "context_warning").length, 1);
  assert.match(r.text(), /context \d+% \(\S+ of 1\.0k\): near the limit; \/new starts a fresh conversation/);
  assert.doesNotMatch(r.text(), /\n\n\n/); // the notes and footer lines never leave two blank lines in a row
});

test("the meter is plain and has no /new hint in a one-off question", async () => {
  const r = rig({ window: 100000, chat: false });
  r.faux.setResponses([fauxAssistantMessage("Fine.")]);
  await r.engine.ask("hi");
  assert.match(r.text(), /tokens \S+ in · \S+ out \| context \d+% \(\S+ of 100\.0k\)/); // one-off: no session part (it equals the question)
  assert.doesNotMatch(r.text(), /\/new|session/);
  assert.equal(find(r, "context_warning").length, 0);
});

test("the server's window is checked once per model; a different one is warned about, recorded and used", async () => {
  let asked = 0;
  const r = rig({
    serverContext: async () => {
      asked++;
      return 4096;
    },
  });
  r.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);
  await r.engine.ask("hi");
  assert.match(r.text(), /Ollama is running fake with a 4096-token window/);
  assert.deepEqual([find(r, "context_mismatch")[0].data.actual, r.engine.agent.state.model.contextWindow], [4096, 4096]);
  await r.engine.ask("again");
  assert.equal(asked, 1); // not asked again for the same model
  r.engine.useModel(r.faux.getModel(), "other", reasoningProfile("ollama", undefined, "other"));
  await r.engine.ask("and again");
  assert.equal(asked, 2); // a model switch asks again
});

test("a runaway reply is cut off while it streams and the question is retried once", async () => {
  const r = rig({ maxTokens: 50 }); // 50 tokens: a reply over 300 characters is a runaway
  r.faux.setResponses([fauxAssistantMessage("x".repeat(1000)), fauxAssistantMessage("Done.")]);
  assert.equal(await r.engine.ask("hi"), true);
  assert.equal(find(r, "runaway").length, 1);
  assert.equal(find(r, "runaway_retry").length, 1);
  assert.match(r.text(), /\[stopped\] one reply longer than 300 characters/);
  assert.ok(r.text().indexOf("xxxxxxxxxx") >= 0 && r.text().indexOf("xxxxxxxxxx") < r.text().indexOf("[stopped]")); // the text that looped comes first, then the stop line
  assert.match(r.text(), /\[repair\] the model got stuck in a loop/);
  assert.match(r.text(), /Done\./);
  assert.equal(r.faux.state.callCount, 2);
  assert.doesNotMatch(r.text(), /\n\n\n/);
});

test("the runaway cap follows the model chosen with /model", async () => {
  const r = rig({ maxTokens: 50 });
  r.engine.useModel({ ...r.faux.getModel(), maxTokens: 16384 }, "big", reasoningProfile("ollama", undefined, "big"));
  r.faux.setResponses([fauxAssistantMessage("x".repeat(1000))]);
  assert.equal(await r.engine.ask("hi"), true);
  assert.equal(find(r, "runaway").length, 0);
  assert.equal(r.faux.state.callCount, 1);
});

test("a spent file-reading budget refuses further reads (soft stop) and the answer carries a note", async () => {
  const page = (n: number) => ["Consolidated Statements of Income", "(in millions)", "Year ended December 31  |  2022  |  2021", ...Array.from({ length: 80 }, (_, i) => `Row ${n}-${i} filler text for the page  |  ${i + 1}  |  ${i + 2}`)].join("\n");
  const r = rig({ pages: [1, 2, 3, 4, 5, 6, 7].map(page) }); // about 3,800 characters each: the 20,000-character budget is spent after six
  let last = "";
  r.faux.setResponses([
    ...[1, 2, 3, 4, 5, 6, 7].map((n) => fauxAssistantMessage([fauxToolCall("read_page", { path: "a.pdf", page: n }, { id: `r${n}` })], { stopReason: "toolUse" })),
    (context) => {
      last = JSON.stringify(context.messages.filter((m: any) => m.role === "toolResult").at(-1));
      return fauxAssistantMessage("I could not read more.");
    },
  ]);
  assert.equal(await r.engine.ask("Summarise the filing."), true);
  assert.ok(find(r, "guard").some((g) => g.data.kind === "blocked"));
  assert.match(last, /No more tool calls are available/);
  assert.equal(find(r, "budget_note").length, 1);
  assert.equal(find(r, "run_end")[0].data.outcome, "ok");
});

test("without file access there is no file tool and no file list", async () => {
  const r = rig({ filesEnabled: false });
  r.faux.setResponses([fauxAssistantMessage("Hello.")]);
  await r.engine.ask("hi");
  const start = find(r, "session_start")[0].data;
  assert.deepEqual(start.tools, ["calculate"]);
  assert.equal(start.filesEnabled, false);
  assert.equal(start.sampling, null); // the scripted model has no sampling settings: the model's own defaults
  assert.equal(find(r, "file_listing").length, 0);
});

test("a reply with thinking shows a thinking line on its own line and records the thinking size", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([fauxThinking("let me see"), fauxText("Done.")])]);
  await r.engine.ask("hi");
  assert.match(r.text(), /thinking…\S*\n\S*writing…\S*\nDone\./); // the answer is held until the reply ends; a status line stands in
  assert.equal(find(r, "message").find((m) => m.data.message.role === "assistant")!.data.timing.thinkingChars, "let me see".length);
});

// ---- holding replies: only an answer is shown; a draft in a tool-call reply stays in the audit log -------------------------

test("text written in a reply that ends in a tool call is never shown; the answer is printed whole when its reply ends", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([fauxText("Draft: net sales were 99,999."), read], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales were 32,765 in 2022."),
  ]);
  assert.equal(await r.engine.ask("What were net sales in 2022?"), true);
  assert.doesNotMatch(r.text(), /Draft: net sales were 99,999/);
  assert.match(r.text(), /Net sales were 32,765.*\[1\].* in 2022\./); // the mark belongs to the answer's figure, not to the draft's
  assert.doesNotMatch(r.text(), /\[check\].*not traced/); // the draft's figure was never shown, so it is not reported
  const replies = find(r, "message").filter((m) => m.data.message.role === "assistant");
  assert.ok(JSON.stringify(replies[0].data.message).includes("Draft: net sales were 99,999")); // the audit log keeps the draft
  assert.deepEqual(find(r, "reply_disposition").map((d) => d.data.kind), ["working", "answer"]);
  assert.equal(find(r, "provenance")[0].data.unverified.length, 1); // all assistant text, as before
  assert.equal(find(r, "gate_decision")[0].data.untraced.length, 0); // the gate judges only the answer, not the draft
  assert.equal(find(r, "figure_gate").length, 0); // the old count of the shown answer is no longer written
});

test("one writing line per reply, then the whole answer", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage("Hello there.")]);
  await r.engine.ask("hi");
  assert.equal((r.text().match(/writing…/g) ?? []).length, 1);
  assert.match(r.text(), /writing…\S*\nHello there\./);
});

test("an answer that ends at the output cap is printed", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 32,765.", { stopReason: "length" })]);
  await r.engine.ask("hi");
  assert.match(r.text(), /Net sales were 32,765/);
});

test("a reply cut off by an error is printed as it is, even when it had a tool call", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([fauxText("half an answ"), read], { stopReason: "error", errorMessage: "boom" })]);
  assert.equal(await r.engine.ask("hi"), false);
  assert.match(r.text(), /half an answ/);
  assert.match(r.text(), /\[the answer is incomplete\]/);
});

test("a hard stop with text only in the last tool-call reply still shows that text once, with one incomplete note", async () => {
  const r = rig();
  const call = (i: number) => fauxAssistantMessage([fauxText(`step ${"abcdefghijklmnopqrstuvwxyz"[i % 26]}`), fauxToolCall("list_files", { path: "." }, { id: `c${i}` })], { stopReason: "toolUse" });
  r.faux.setResponses(Array.from({ length: 40 }, (_, i) => call(i)));
  assert.equal(await r.engine.ask("list everything forever"), false);
  assert.equal((r.text().match(/step [a-z]\b/g) ?? []).length, 1);
  assert.equal((r.text().match(/\[the answer is incomplete\]/g) ?? []).length, 1);
});

test("reasoning shown as a last resort is not followed by an earlier draft", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([fauxText("my draft"), read], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxThinking("first reasoning")]),
    fauxAssistantMessage([fauxThinking("second reasoning")]),
  ]);
  await r.engine.ask("hi");
  assert.match(r.text(), /second reasoning/);
  assert.doesNotMatch(r.text(), /my draft/);
});

test("a new question starts with nothing held: drafts of an earlier question are never shown", async () => {
  const r = rig({ chat: true });
  r.faux.setResponses([
    fauxAssistantMessage([fauxText("draft one"), read], { stopReason: "toolUse" }),
    fauxAssistantMessage("Answer one."),
    fauxAssistantMessage([fauxText("draft two"), fauxToolCall("list_files", { path: "." }, { id: "t9" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Answer two."),
  ]);
  await r.engine.ask("first?");
  await r.engine.ask("second?");
  assert.doesNotMatch(r.text(), /draft (one|two)/);
  assert.match(r.text(), /Answer one\.[^]*Answer two\./);
});

test("the system prompt tells the model how the harness tells figures from labels", () => {
  const r = rig();
  const prompt = find(r, "session_start")[0].data.systemPrompt as string;
  assert.match(prompt, /checks every figure you write/);
  assert.match(prompt, /COVID-19, Rule 10b-5, ASC 606, 30-day\) are labels, not figures/);
});

test("the engine records a calculation in the ledger before the next call: a later step may use it, the answer may quote it", async () => {
  const r = rig();
  let secondResult = "";
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage(
      [
        fauxToolCall("calculate", { inputs: { a: "32,765", b: "31,009" }, expr: "(a - b) / b", dp: 1, pct: true }, { id: "c1" }),
        fauxToolCall("calculate", { inputs: { g: "5.7%" }, expr: "g * 2", dp: 1, pct: true }, { id: "c2" }),
      ],
      { stopReason: "toolUse" },
    ),
    (context) => {
      secondResult = JSON.stringify(context.messages.filter((m: any) => m.role === "toolResult" && m.toolCallId === "c2"));
      return fauxAssistantMessage("Net sales rose 5.7%, and twice that is 11.4%.");
    },
  ]);
  await r.engine.ask("What was the change in net sales from 2021 to 2022?");
  assert.match(secondResult, /"toolCallId":"c2"/); // the second result was captured
  assert.doesNotMatch(secondResult, /was not found in the file text/); // 5.7% came from the first calculation
  assert.equal(find(r, "provenance")[0].data.unverified.length, 0);
  assert.ok(find(r, "provenance")[0].data.counts.C >= 2);
  assert.equal(find(r, "ledger_feed_error").length, 0);
});

// ---- citations: a calculated figure shows its formula, its printed operands and the rows they came from -------------------

const calcCall = (inputs: Record<string, string>, expr: string, extra: Record<string, unknown> = {}, id = "t2") => fauxAssistantMessage([fauxToolCall("calculate", { inputs, expr, ...extra }, { id })], { stopReason: "toolUse" });

test("a calculated figure carries a mark, and its entry shows the formula and the entry of its operands", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), calcCall({ a: "32,765", b: "31,009" }, "(a - b) / b", { dp: 1, pct: true }), fauxAssistantMessage("Net sales rose 5.7% in 2022.")]);
  assert.equal(await r.engine.ask("What was the change in net sales in 2022?"), true);
  assert.match(r.text(), /Net sales rose 5\.7%.*\[1\].* in 2022\./);
  assert.match(r.text(), /\[1\]  5\.7% = \(32,765 - 31,009\) \/ 31,009   inputs from \[2\]/);
  assert.match(r.text(), /\[2\]  a\.pdf  p\.1/);
  assert.match(r.text(), /Figures are matched by value on the page: check the row and column\./);
  const c = find(r, "citations")[0].data.figures[0];
  assert.deepEqual([c.figure, c.kind, c.marks, c.step], ["5.7%", "calc", [1], "result"]);
  assert.deepEqual(c.operands.map((o: any) => [o.name, o.how, o.page]), [["a", "page", 1], ["b", "page", 1]]);
});

test("a calculation with an operand that was never printed, or a number the model converted itself, gets no mark", async () => {
  const r = rig({ figureFallback: "warn" });
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), calcCall({ a: "32,765", b: "30,000" }, "(a - b) / b", { dp: 1, pct: true }), fauxAssistantMessage("Net sales rose 9.2% in 2022."), fauxAssistantMessage("Net sales rose 9.2% in 2022.")]);
  await r.engine.ask("What was the change in net sales in 2022?");
  assert.doesNotMatch(r.text(), /9\.2%.*\[\d\]/);
  const c = find(r, "citations")[0].data.figures.find((f: any) => f.figure === "9.2%");
  assert.equal(c.kind, "uncited");
  assert.match(c.reason, /30,000/);
  const r2 = rig({ figureFallback: "warn" });
  r2.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), calcCall({ a: "32,765" }, "a * 0.41", { dp: 1 }), fauxAssistantMessage("It is 13,433.7."), fauxAssistantMessage("It is 13,433.7.")]);
  await r2.engine.ask("What is 41% of net sales in 2022?");
  assert.equal(find(r2, "citations")[0].data.figures.find((f: any) => f.figure === "13,433.7").kind, "uncited"); // 0.41 is the model's own conversion of 41%
});

test("two questions in one chat keep separate calculation entries: the same step name is two calculations", async () => {
  const r = rig({ chat: true });
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    calcCall({ a: "32,765", b: "31,009" }, "a - b", {}, "c1"),
    fauxAssistantMessage("The increase was 1,756."),
    calcCall({ a: "5,921", b: "5,100" }, "a - b", {}, "c2"),
    fauxAssistantMessage("Net income rose by 821."),
  ]);
  await r.engine.ask("What was the increase in net sales?");
  await r.engine.ask("And in net income?");
  const calls = find(r, "citations").map((c) => c.data.figures.find((f: any) => f.kind === "calc").call);
  assert.deepEqual(calls, [1, 2]);
  assert.match(r.text(), /\[1\]  821 = 5,921 - 5,100/);
});

test("a quote whose scale word contradicts the page's unit is not marked", async () => {
  const r = rig({ figureFallback: "warn" });
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were $32,765 billion in 2022."), fauxAssistantMessage("Net sales were $32,765 billion in 2022.")]);
  await r.engine.ask("What were net sales in 2022?");
  assert.doesNotMatch(r.text(), /32,765 billion.*\[\d\]/);
  assert.match(find(r, "citations")[0].data.figures[0].reason, /another unit/);
});

test("the same value on two rows: the row named in the sentence is the one cited", async () => {
  const pages = [["Statements", "(in millions)", "Year ended December 31  |  2022  |  2021", "Net sales  |  5,000  |  4,000", "Total assets  |  5,000  |  4,500"].join("\n")];
  const r = rig({ pages });
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Total assets were 5,000 in 2022.")]);
  await r.engine.ask("What were total assets in 2022?");
  assert.match(r.text(), /Total assets +\[5,000\]/);
  assert.doesNotMatch(r.text(), /Net sales +\[5,000\]/);
});


// ---- the figure gate: an answer is checked before it is shown; one repair; what still cannot be cited is left out --------------

test("the gate: a draft with an uncited figure is never shown; one repair message names it; the repaired answer is shown with its calculation", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales rose 5.6% in 2022."), // the model's own arithmetic
    calcCall({ a: "32,765", b: "31,009" }, "(a - b) / b", { dp: 1, pct: true }, "t3"),
    fauxAssistantMessage("Net sales rose 5.7% in 2022."),
  ]);
  assert.equal(await r.engine.ask("What was the change in net sales in 2022?"), true);
  assert.doesNotMatch(r.text(), /5\.6%/); // the draft is never shown
  assert.match(r.text(), /Net sales rose 5\.7%.*\[1\].* in 2022\./);
  assert.match(r.text(), /\[1\]  5\.7% = \(32,765 - 31,009\) \/ 31,009/);
  assert.doesNotMatch(r.text(), /\[check\]/);
  assert.deepEqual(find(r, "gate_decision").map((d) => [d.data.stage, d.data.figures]), [["first", 1], ["repaired", 0]]);
  const repair = find(r, "gate_repair")[0].data;
  assert.match(repair.text, /"5\.6%" in: "Net sales rose 5\.6% in 2022\."/);
  assert.match(repair.text, /call calculate/);
  assert.ok(find(r, "message").some((m) => m.data.message.role === "user" && m.data.message.harness === "repair")); // the audit log holds the repair message
  const shown = find(r, "answer_shown")[0].data;
  assert.deepEqual([shown.repaired, shown.redacted, shown.withheld], [true, 0, false]);
  assert.match(shown.text, /5\.7%/);
  assert.equal(find(r, "run_end")[0].data.outcome, "ok");
  assert.equal(r.faux.state.callCount, 4);
});

test("the gate: a clean answer is shown at once, with no repair", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  await r.engine.ask("What were net sales in 2022?");
  assert.equal(find(r, "gate_repair").length, 0);
  assert.equal(r.faux.state.callCount, 2);
  assert.deepEqual(find(r, "gate_decision").map((d) => d.data.stage), ["first"]);
});

test("the gate: when the second try gives no answer, the repair leaves the conversation and the first answer is shown without its uncited sentence", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales were about 99,999 in 2022. Net sales in 2022 were 32,765 on the income statement."),
    fauxAssistantMessage([]), // the repair gets an empty reply
  ]);
  assert.equal(await r.engine.ask("What were net sales in 2022?"), true); // what went wrong in the second try is not the question's outcome
  assert.doesNotMatch(r.text(), /99,999/);
  assert.match(r.text(), /Net sales in 2022 were 32,765/);
  assert.match(r.text(), /Left out: a sentence with a figure that could not be traced/);
  assert.equal(find(r, "gate_repair_failed").length, 1);
  assert.equal(find(r, "run_end")[0].data.outcome, "ok");
  assert.ok(!(r.engine.agent.state.messages as any[]).some((m) => m.harness === "repair")); // the repair and its replies are gone
  const shown = find(r, "answer_shown")[0].data;
  assert.deepEqual([shown.repaired, shown.redacted, shown.withheld], [false, 1, false]);
  assert.doesNotMatch(shown.text, /99,999/); // the log says what the user saw, not the rejected draft
});

test("the gate: an answer whose figures all fail is withheld with one fixed line", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 99,999."), fauxAssistantMessage("Net sales were 99,999.")]);
  await r.engine.ask("What were net sales in 2022?");
  assert.doesNotMatch(r.text(), /99,999/);
  assert.match(r.text(), /The answer was withheld: its figures could not be traced to a page or the calculator\./);
  assert.equal(find(r, "answer_shown")[0].data.withheld, true);
});

test("the gate: while the reading budget is open the repair message offers to open another page", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 99,999."), fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  await r.engine.ask("What were net sales in 2022?");
  assert.match(find(r, "gate_repair")[0].data.text, /open that page/); // budget not spent: the clause is there
});

test("the gate: no repair after a stop by the user; the second try is quiet when it is cut off", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 99,999."), (() => { r.engine.stop(); return fauxAssistantMessage("late"); }) as never]);
  await r.engine.ask("What were net sales in 2022?");
  assert.equal(find(r, "run_end")[0].data.outcome, "aborted");
  assert.doesNotMatch(r.text(), /99,999/);
  assert.equal(find(r, "answer_shown").length, 0);
});

test("the gate: a partial reply and the reasoning fallback lose their uncited sentences too", async () => {
  const r = rig();
  r.faux.setResponses([fauxAssistantMessage([fauxText("Net sales were 99,999. More text follows."), read], { stopReason: "error", errorMessage: "boom" })]);
  await r.engine.ask("hi");
  assert.doesNotMatch(r.text(), /99,999/);
  assert.match(r.text(), /More text follows\./);
  const r2 = rig();
  r2.faux.setResponses([fauxAssistantMessage([fauxThinking("Net sales were 99,999.")]), fauxAssistantMessage([fauxThinking("Net sales were 99,999. Other words here.")])]);
  await r2.engine.ask("hi");
  assert.doesNotMatch(r2.text(), /99,999/);
});

test("the gate: the next question in a chat still has its first question and page text; the repair message belongs to the question it was sent in", async () => {
  const r = rig({ chat: true });
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales rose 5.6% in 2022."),
    calcCall({ a: "32,765", b: "31,009" }, "(a - b) / b", { dp: 1, pct: true }, "t3"),
    fauxAssistantMessage("Net sales rose 5.7% in 2022."),
    fauxAssistantMessage("Net income was 5,921 in 2022."),
  ]);
  await r.engine.ask("What was the change in net sales in 2022?");
  await r.engine.ask("And net income?");
  const msgs = r.engine.agent.state.messages as any[];
  assert.equal(msgs.filter((m) => m.role === "user" && m.harness !== "repair").length, 2); // two questions, one tagged repair message between
  assert.equal(msgs.filter((m) => m.harness === "repair").length, 1);
});

// ---- the read check (src/readcheck.ts): READ_MIN_PAGES ----
const TOPIC_PAGES = [PAGE, "Business overview\nNet sales grew on pricing.", "Risk factors\nNet sales depend on currency.", "Outlook\nNet sales may change next year."];
const LONG_ONE = "The company reports higher net sales this year than last year, and the filing explains that growth came from several areas.\n* Pricing improved across most product lines during the year.\n* Volume rose in the largest region while a smaller region declined.\n* Currency effects reduced the reported total somewhat.\n* Management expects similar conditions to continue next year.";
const LONG_TWO = "The company reports higher net sales this year than last year; the pages explain why.\n* Pricing improved across most product lines during the year, which the overview page describes.\n* Currency effects reduced the reported total, as the risk page explains.\n* The outlook page says conditions may change next year, so the direction is uncertain for the company.";
const search = fauxToolCall("search", { path: "a.pdf", query: "net sales" }, { id: "s1" });
const readN = (n: number) => fauxToolCall("read_page", { path: "a.pdf", page: n }, { id: `r${n}` });

test("read check: a long answer built on one page gets one message naming the next listed pages, then the new answer is shown", async () => {
  const r = rig({ pages: TOPIC_PAGES, readMinPages: 3 });
  r.faux.setResponses([
    fauxAssistantMessage([search], { stopReason: "toolUse" }),
    fauxAssistantMessage([readN(1)], { stopReason: "toolUse" }),
    fauxAssistantMessage(LONG_ONE),
    () => {
      const last = (r.engine.agent.state.messages as any[]).filter((m) => m.role === "user").pop();
      assert.equal(last.harness, "repair"); // the nudge is the model's latest user message
      assert.match(last.content[0].text, /you looked at 1 page /);
      return fauxAssistantMessage([readN(2), readN(3)], { stopReason: "toolUse" });
    },
    fauxAssistantMessage(LONG_TWO),
  ]);
  assert.equal(await r.engine.ask("Why did net sales change?"), true);
  const nudge = find(r, "read_nudge");
  assert.equal(nudge.length, 1);
  assert.equal(nudge[0].data.looked, 1);
  assert.equal(nudge[0].data.pages.length, 2);
  const done = find(r, "read_nudge_done");
  assert.equal(done.length, 1);
  assert.equal(done[0].data.after, 3);
  assert.match(r.text(), /pages explain why/); // the second answer is what is shown
  assert.doesNotMatch(r.text(), /Management expects similar conditions/);
  assert.equal(find(r, "answer_shown")[0].data.readNudged, true);
  assert.equal(find(r, "answer_shown").length, 1);
});

test("read check: a short lookup answer is exempt, and so is an answer that already looked at enough pages", async () => {
  const r = rig({ pages: TOPIC_PAGES, readMinPages: 3 });
  r.faux.setResponses([fauxAssistantMessage([search], { stopReason: "toolUse" }), fauxAssistantMessage([readN(1)], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  await r.engine.ask("What were net sales in 2022?");
  assert.equal(find(r, "read_nudge").length, 0);
  const r2 = rig({ pages: TOPIC_PAGES, readMinPages: 3 });
  r2.faux.setResponses([
    fauxAssistantMessage([search], { stopReason: "toolUse" }),
    fauxAssistantMessage([readN(1), readN(2), readN(3)], { stopReason: "toolUse" }),
    fauxAssistantMessage(LONG_ONE),
  ]);
  await r2.engine.ask("Why did net sales change?");
  assert.equal(find(r2, "read_nudge").length, 0);
  assert.match(r2.text(), /Management expects similar conditions/);
});

test("read check: off by default; and a conversation that has not touched a file is never sent to one", async () => {
  const off = rig({ pages: TOPIC_PAGES });
  off.faux.setResponses([fauxAssistantMessage([search], { stopReason: "toolUse" }), fauxAssistantMessage([readN(1)], { stopReason: "toolUse" }), fauxAssistantMessage(LONG_ONE)]);
  await off.engine.ask("Why did net sales change?");
  assert.equal(find(off, "read_nudge").length, 0);
  const none = rig({ pages: TOPIC_PAGES, readMinPages: 3, readSearchFirst: true });
  none.faux.setResponses([fauxAssistantMessage(LONG_ONE)]); // no tool, no file in this conversation: a general answer
  await none.engine.ask("Explain what net sales mean.");
  assert.equal(find(none, "read_nudge").length, 0);
  const empty = rig({ pages: TOPIC_PAGES, readMinPages: 3, readSearchFirst: true });
  empty.faux.setResponses([fauxAssistantMessage([fauxToolCall("search", { path: "a.pdf", query: "zzzz qqqq" }, { id: "z1" })], { stopReason: "toolUse" }), fauxAssistantMessage(LONG_ONE)]);
  await empty.engine.ask("Why did net sales change?"); // a search ran and found nothing: nothing to name, and no second search is asked for
  assert.equal(find(empty, "read_nudge").length, 0);
});

test("read check: with READ_SEARCH_FIRST off (the default) an answer with no search is left alone", async () => {
  const r = rig({ pages: TOPIC_PAGES, readMinPages: 3 });
  r.faux.setResponses([fauxAssistantMessage([readN(1)], { stopReason: "toolUse" }), fauxAssistantMessage(LONG_ONE)]);
  await r.engine.ask("Why did net sales change?");
  assert.equal(find(r, "read_nudge").length, 0);
  assert.match(r.text(), /Management expects similar conditions/);
});

test("read check: with READ_SEARCH_FIRST on, a page read by number with no search gets a search-first message, then the new answer is shown", async () => {
  const r = rig({ pages: TOPIC_PAGES, readMinPages: 3, readSearchFirst: true });
  r.faux.setResponses([
    fauxAssistantMessage([readN(1)], { stopReason: "toolUse" }),
    fauxAssistantMessage(LONG_ONE),
    () => {
      const last = (r.engine.agent.state.messages as any[]).filter((m) => m.role === "user").pop();
      assert.equal(last.harness, "repair");
      assert.match(last.content[0].text, /you answered without searching a\.pdf/);
      return fauxAssistantMessage([search], { stopReason: "toolUse" });
    },
    fauxAssistantMessage([readN(2), readN(3)], { stopReason: "toolUse" }),
    fauxAssistantMessage(LONG_TWO),
  ]);
  assert.equal(await r.engine.ask("Why did net sales change?"), true);
  const nudge = find(r, "read_nudge");
  assert.equal(nudge.length, 1);
  assert.equal(nudge[0].data.kind, "search");
  assert.equal(find(r, "read_nudge_done")[0].data.after, 3);
  assert.match(r.text(), /pages explain why/);
});

test("read check: (search-first on) a long answer with no tool in a conversation that used a file earlier gets the search-first message; a short one does not", async () => {
  const r = rig({ pages: TOPIC_PAGES, readMinPages: 3, readSearchFirst: true });
  r.faux.setResponses([
    fauxAssistantMessage([search], { stopReason: "toolUse" }),
    fauxAssistantMessage([readN(1)], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales were 32,765 in 2022."),
    fauxAssistantMessage(LONG_ONE), // second question: answered from memory
    fauxAssistantMessage([search], { stopReason: "toolUse" }),
    fauxAssistantMessage([readN(2), readN(3)], { stopReason: "toolUse" }),
    fauxAssistantMessage(LONG_TWO),
  ]);
  await r.engine.ask("What were net sales in 2022?");
  assert.equal(find(r, "read_nudge").length, 0); // short answer: exempt
  await r.engine.ask("Why did net sales change?");
  const nudge = find(r, "read_nudge");
  assert.equal(nudge.length, 1);
  assert.equal(nudge[0].data.kind, "search");
  assert.equal(nudge[0].data.looked, 0); // nothing was looked at in the second question
  r.engine.newConversation(); // /new: the next conversation has touched no file yet
  r.faux.setResponses([fauxAssistantMessage(LONG_ONE)]);
  await r.engine.ask("Explain what net sales mean.");
  assert.equal(find(r, "read_nudge").length, 1);
});

test("read check: a failed second try leaves the conversation and the first answer is shown", async () => {
  const r = rig({ pages: TOPIC_PAGES, readMinPages: 3 });
  r.faux.setResponses([fauxAssistantMessage([search], { stopReason: "toolUse" }), fauxAssistantMessage([readN(1)], { stopReason: "toolUse" }), fauxAssistantMessage(LONG_ONE), fauxAssistantMessage([])]);
  await r.engine.ask("Why did net sales change?");
  assert.equal(find(r, "read_nudge").length, 1);
  assert.equal(find(r, "read_nudge_failed").length, 1);
  assert.match(r.text(), /Management expects similar conditions/); // the first answer
  assert.equal((r.engine.agent.state.messages as any[]).filter((m) => m.harness === "repair").length, 0); // the nudge is not kept
});

test("read check: it asks for no more pages than the call limit leaves", async () => {
  const r = rig({ pages: TOPIC_PAGES, readMinPages: 5 });
  // seven calls used (search plus six reads of the same page would be repeats): use list_files calls to spend the allowance
  const filler = (i: number) => fauxAssistantMessage([fauxToolCall("list_files", { path: "." }, { id: `f${i}` })], { stopReason: "toolUse" });
  r.faux.setResponses([fauxAssistantMessage([search], { stopReason: "toolUse" }), fauxAssistantMessage([readN(1)], { stopReason: "toolUse" }), filler(1), filler(2), filler(3), filler(4), filler(5), fauxAssistantMessage(LONG_ONE), fauxAssistantMessage([readN(2)], { stopReason: "toolUse" }), fauxAssistantMessage(LONG_TWO)]);
  await r.engine.ask("Why did net sales change?");
  const nudge = find(r, "read_nudge");
  if (nudge.length) assert.ok(nudge[0].data.pages.length <= 1, "at most the one call that was left"); // 7 of 8 calls were used
});

// ---- the choice between the first draft and the repaired draft (src/gate.ts firstDraftWins) -------------------------

test("the gate: when the repair is worse, the first draft is shown without its uncited sentence; the repair leaves the conversation", async () => {
  const r = rig({ chat: true });
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage("32,765\n\nThis is based on a total of 99,999 in 2022."), // the answer line is printed on the page; the explanation holds an untraced figure
    fauxAssistantMessage("99,998\n\nBased on 99,997 in 2022."), // the repair retypes numbers: nothing of it can be shown
  ]);
  assert.equal(await r.engine.ask("What were net sales in 2022?"), true);
  assert.match(r.text(), /32,765/);
  assert.doesNotMatch(r.text(), /99,99\d/);
  assert.match(r.text(), /Left out: a sentence with a figure that could not be traced/);
  assert.deepEqual(find(r, "gate_decision").map((d) => [d.data.stage, d.data.figures]), [["first", 1], ["repaired", 2], ["first_rechecked", 1]]);
  assert.equal(find(r, "gate_repair_discarded").length, 1);
  assert.deepEqual(find(r, "gate_repair_discarded")[0].data.first, { figures: 1, withheld: false, answerKept: true, clean: false });
  const shown = find(r, "answer_shown")[0].data;
  assert.deepEqual([shown.repaired, shown.draft, shown.redacted, shown.withheld], [false, "first", 1, false]);
  assert.doesNotMatch(shown.text, /99,99\d/);
  assert.ok(!(r.engine.agent.state.messages as any[]).some((m) => m.harness === "repair")); // the repair and its replies are gone
  // the next question of the chat is unaffected
  r.faux.setResponses([fauxAssistantMessage("Net income was 5,921 in 2022.")]);
  assert.equal(await r.engine.ask("And net income?"), true);
  assert.match(r.text(), /Net income was 5,921.*in 2022\./); // (a mark follows the cited figure)
});

test("the gate: a first draft that the repair's calculation made citable is shown whole, the second draft with its extra figure is not", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales rose 5.7% in 2022."), // no calculation yet: untraced
    calcCall({ a: "32,765", b: "31,009" }, "(a - b) / b", { dp: 1, pct: true }, "t3"), // the repair does the work
    fauxAssistantMessage("Net sales rose 5.7% in 2022 and 6.1% in 2021."), // but adds a figure nobody printed
  ]);
  assert.equal(await r.engine.ask("What was the change in net sales in 2022?"), true);
  assert.match(r.text(), /Net sales rose 5\.7%.*\[1\].* in 2022\./);
  assert.doesNotMatch(r.text(), /6\.1%/);
  assert.doesNotMatch(r.text(), /Left out/); // nothing was left out of the draft that is shown
  assert.deepEqual(find(r, "gate_decision").map((d) => [d.data.stage, d.data.figures]), [["first", 1], ["repaired", 1], ["first_rechecked", 0]]);
  assert.deepEqual(find(r, "gate_repair_discarded")[0].data.first, { figures: 0, withheld: false, answerKept: true, clean: true });
  assert.equal(find(r, "answer_shown")[0].data.draft, "first");
  assert.ok(!(r.engine.agent.state.messages as any[]).some((m) => m.harness === "repair"));
});

test("the gate: a tie keeps the repaired draft (withheld as before); a draft that kept its answer beats a first draft that lost it", async () => {
  const a = rig();
  a.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 99,999."), fauxAssistantMessage("Net sales were 99,998.")]);
  await a.engine.ask("What were net sales in 2022?");
  assert.match(a.text(), /The answer was withheld/);
  assert.equal(find(a, "gate_repair_discarded").length, 0);
  assert.equal(find(a, "answer_shown")[0].data.draft, "repaired");

  const b = rig();
  b.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales were 99,999 in 2022. Net income was 5,921."), // the first figure fails: the direct answer is gone
    fauxAssistantMessage("Net sales were 32,765 in 2022. Net income was 99,998."), // the repair kept the answer and lost a side figure
  ]);
  await b.engine.ask("What were net sales in 2022?");
  assert.match(b.text(), /Net sales were 32,765.*in 2022\./);
  assert.doesNotMatch(b.text(), /99,99\d/);
  assert.equal(find(b, "gate_repair_discarded").length, 0);
  assert.deepEqual([find(b, "answer_shown")[0].data.repaired, find(b, "answer_shown")[0].data.draft], [true, "repaired"]);
});

test("the gate: a stub without its answer is not chosen over a withheld repair (the first draft lost its direct answer)", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales were 99,999 in 2022. The statement is in millions of 32,765 dollars."), // the answer figure is untraced, the second sentence is cited
    fauxAssistantMessage("Net sales were 99,998."),
  ]);
  await r.engine.ask("What were net sales in 2022?");
  assert.equal(find(r, "gate_repair_discarded").length, 0);
  assert.match(r.text(), /The answer was withheld/);
});

test("the gate: FIGURE_FALLBACK=warn never discards the repaired draft", async () => {
  const r = rig({ figureFallback: "warn" });
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("32,765\n\nBased on 99,999."), fauxAssistantMessage("99,998\n\nBased on 99,997.")]);
  await r.engine.ask("What were net sales in 2022?");
  assert.deepEqual(find(r, "gate_decision").map((d) => d.data.stage), ["first", "repaired"]); // no recheck in warn mode
  assert.equal(find(r, "gate_repair_discarded").length, 0);
  assert.equal(find(r, "answer_shown")[0].data.draft, "repaired");
});

// ---- the days the period covers, in a whole question ----------------------------------------------------------------

test("a days ratio with the days declared on the call: no repair; the figure and the day count carry marks; the entry shows the assumption", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    calcCall({ a: "5,921", b: "32,765" }, "(a / b) * period_days", { dp: 1, period_days: 182.5 }, "t3"),
    fauxAssistantMessage("The ratio was 33.0 days over a period of 182.5 days."),
  ]);
  assert.equal(await r.engine.ask("What is the ratio of net income to net sales in days for the six months?"), true);
  assert.equal(find(r, "gate_repair").length, 0);
  assert.deepEqual(find(r, "gate_decision").map((d) => [d.data.stage, d.data.figures]), [["first", 0]]);
  assert.match(r.text(), /33\.0.*\[1\].* days over a period of 182\.5.*\[1\].* days\./); // both figures lead to the one calculation
  assert.match(r.text(), /\[1\]  33\.0 = 5,921 \/ 32,765 \* 182\.5/);
  assert.match(r.text(), /assumed: period_days = 182\.5 \(the days the period covers; chosen, not a printed figure\)/);
  assert.equal(find(r, "answer_shown")[0].data.withheld, false);
});

test("the same calculation with the day count as an input is not cited: the model is told where to give it, and the answer is withheld as before", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    calcCall({ a: "5,921", b: "32,765", days_in_period: "182.5" }, "(a / b) * days_in_period", { dp: 1 }, "t3"),
    fauxAssistantMessage("The ratio was 33.0 days."),
    fauxAssistantMessage("The ratio was 33.0 days."),
  ]);
  await r.engine.ask("What is the ratio of net income to net sales in days for the six months?");
  const result = find(r, "message").map((m) => m.data.message).find((m) => m.role === "toolResult" && m.toolName === "calculate");
  assert.match(JSON.stringify(result.content), /give it as period_days/);
  assert.match(r.text(), /The answer was withheld/);
});

test("the gate: the first draft chosen after a repair keeps the entry of ITS calculation, though the repair made another step with the same name", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    calcCall({ a: "32,765", b: "31,009" }, "(a - b) / b", { dp: 1, pct: true }, "t2"), // step "result" of call 1: 5.7%
    fauxAssistantMessage("5.7%\n\nBased on a base of 99,999."), // the answer line is the calculation, the explanation is untraced
    calcCall({ a: "5,921", b: "5,100" }, "(a - b) / b", { dp: 1, pct: true }, "t4"), // the repair makes another step "result": 16.1%
    fauxAssistantMessage("99,998 and 99,997."), // and then answers with nothing traceable
  ]);
  assert.equal(await r.engine.ask("What was the change in net sales in 2022?"), true);
  assert.match(r.text(), /5\.7%.*\[1\]/);
  assert.match(r.text(), /\[1\]  5\.7% = \(32,765 - 31,009\) \/ 31,009/);
  assert.doesNotMatch(r.text(), /16\.1%/);
  assert.equal(find(r, "answer_shown")[0].data.draft, "first");
});

test("the gate: a longer repaired draft that keeps its answer is not replaced by a shorter first draft that also keeps its own (length and counts never decide)", async () => {
  const r = rig();
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales were 32,765 in 2022. Other 99,999."),
    fauxAssistantMessage("Net sales were 32,765 in 2022. Net income was 5,921. Other 99,998. More 99,997. Even more 99,996."),
  ]);
  await r.engine.ask("What were net sales in 2022?");
  assert.equal(find(r, "gate_repair_discarded").length, 0);
  assert.match(r.text(), /Net income was 5,921/); // the repaired draft's content is what the user gets
  assert.equal(find(r, "answer_shown")[0].data.draft, "repaired");
});

// ---- F4: the retry of an empty reply sends a fixed nudge (a model with no thinking-off switch) -----------------

test("an empty reply after a page read: the retry sends the fixed nudge, the answer is shown, the audit log tells the nudge apart", async () => {
  const r = rig({ reasoningId: "gemma4:12b" });
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage([]), // the empty reply after the tool result
    () => {
      const last = (r.engine.agent.state.messages as any[]).at(-1);
      assert.equal(last.role, "user");
      assert.equal(last.harness, "repair");
      assert.match(last.content[0].text, /^Your last reply was empty. Continue: make the tool call again if you need one, or give your answer.$/);
      return fauxAssistantMessage("Net sales were 32,765 in 2022.");
    },
  ]);
  assert.equal(await r.engine.ask("What were net sales in 2022?"), true);
  assert.match(r.text(), /Net sales were 32,765/);
  const rep = find(r, "repair");
  assert.equal(rep.length, 1);
  assert.equal(rep[0].data.nudged, true);
  assert.equal(find(r, "repair_failed").length, 0);
  assert.ok(find(r, "message").some((m) => m.data.message.role === "user" && m.data.message.harness === "repair"));
  assert.equal(find(r, "session_start")[0].data.features.emptyReplyNudge, true);
  // the nudge belongs to its question: a second question still starts after it
  r.faux.setResponses([fauxAssistantMessage("Hello again.")]);
  await r.engine.ask("hi");
  assert.equal((r.engine.agent.state.messages as any[]).filter((m) => m.role === "user" && m.harness !== "repair").length, 2);
});

test("the nudge is off with EMPTY_REPLY_NUDGE=off, and never used with a thinking-off switch; a nudged retry that is empty too ends the question as before", async () => {
  const off = rig({ reasoningId: "gemma4:12b", emptyReplyNudge: false });
  off.faux.setResponses([fauxAssistantMessage([]), fauxAssistantMessage("Hello there.")]);
  await off.engine.ask("hi");
  assert.equal(find(off, "repair")[0].data.nudged, undefined);
  assert.ok(!(off.engine.agent.state.messages as any[]).some((m) => m.harness === "repair"));
  assert.equal(find(off, "session_start")[0].data.features.emptyReplyNudge, false);

  const sw = rig(); // the default profile has a thinking-off switch: that retry is unchanged
  sw.faux.setResponses([fauxAssistantMessage([]), fauxAssistantMessage("Hello there.")]);
  await sw.engine.ask("hi");
  assert.equal(find(sw, "repair")[0].data.nudged, undefined);

  const twice = rig({ reasoningId: "gemma4:12b" });
  twice.faux.setResponses([fauxAssistantMessage([]), fauxAssistantMessage([]), fauxAssistantMessage("must never be requested")]);
  await twice.engine.ask("hi");
  assert.equal(twice.faux.state.callCount, 2);
  assert.equal(find(twice, "repair_failed").length, 1);
  assert.ok(!(twice.engine.agent.state.messages as any[]).some((m) => m.harness === "repair")); // the nudge left the conversation
});

// ---- F2: a calculator call with a number that is not traceable is refused when it is made -------------------------

test("a calculation with an input printed nowhere is refused with one fixed text; the model fixes it and the answer is cited without a repair", async () => {
  const r = rig({ calcRefuse: true });
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    calcCall({ a: "32,765", b: "30,000" }, "(a - b) / b", { dp: 1, pct: true }, "c1"), // 30,000 is not on the page
    calcCall({ a: "32,765", b: "31,009" }, "(a - b) / b", { dp: 1, pct: true }, "c2"),
    fauxAssistantMessage("Net sales rose 5.7% in 2022."),
  ]);
  assert.equal(await r.engine.ask("What was the change in net sales in 2022?"), true);
  const ends = find(r, "tool_end");
  assert.deepEqual(ends.map((e) => [e.data.tool, e.data.isError]), [["read_page", false], ["calculate", true], ["calculate", false]]);
  const refusal = (r.engine.agent.state.messages as any[]).find((m) => m.role === "toolResult" && m.isError && m.toolName === "calculate");
  assert.match(refusal.content[0].text, /^Not calculated: b = 30,000 is not printed on a page you have read/);
  assert.match(refusal.content[0].text, /If the page that prints it has not been read yet, read it first/);
  assert.equal(find(r, "gate_repair").length, 0);
  assert.match(r.text(), /5\.7%.*\[1\]/);
  assert.equal(find(r, "session_start")[0].data.features.calcRefuse, true);
});

test("a number a search result printed is refused with the page to open; reading the page makes the same call run", async () => {
  const r = rig({ calcRefuse: true, pages: [PAGE, "Summary\nNet sales were 99,111 in the summary."] });
  const srch = fauxToolCall("search", { path: "a.pdf", query: "summary net sales" }, { id: "s1" });
  r.faux.setResponses([
    fauxAssistantMessage([srch], { stopReason: "toolUse" }),
    calcCall({ a: "99,111", b: "2" }, "a / b", {}, "c1"),
    fauxAssistantMessage([fauxToolCall("read_page", { path: "a.pdf", page: 2 }, { id: "t9" })], { stopReason: "toolUse" }),
    calcCall({ a: "99,111", b: "2" }, "a / b", {}, "c2"),
    fauxAssistantMessage("Half of net sales was 49,555.5."),
  ]);
  await r.engine.ask("What is half of the net sales in the summary?");
  const refusal = (r.engine.agent.state.messages as any[]).find((m) => m.role === "toolResult" && m.isError && m.toolName === "calculate");
  assert.match(refusal.content[0].text, /A search result showed it on a.pdf page 2: open that page with read_page first/);
  assert.deepEqual(find(r, "tool_end").map((e) => [e.data.tool, e.data.isError]).slice(-2), [["read_page", false], ["calculate", false]]);
});

test("CALC_REFUSE off: the same call runs with its warning, as before", async () => {
  const r = rig({ calcRefuse: false });
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), calcCall({ a: "32,765", b: "30,000" }, "(a - b) / b", { dp: 1, pct: true }, "c1"), fauxAssistantMessage("Done.")]);
  await r.engine.ask("What was the change in net sales in 2022?");
  assert.deepEqual(find(r, "tool_end").map((e) => e.data.isError), [false, false]);
  assert.equal(find(r, "session_start")[0].data.features.calcRefuse, false);
});

test("a refused calculation is recorded as calc_refused while the call budget is open", async () => {
  const r = rig({ calcRefuse: true });
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), calcCall({ a: "32,765", b: "30,000" }, "a - b", {}, "c1"), fauxAssistantMessage("Done.")]);
  await r.engine.ask("What was the change in net sales in 2022?");
  assert.equal(find(r, "calc_refused").length, 1);
  assert.match(find(r, "calc_refused")[0].data.text, /^Not calculated: b = 30,000/);
  assert.equal(find(r, "tool_end").find((t) => t.data.tool === "calculate")!.data.isError, true);
});

test("the calculation refusal stops once the call budget is spent: the same unprinted number runs (a refusal would send the model to a read the guard blocks)", async () => {
  const r = rig({ calcRefuse: true });
  // eight distinct reads use the whole budget of eight calls; the calculator is the one tool the guard still lets through
  const reads = Array.from({ length: 8 }, (_, i) => fauxAssistantMessage([fauxToolCall("read_page", { path: "a.pdf", page: 1, find: `word${i}` }, { id: `p${i}` })], { stopReason: "toolUse" }));
  r.faux.setResponses([...reads, calcCall({ a: "32,765", b: "30,000" }, "a - b", {}, "c1"), fauxAssistantMessage("Done.")]);
  await r.engine.ask("What was the change in net sales in 2022?");
  const calc = find(r, "tool_end").filter((t) => t.data.tool === "calculate");
  assert.equal(calc.length, 1, "the calculation was reached");
  assert.equal(calc[0].data.isError, false, "and it ran");
  assert.equal(find(r, "calc_refused").length, 0);
});

test("F4: a first reply that is empty gets the identical retry (no two user messages in a row); a nudge that is removed leaves an earlier question's nudge alone", async () => {
  const r = rig({ reasoningId: "gemma4:12b", chat: true });
  r.faux.setResponses([fauxAssistantMessage([]), fauxAssistantMessage("Hello there.")]);
  await r.engine.ask("hi");
  assert.equal((r.engine.agent.state.messages as any[]).filter((m) => m.harness === "repair").length, 0);
  assert.equal(find(r, "repair")[0].data.nudged, undefined);
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage([]), fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  await r.engine.ask("What were net sales in 2022?");
  assert.equal((r.engine.agent.state.messages as any[]).filter((m) => m.harness === "repair").length, 1); // question 2 was rescued by a nudge
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage([]), fauxAssistantMessage([])]);
  await r.engine.ask("And in 2021?");
  assert.equal((r.engine.agent.state.messages as any[]).filter((m) => m.harness === "repair").length, 1); // question 3's failed nudge left; question 2's stays
});

test("F5: RATIO_GUIDANCE puts the ratio sentences in the system prompt the model gets and in session_start; off by default", async () => {
  const on = rig({ ratioGuidance: true });
  on.faux.setResponses([fauxAssistantMessage("Hello.")]);
  await on.engine.ask("hi");
  assert.equal(find(on, "session_start")[0].data.features.ratioGuidance, true);
  assert.match(on.engine.agent.state.systemPrompt, /average of the two balances/);
  const off = rig();
  off.faux.setResponses([fauxAssistantMessage("Hello.")]);
  await off.engine.ask("hi");
  assert.equal(find(off, "session_start")[0].data.features.ratioGuidance, false);
  assert.doesNotMatch(off.engine.agent.state.systemPrompt, /average of the two balances/);
});

test("a formula from formulas.json is called, cited with its whole expression and its default, and recorded: the whole flow, scripted", async () => {
  const page = ["Consolidated Statements of Income", "(in millions)", "Year ended December 31  |  2022  |  2021", "Net sales  |  32,765  |  31,009", "Trade receivables, net  |  4,100  |  3,900"].join("\n");
  const r = rig({ pages: [page], calcRefuse: true });
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("calculate", { inputs: { sales: "32,765", rec: "4,100" }, expr: "dso_ending(sales, rec)", dp: 1 }, { id: "t2" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Days sales outstanding were 45.7 days."),
  ]);
  assert.equal(await r.engine.ask("What were days sales outstanding in 2022?"), true);
  assert.deepEqual(r.err, []);
  assert.equal(find(r, "tool_end").every((e) => e.data.isError !== true), true);
  assert.match(r.text(), /\[1\]/);
  assert.match(r.text(), /dso_ending\(revenue, receivables\[, days\]\) = receivables \/ revenue \* days; days defaults to 365/); // the whole expression and the default, in the references
  assert.match(r.text(), /45\.7/);
  assert.equal(find(r, "provenance")[0].data.unverified.length, 0);
  const start = find(r, "session_start")[0].data;
  assert.equal(start.formulas.skipped.length, 0);
  assert.ok(start.formulas.active.includes("dso_ending"));
  assert.match(start.formulas.sha256, /^[0-9a-f]{64}$/);
  assert.equal(start.formulas.version, 1);
  // every switch that changes what happens to a question is recorded in one object, as the engine runs it
  assert.deepEqual(start.features, { calcShape: "expr", calcDisplay: "readable", calcRefuse: true, ratioGuidance: false, emptyReplyNudge: true, fileListFirst: true, statementTool: false, figureFallback: "redact", readMinPages: 0, readSearchFirst: false, tokenLimitQuestion: 0, tokenLimitSession: 0 });
});

test("features: one set of defaults (the settings'); a switch left out takes its default; those needing file access or the read check are off without them", async () => {
  const bare = createEngine({ provider: "ollama", model: fauxProvider().getModel(), modelId: "fake", reasoning: reasoningProfile("ollama", undefined, "fake"), streamFn: () => { throw new Error("not asked"); }, workspace: ws, audit: { write: () => {} }, filesEnabled: true, context: parseContextConfig({}), chat: false, links: false });
  assert.ok(bare.agent.state.tools.some((t) => t.name === "calculate"));
  const seen: Record<string, any>[] = [];
  const mk = (features: Record<string, unknown>, filesEnabled = true) =>
    createEngine({ provider: "ollama", model: fauxProvider().getModel(), modelId: "fake", reasoning: reasoningProfile("ollama", undefined, "fake"), streamFn: () => { throw new Error("not asked"); }, workspace: ws, audit: { write: (type, data) => void (type === "session_start" && seen.push(data as any)) }, filesEnabled, features, context: parseContextConfig({}), chat: false, links: false });
  mk({});
  assert.deepEqual(seen[0].features, DEFAULT_FEATURES); // the CLI's defaults: READ_MIN_PAGES 3, the refusal on
  assert.equal(DEFAULT_FEATURES.readMinPages, 3);
  mk({ statementTool: true, fileListFirst: true, readSearchFirst: true, readMinPages: 0 }, false);
  assert.deepEqual([seen[1].features.statementTool, seen[1].features.fileListFirst, seen[1].features.readSearchFirst], [false, false, false]);
});

// Token usage (src/usage.ts): totals, the line under an answer, and the limits.
const toolText = (r: Rig) => find(r, "message").filter((m) => m.data.message.role === "toolResult").map((m) => JSON.stringify(m.data.message.content));
const promptOf = (u: any) => (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0);

test("token usage: every reply is counted per question and per session, recorded in run_end and shown under the answer", async () => {
  const r = rig({ chat: true });
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 32,765."), fauxAssistantMessage("Fine.")]);
  assert.equal(await r.engine.ask("What were net sales in 2022?"), true);
  assert.equal(await r.engine.ask("Thanks."), true);
  const ends = find(r, "run_end");
  const replies = find(r, "message").filter((m) => m.data.message.role === "assistant");
  const first = ends[0].data.usage;
  assert.equal(first.calls, 2);
  assert.equal(first.input, promptOf(replies[0].data.message.usage) + promptOf(replies[1].data.message.usage)); // the log's own numbers, summed
  assert.ok(first.output > 0);
  assert.equal(ends[1].data.usage.calls, 1);
  assert.equal(ends[1].data.sessionUsage.questions, 2);
  assert.equal(ends[1].data.sessionUsage.calls, 3);
  assert.equal(ends[1].data.sessionUsage.input, first.input + ends[1].data.usage.input);
  assert.equal(ends[0].data.tokenLimit, undefined);
  assert.match(r.text(), /tokens \S+ in · \S+ out \| session \S+ in · \S+ out \| context \d+% \(\S+ of \S+\)/);
  assert.deepEqual(find(r, "session_start")[0].data.tokenLimits, { question: 0, session: 0 });
  r.engine.usageCommand();
  assert.match(r.text(), /Session: 2 questions, 3 model calls/);
  assert.match(r.text(), /Limits: none/);
  assert.equal(r.engine.auditError(), undefined); // /usage once stopped the chat: its record used the reserved key `session`
  assert.equal(find(r, "usage_command")[0].data.sessionUsage.questions, 2);
});

test("a question token limit: tools are refused with the token message, the model answers once, and the limit is reported", async () => {
  const r = rig({ tokenLimitQuestion: 1 });
  r.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("The page could not be read.")]);
  assert.equal(await r.engine.ask("What were net sales in 2022?"), true);
  assert.ok(toolText(r).some((t) => t.includes("quote figures as they are printed")));
  assert.equal(find(r, "guard").filter((g) => g.data.kind === "blocked")[0].data.reason, "token limit reached (1 per question)");
  assert.match(r.text(), /The page could not be read\./);
  assert.match(r.text(), /\[limit\] Token limit reached \(1 per question\)/);
  assert.doesNotMatch(r.text(), /one statement or page at a time/); // never the reading-budget note
  const end = find(r, "run_end")[0].data;
  assert.equal(end.outcome, "ok");
  assert.equal(end.tokenLimit, "question");
  assert.equal(find(r, "token_limit_low").length, 1); // the limit is below the first prompt: said once
  assert.match(r.text(), /below the first prompt of a question/);
});

test("a token limit refuses the calculator too, and a tool call in the last reply stops the question with the token message", async () => {
  const r = rig({ tokenLimitQuestion: 1 });
  const calc = fauxToolCall("calculate", { inputs: { a: "1", b: "2" }, expr: "a + b" }, { id: "c1" });
  r.faux.setResponses([fauxAssistantMessage([calc], { stopReason: "toolUse" }), fauxAssistantMessage([fauxToolCall("calculate", { inputs: { a: "1", b: "2" }, expr: "a * b" }, { id: "c2" })], { stopReason: "toolUse" })]);
  assert.equal(await r.engine.ask("Add one and two."), false);
  assert.equal(find(r, "guard").filter((g) => g.data.kind === "blocked")[0].data.tool, "calculate");
  assert.equal(find(r, "run_end")[0].data.outcome, "guard_tripped");
  assert.match(r.err.join("\n"), /Token limit reached \(1 per question\)/);
  assert.doesNotMatch(r.err.join("\n"), /needed more steps/);
});

test("a token limit reached by a reply with no tool call: no figure repair, the answer is redacted, the limit is reported", async () => {
  const r = rig({ tokenLimitQuestion: 1 });
  r.faux.setResponses([fauxAssistantMessage("Net sales were 99,999.")]);
  assert.equal(await r.engine.ask("What were net sales in 2022?"), true);
  assert.equal(find(r, "gate_repair").length, 0); // a repair would cost more tokens past the limit
  assert.doesNotMatch(r.text(), /99,999/); // the uncited figure is still taken out (redact mode)
  assert.equal(find(r, "run_end")[0].data.tokenLimit, "question");
  assert.match(r.text(), /\[limit\] Token limit reached/);
});

test("a token limit: an empty reply is not retried", async () => {
  const r = rig({ tokenLimitQuestion: 1 });
  r.faux.setResponses([fauxAssistantMessage(""), fauxAssistantMessage("Should not be asked.")]);
  await r.engine.ask("What were net sales in 2022?");
  assert.equal(find(r, "repair").length, 0);
  assert.equal(find(r, "message").filter((m) => m.data.message.role === "assistant").length, 1);
});

test("a session token limit: the question that uses it up is answered; the next one is not sent", async () => {
  const r = rig({ chat: true, tokenLimitSession: 1 });
  r.faux.setResponses([fauxAssistantMessage("Fine."), fauxAssistantMessage("Should not be asked.")]);
  assert.equal(await r.engine.ask("Hello."), true);
  assert.equal(find(r, "run_end")[0].data.tokenLimit, "session");
  assert.match(r.text(), /\[limit\] Token limit reached \(1 per session\)/);
  assert.equal(await r.engine.ask("And again?"), false);
  const end = find(r, "run_end")[1].data;
  assert.equal(end.outcome, "guard_tripped");
  assert.equal(end.reason, "token limit reached (1 per session)");
  assert.equal(end.usage.calls, 0);
  assert.equal(find(r, "message").filter((m) => m.data.message.role === "assistant").length, 1); // nothing was sent
  assert.match(r.err.join("\n"), /this question was not sent/);
  r.engine.newConversation(); // /new clears the conversation, not the session's tokens
  assert.equal(await r.engine.ask("After /new?"), false);
});

// ---- Lifecycle: one call at a time, close() (src/engine.ts `exclusive`, `close`) ----

/** A promise and the function that settles it: a scripted reply waits on it, so a test can act while the question runs. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}
const code = (err: unknown) => (err as { code?: string }).code;

test("lifecycle: a second call while a question runs is refused and changes nothing; read-only commands still work", async () => {
  const r = rig({ chat: true });
  const g = gate();
  r.faux.setResponses([async () => (await g.wait, fauxAssistantMessage("Fine."))]);
  const first = r.engine.ask("Hello.");
  assert.equal(r.engine.busy, true);
  await assert.rejects(r.engine.ask("Again?"), (e) => code(e) === "busy");
  await assert.rejects(r.engine.filesCommand(), (e) => code(e) === "busy");
  assert.throws(() => r.engine.newConversation(), (e) => code(e) === "busy");
  assert.throws(() => r.engine.contextCommand("strict"), (e) => code(e) === "busy");
  r.engine.usageCommand(); // read-only: allowed
  r.engine.contextCommand(""); // the listing: allowed
  g.open();
  assert.equal(await first, true);
  assert.equal(r.engine.busy, false);
  assert.equal(find(r, "run_start").length, 1);
  assert.equal(find(r, "session_reset").length, 0);
});

test("lifecycle: close between replies (before the figure repair) runs no further model call; run_end then session_end", async () => {
  let closing: Promise<void> | undefined;
  const r = rig({ onAudit: (type) => void (type === "gate_decision" && (closing ??= r.engine.close())) });
  r.faux.setResponses([fauxAssistantMessage("Net sales were 99,999 in 2022."), fauxAssistantMessage("Should not be asked.")]);
  await r.engine.ask("What were net sales in 2022?");
  await closing;
  assert.equal(r.faux.getPendingResponseCount(), 1); // the repair reply was never asked for
  assert.equal(find(r, "gate_repair").length, 0);
  assert.equal(find(r, "run_end")[0].data.outcome, "aborted");
  const t = types(r);
  assert.equal(t.filter((x) => x === "session_end").length, 1);
  assert.equal(t[t.length - 1], "session_end");
  assert.ok(t.indexOf("run_end") < t.indexOf("session_end"));
  assert.doesNotMatch(r.text(), /99,999/); // nothing uncited is shown on the way out
});

test("lifecycle: close while the model is answering stops it and waits for the question", async () => {
  const r = rig();
  const g = gate();
  r.faux.setResponses([async () => (await g.wait, fauxAssistantMessage("Late."))]);
  const asked = r.engine.ask("Hello.");
  const closed = r.engine.close();
  await assert.rejects(r.engine.ask("Another?"), (e) => code(e) === "closed"); // refused at once, before the stop finishes
  g.open();
  await Promise.all([asked, closed]);
  const t = types(r);
  assert.equal(t[t.length - 1], "session_end");
  assert.ok(t.indexOf("run_end") < t.indexOf("session_end"));
  assert.equal(find(r, "run_end")[0].data.outcome, "aborted");
  assert.doesNotMatch(r.text(), /Late\./); // the reply that came after the stop is not shown
  assert.equal(r.engine.busy, false);
});

test("lifecycle: close between replies (before the read check's message) sends no message and asks for no reply", async () => {
  let replies = 0;
  let closing: Promise<void> | undefined;
  // The third reply is the answer; the read check would send its message right after it.
  const r = rig({ pages: TOPIC_PAGES, readMinPages: 3, onAudit: (type) => void (type === "reply_disposition" && ++replies === 3 && (closing ??= r.engine.close())) });
  r.faux.setResponses([fauxAssistantMessage([search], { stopReason: "toolUse" }), fauxAssistantMessage([readN(1)], { stopReason: "toolUse" }), fauxAssistantMessage(LONG_ONE), fauxAssistantMessage("Should not be asked.")]);
  await r.engine.ask("Why did net sales change?");
  await closing;
  assert.equal(find(r, "read_nudge").length, 0);
  assert.equal(r.faux.getPendingResponseCount(), 1);
  assert.equal(find(r, "run_end")[0].data.outcome, "aborted");
  assert.equal(types(r).at(-1), "session_end");
});

test("lifecycle: after close every call is refused, nothing more is recorded, and close is idempotent", async () => {
  const r = rig();
  await Promise.all([r.engine.close(), r.engine.close()]);
  await r.engine.close();
  await assert.rejects(r.engine.ask("Hello?"), (e) => code(e) === "closed");
  assert.throws(() => r.engine.newConversation(), (e) => code(e) === "closed");
  assert.throws(() => r.engine.useModel(r.faux.getModel(), "x", reasoningProfile("ollama", undefined, "x")), (e) => code(e) === "closed");
  r.engine.record("late");
  const t = types(r);
  assert.deepEqual(t.filter((x) => x === "session_end"), ["session_end"]);
  assert.equal(t[t.length - 1], "session_end");
});

test("lifecycle: close during /files waits for it, so files_command is written before session_end", async () => {
  const g = gate();
  const docs = createDocStore(ws, async (): Promise<ParsedPdf> => (await g.wait, { pages: [PAGE] }));
  const r = rig({ docs });
  const files = r.engine.filesCommand();
  assert.equal(r.engine.busy, true);
  const closed = r.engine.close();
  g.open();
  await Promise.all([files, closed]);
  const t = types(r);
  assert.ok(t.includes("files_command"));
  assert.ok(t.indexOf("files_command") < t.indexOf("session_end"));
});

test("lifecycle: useModel with a stream function sends the next request to the new client", async () => {
  const r = rig();
  const other = fauxProvider({ models: [{ id: "other" }] });
  const models = createModels({ identity: { attribution: null } });
  models.setProvider(other.provider);
  r.faux.setResponses([fauxAssistantMessage("From the first model.")]);
  other.setResponses([fauxAssistantMessage("From the second model.")]);
  r.engine.useModel(other.getModel(), "other", reasoningProfile("ollama", undefined, "other"), (m, c, o) => models.streamSimple(m, c, o));
  assert.equal(r.engine.modelId(), "other");
  await r.engine.ask("Who answers?");
  assert.match(r.text(), /From the second model\./);
  assert.equal(r.faux.getPendingResponseCount(), 1);
});

// ---- Events for a host (src/events.ts): what a UI is told while a question runs.

const collect = () => {
  const events: HarnessEvent[] = [];
  return { events, onEvent: (e: HarnessEvent) => void events.push(e) };
};
const evTypes = (events: HarnessEvent[]) => events.map((e) => e.type);
const readCalcAnswer = () => [
  fauxAssistantMessage([read], { stopReason: "toolUse" }),
  fauxAssistantMessage([fauxToolCall("calculate", { inputs: { a: "32,765", b: "31,009" }, expr: "(a - b) / b", dp: 1, pct: true }, { id: "t2" })], { stopReason: "toolUse" }),
  fauxAssistantMessage("Net sales were 32,765 in 2022, up 5.7%."),
];

test("events: a question is reported in order, as the terminal shows it, without colour codes", async () => {
  const c = collect();
  const r = rig({ onEvent: c.onEvent });
  r.faux.setResponses(readCalcAnswer());
  assert.equal(await r.engine.ask("What were net sales in 2022, and the change from 2021?"), true);
  const ev = c.events;
  assert.deepEqual(ev.map((e) => e.seq), ev.map((_, i) => i + 1)); // one engine, rising by one
  assert.ok(ev.every((e) => e.v === 1 && e.question === 1 && !Number.isNaN(Date.parse(e.ts))));
  assert.equal(evTypes(ev)[0], "progress");
  assert.equal(ev.at(-1)?.type, "question_end");
  assert.deepEqual(ev.at(-1), { ...ev.at(-1)!, outcome: "ok" });
  const iAnswer = evTypes(ev).indexOf("answer");
  const iRefs = evTypes(ev).indexOf("references");
  assert.ok(iAnswer > 0 && iRefs > iAnswer && iRefs < ev.length - 1, evTypes(ev).join(","));
  assert.equal(evTypes(ev).filter((t) => t === "answer").length, 1);
  const answer = ev[iAnswer] as Extract<HarnessEvent, { type: "answer" }>;
  assert.equal(answer.kind, "answer");
  assert.equal(answer.withheld, false);
  assert.match(answer.text, /^Net sales were 32,765\[1\] in 2022, up 5\.7%\[2\]\.$/); // the marks are plain text in the answer
  const refs = ev[iRefs] as Extract<HarnessEvent, { type: "references" }>;
  assert.match(refs.lines.join("\n"), /\[1\] .*a\.pdf/);
  assert.match(refs.lines.join("\n"), /\[2\]  5\.7% = \(32,765 - 31,009\) \/ 31,009/);
  // the same list, cut up by kind: a page entry and a calculation, no note among the citations
  assert.deepEqual(refs.items.map((i) => [i.kind, i.ref]), [["page", 1], ["calculation", 2]]);
  const pageItem = refs.items[0];
  assert.ok(pageItem.kind === "page" && pageItem.file === "a.pdf" && pageItem.page === 1);
  const calcItem = refs.items[1];
  assert.ok(calcItem.kind === "calculation" && calcItem.inputsFrom.join() === "1");
  assert.deepEqual(refs.notListed, []);
  assert.match(refs.note, /^Figures are matched by value on the page/);
  assert.deepEqual([...refs.items.flatMap((i) => i.lines), ...refs.notListed, refs.note], refs.lines);
  assert.ok(ev.some((e) => e.type === "progress" && /read page 1 of a\.pdf/.test(e.text)));
  assert.ok(ev.some((e) => e.type === "note" && /tokens|context/i.test(e.text))); // the line under the answer
  const usage = ev.find((e) => e.type === "usage") as Extract<HarnessEvent, { type: "usage" }>; // the same numbers, structured
  assert.equal(usage.model, "fake");
  assert.ok(usage.questionTokens.calls >= 3 && usage.questionTokens.input > 0 && usage.questionTokens.output > 0, JSON.stringify(usage.questionTokens));
  assert.equal(usage.question, 1); // the event's own question number is not overwritten by the tallies
  assert.equal(usage.sessionTokens, null); // a one-off question: the session is the question
  assert.deepEqual(usage.limits, { question: 0, session: 0 });
  assert.ok(evTypes(ev).indexOf("usage") > iAnswer && evTypes(ev).indexOf("usage") < ev.length - 1);
  for (const e of ev) assert.doesNotMatch(JSON.stringify(e), /\\u001b/); // no escape code in any event
});

test("events: the terminal output and the audit trail are the same with no listener, a listener, and one that throws or rejects", async () => {
  const run = async (onEvent?: EventSink) => {
    const r = rig(onEvent ? { onEvent } : {});
    r.faux.setResponses(readCalcAnswer());
    await r.engine.ask("What were net sales in 2022, and the change from 2021?");
    await new Promise((res) => setImmediate(res)); // a rejected promise is noticed after the question
    return { out: r.out.join(""), err: r.err.join("\n"), types: types(r).filter((t) => t !== "event_listener_error"), listenerErrors: find(r, "event_listener_error") };
  };
  const plain = await run();
  const listening = await run(collect().onEvent);
  const throwing = await run(() => {
    throw new Error("listener bug with a secret");
  });
  const rejecting = await run(() => Promise.reject(new Error("async listener bug")) as unknown as void);
  for (const other of [listening, throwing, rejecting]) {
    assert.equal(other.out, plain.out);
    assert.equal(other.err, plain.err);
    assert.deepEqual(other.types, plain.types);
  }
  assert.equal(plain.listenerErrors.length, 0);
  assert.equal(listening.listenerErrors.length, 0);
  for (const failing of [throwing, rejecting]) {
    assert.equal(failing.listenerErrors.length, 1); // reported once, as the error class only
    assert.deepEqual(failing.listenerErrors[0].data, { error: "Error" });
  }
});

test("events: a draft with an uncited figure is in no event; a withheld answer says so", async () => {
  const c = collect();
  const r = rig({ onEvent: c.onEvent });
  r.faux.setResponses([
    fauxAssistantMessage([read], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales rose 5.6% in 2022."), // the model's own arithmetic: held, repaired
    calcCall({ a: "32,765", b: "31,009" }, "(a - b) / b", { dp: 1, pct: true }, "t3"),
    fauxAssistantMessage("Net sales rose 5.7% in 2022."),
  ]);
  await r.engine.ask("What was the change in net sales in 2022?");
  assert.doesNotMatch(JSON.stringify(c.events), /5\.6%/);
  const answers = c.events.filter((e) => e.type === "answer");
  assert.equal(answers.length, 1);
  assert.match((answers[0] as { text: string }).text, /5\.7%/);

  const w = collect();
  const r2 = rig({ onEvent: w.onEvent });
  r2.faux.setResponses([fauxAssistantMessage([read], { stopReason: "toolUse" }), fauxAssistantMessage("Net sales were 99,999."), fauxAssistantMessage("Net sales were 99,999.")]);
  await r2.engine.ask("What were net sales in 2022?");
  assert.doesNotMatch(JSON.stringify(w.events), /99,999/);
  const withheld = w.events.find((e) => e.type === "answer") as Extract<HarnessEvent, { type: "answer" }>;
  assert.deepEqual([withheld.kind, withheld.text, withheld.withheld], ["answer", "", true]);
});

test("events: the answer is sent after its audit record; a failed audit write ends the question in error with no answer", async () => {
  const c = collect();
  const r = rig({ onEvent: c.onEvent, onAudit: (type) => void (type === "answer_shown" && assert.ok(!c.events.some((e) => e.type === "answer"), "answer event came before the audit record")) });
  r.faux.setResponses([fauxAssistantMessage("Hello.")]);
  await r.engine.ask("hi");
  assert.equal(evTypes(c.events).filter((t) => t === "answer").length, 1);

  const f = collect();
  const dead = rig({ onEvent: f.onEvent, failAuditAfter: 3 });
  dead.faux.setResponses([fauxAssistantMessage("fine")]);
  assert.equal(await dead.engine.ask("hi"), false);
  assert.ok(!evTypes(f.events).includes("answer")); // the audit stopped before answer_shown: nothing unlogged reaches a host
  const end = f.events.at(-1) as Extract<HarnessEvent, { type: "question_end" }>;
  assert.equal(end.type, "question_end");
  assert.equal(end.outcome, "error");
  assert.match(end.message ?? "", /^Audit log write failed \(disk full\)/);
});

test("events: a question that ends badly says how, with the text the terminal prints; cut-off text is a partial answer", async () => {
  const c = collect();
  const r = rig({ onEvent: c.onEvent });
  r.faux.setResponses([fauxAssistantMessage([fauxText("half an answ"), read], { stopReason: "error", errorMessage: "boom" })]);
  assert.equal(await r.engine.ask("hi"), false);
  const partial = c.events.find((e) => e.type === "answer") as Extract<HarnessEvent, { type: "answer" }>;
  assert.deepEqual([partial.kind, partial.text], ["partial", "half an answ"]);
  assert.ok(c.events.some((e) => e.type === "note" && e.text === "[the answer is incomplete]"));
  const end = c.events.at(-1) as Extract<HarnessEvent, { type: "question_end" }>;
  assert.equal(end.outcome, "error");
  assert.match(end.message ?? "", /^Error: /);
  assert.equal(r.err.join("\n").trim(), end.message); // the same words as stderr

  const g = collect();
  const looped = rig({ onEvent: g.onEvent });
  looped.faux.setResponses(Array.from({ length: 40 }, (_, i) => fauxAssistantMessage([fauxToolCall("list_files", { path: "." }, { id: `c${i}` })], { stopReason: "toolUse" })));
  assert.equal(await looped.engine.ask("list everything forever"), false);
  assert.equal((g.events.at(-1) as { outcome: string }).outcome, "guard_tripped");
  assert.ok(g.events.some((e) => e.type === "progress" && e.warn && e.text.startsWith("[guard]")));
});

test("events: question numbers rise with each question, and the sequence runs on across questions", async () => {
  const c = collect();
  const r = rig({ onEvent: c.onEvent });
  r.faux.setResponses([fauxAssistantMessage("One."), fauxAssistantMessage("Two.")]);
  await r.engine.ask("first");
  await r.engine.ask("second");
  const ends = c.events.filter((e) => e.type === "question_end");
  assert.deepEqual(ends.map((e) => e.question), [1, 2]);
  assert.deepEqual(c.events.map((e) => e.seq), c.events.map((_, i) => i + 1));
});

test("events: a stopped question ends as aborted, and its late text is in no event", async () => {
  const c = collect();
  const r = rig({ onEvent: c.onEvent });
  r.faux.setResponses([(() => { r.engine.stop(); return fauxAssistantMessage("Late text."); }) as never]);
  await r.engine.ask("hi");
  const end = c.events.at(-1) as Extract<HarnessEvent, { type: "question_end" }>;
  assert.equal(end.outcome, "aborted");
  assert.doesNotMatch(JSON.stringify(c.events), /Late text/);
});

test("events: in a chat the usage event also carries the session's tokens and the context window", async () => {
  const c = collect();
  const r = rig({ chat: true, onEvent: c.onEvent });
  r.faux.setResponses([fauxAssistantMessage("One."), fauxAssistantMessage("Two.")]);
  await r.engine.ask("first");
  await r.engine.ask("second");
  const usages = c.events.filter((e) => e.type === "usage") as Extract<HarnessEvent, { type: "usage" }>[];
  assert.equal(usages.length, 2);
  assert.deepEqual(usages.map((u) => u.question), [1, 2]);
  assert.equal(usages[1].sessionTokens?.calls, usages[0].questionTokens.calls + usages[1].questionTokens.calls); // the session adds the questions up
  assert.ok((usages[1].context?.window ?? 0) > 0 && (usages[1].context?.used ?? 0) > 0);
});
