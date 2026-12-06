import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { openWorkspace, type Workspace } from "../src/workspace.ts";
import { createDocStore } from "../src/documents/store.ts";
import type { ParsedPdf } from "../src/documents/pdf.ts";
import { PageVisits } from "../src/documents/visits.ts";
import { RERANK_CHARS, RERANK_INSTRUCTION, extractOf, orderPages, questionForScoring, scoringPrompt, yesProbability, type PageScoring, type ScoreResult } from "../src/documents/rerank.ts";
import { createPageScorer } from "../src/pageScorer.ts";
import { searchTool } from "../src/tools/search.ts";
import { createEngine } from "../src/engine.ts";
import { reasoningProfile } from "../src/reasoning.ts";
import { parseContextConfig } from "../src/contextSettings.ts";

// ---- pure helpers

test("extractOf: a window starting a third of the window before the best line; the page start when the line is not found; whitespace collapsed", () => {
  const filler = "alpha beta gamma ".repeat(300);
  const page = `${filler}\n\nPurchases of property   plant and equipment  (1,577)\n${filler}`;
  const e = extractOf(page, "Purchases of property plant and equipment", 1500);
  assert.equal(e.length, 1500);
  assert.ok(e.includes("(1,577)"));
  assert.ok(e.indexOf("Purchases of property plant") <= 500 + 5 && e.indexOf("Purchases of property plant") >= 495 - 5, "starts a third of the window before the line");
  assert.ok(!/\s{2}/.test(e));
  assert.equal(extractOf("Short   page\ntext", "no such line", 1500), "Short page text");
  assert.equal(extractOf(filler, "", 100), filler.replace(/\s+/g, " ").slice(0, 100));
  assert.equal(extractOf("x".repeat(5000), "x".repeat(10), RERANK_CHARS).length, RERANK_CHARS);
});

test("questionForScoring and scoringPrompt: collapsed, cut at 600 characters, the wording the experiments used", () => {
  assert.equal(questionForScoring("  What   is\n capex? ".padEnd(900, "?")).length, 600);
  assert.equal(scoringPrompt("Q", "P"), `Question: Q\n\nPage: P\n\n${RERANK_INSTRUCTION} Answer with exactly one word: yes or no.`);
});

test("yesProbability: yes against no among the first token's candidates, any case; undefined without either", () => {
  const p = yesProbability([{ token: "yes", logprob: Math.log(0.6) }, { token: "Yes", logprob: Math.log(0.2) }, { token: "no", logprob: Math.log(0.2) }, { token: "maybe", logprob: Math.log(0.9) }]);
  assert.ok(Math.abs(p! - 0.8) < 1e-9);
  assert.equal(yesProbability([{ token: "maybe", logprob: -0.1 }]), undefined);
  assert.equal(yesProbability([]), undefined);
  assert.equal(yesProbability([{ token: "yes", logprob: "x" as never }]), undefined);
});

test("orderPages: highest score first, equal scores keep their BM25 order, only `shown` are kept", () => {
  const hits = [{ page: 1 }, { page: 2 }, { page: 3 }, { page: 4 }, { page: 5 }, { page: 6 }];
  assert.deepEqual(orderPages(hits, [0, 0, 0.9, 0, 0.9, 0.95], 3).map((h) => h.page), [6, 3, 5]);
  assert.deepEqual(orderPages(hits, [0, 0, 0, 0, 0, 0], 4).map((h) => h.page), [1, 2, 3, 4]);
  assert.deepEqual(orderPages(hits, [], 2).map((h) => h.page), [1, 2]);
});

// ---- the scorer (fake server)

const okReply = (p: number) => ({ ok: true, status: 200, json: async () => ({ logprobs: [{ top_logprobs: [{ token: "yes", logprob: Math.log(p) }, { token: "no", logprob: Math.log(1 - p) }] }] }) });
interface Call { url: string; body: any; signal: AbortSignal | undefined }

function fakeFetch(reply: (n: number, body: any) => unknown) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, signal: init.signal });
    const r: any = reply(calls.length, body);
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  return { fn, calls };
}
const GEMMA = (id: string) => reasoningProfile("ollama", undefined, id).scoringOff;

test("scorer: native route, thinking off, no num_ctx, no tools, temperature 0, the model in use; scores come back in order", async () => {
  let model = "gemma4:12b";
  const f = fakeFetch((n) => okReply(n === 1 ? 0.9 : 0.1));
  const scorer = createPageScorer({ baseUrl: "http://localhost:11434/v1", modelId: () => model, scoringOff: GEMMA, fetchFn: f.fn });
  const r = await scorer.score("Q", ["one", "two"]);
  assert.ok(r.ok && r.scores.length === 2 && Math.abs(r.scores[0] - 0.9) < 1e-9 && Math.abs(r.scores[1] - 0.1) < 1e-9);
  assert.equal(f.calls[0].url, "http://localhost:11434/api/chat");
  const b = f.calls[0].body;
  assert.equal(b.model, "gemma4:12b");
  assert.equal(b.think, false);
  assert.equal(b.stream, false);
  assert.equal(b.options.temperature, 0);
  assert.equal(b.options.num_predict, 3);
  assert.ok(!("num_ctx" in b.options), "no num_ctx: the loaded window is used, so no reload");
  assert.ok(!("tools" in b));
  assert.equal(b.messages.length, 1);
  assert.match(b.messages[0].content, /^Question: Q\n\nPage: one\n\n/);
  model = "gemma4:27b"; // /model switch is followed
  await scorer.score("Q", ["three"]);
  assert.equal(f.calls[2].body.model, "gemma4:27b");
});

test("scorer: a model family that was not validated is not scored, with one note in the first result only", async () => {
  const f = fakeFetch(() => okReply(0.5));
  const scorer = createPageScorer({ baseUrl: "http://127.0.0.1:11434/v1", modelId: () => "qwen3:14b", scoringOff: GEMMA, fetchFn: f.fn });
  const notes: (string | undefined)[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await scorer.score("Q", ["x"]);
    assert.ok(!r.ok);
    notes.push(r.ok ? undefined : r.note);
  }
  assert.equal(f.calls.length, 0);
  assert.match(notes[0] ?? "", /off for qwen3:14b/);
  assert.deepEqual(notes.slice(1), [undefined, undefined]);
});

test("scorer: a server that is not on this machine is refused", () => {
  assert.throws(() => createPageScorer({ baseUrl: "http://example.com:11434/v1", modelId: () => "gemma4:12b", scoringOff: GEMMA }), /on this machine/);
});

test("scorer: failures are results; two failed searches in a row switch it off for the session, one note; a success resets the count", async () => {
  let mode: "bad" | "ok" = "bad";
  const f = fakeFetch(() => (mode === "ok" ? okReply(0.7) : { ok: false, status: 500, json: async () => ({}) }));
  const scorer = createPageScorer({ baseUrl: "http://localhost:11434/v1", modelId: () => "gemma4:12b", scoringOff: GEMMA, fetchFn: f.fn });
  const noteOf = (r: ScoreResult) => (r.ok ? undefined : r.note);
  const a = await scorer.score("Q", ["p1"]);
  assert.ok(!a.ok && /HTTP 500/.test(a.error));
  assert.equal(noteOf(a), undefined);
  mode = "ok";
  assert.ok((await scorer.score("Q", ["p2"])).ok); // resets the count
  mode = "bad";
  const third = await scorer.score("Q", ["p3"]);
  assert.ok(!third.ok);
  assert.equal(noteOf(third), undefined);
  const fourth = await scorer.score("Q", ["p4"]); // second in a row
  assert.ok(!fourth.ok);
  assert.match(noteOf(fourth) ?? "", /switched off for this session/);
  const calls = f.calls.length;
  const off = await scorer.score("Q", ["p5"]);
  assert.ok(!off.ok && /switched off/.test(off.error));
  assert.equal(noteOf(off), undefined, "the note is given once");
  assert.equal(f.calls.length, calls, "no request once switched off");
});

test("scorer: a reply without a yes/no token is a failure, not a guess", async () => {
  const f = fakeFetch(() => ({ ok: true, status: 200, json: async () => ({ logprobs: [{ top_logprobs: [{ token: "maybe", logprob: -0.1 }] }] }) }));
  const scorer = createPageScorer({ baseUrl: "http://localhost:11434/v1", modelId: () => "gemma4:12b", scoringOff: GEMMA, fetchFn: f.fn });
  const r = await scorer.score("Q", ["x"]);
  assert.ok(!r.ok && /no yes\/no token/.test(r.error));
});

test("scorer: a repeated question and extract is answered from memory", async () => {
  const f = fakeFetch(() => okReply(0.8));
  const scorer = createPageScorer({ baseUrl: "http://localhost:11434/v1", modelId: () => "gemma4:12b", scoringOff: GEMMA, fetchFn: f.fn });
  await scorer.score("Q", ["a", "b"]);
  const r = await scorer.score("Q", ["b", "c"]);
  assert.ok(r.ok && r.cached === 1);
  assert.equal(f.calls.length, 3);
});

test("scorer: the user's stop is not a failure; a call that exceeds its time is", async () => {
  const stuck = (async (_url: string, init: any) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")));
    })) as unknown as typeof fetch;
  const scorer = createPageScorer({ baseUrl: "http://localhost:11434/v1", modelId: () => "gemma4:12b", scoringOff: GEMMA, fetchFn: stuck, callTimeoutMs: 30, maxFailedSearches: 1 });
  const ctl = new AbortController();
  const pending = scorer.score("Q", ["x"], ctl.signal);
  ctl.abort();
  const stopped = await pending;
  assert.ok(!stopped.ok && stopped.error === "aborted" && stopped.note === undefined, "an abort does not count against the scorer");
  const slow = await scorer.score("Q", ["y"]);
  assert.ok(!slow.ok && /switched off/.test(slow.note ?? ""), "a timeout counts (maxFailedSearches 1 trips at once)");
});

// ---- the search tool

let base: string;
let ws: Workspace;
before(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "finh-rerank-")));
  fs.mkdirSync(path.join(base, "ws"), { recursive: true });
  fs.mkdirSync(path.join(base, "project"));
  fs.writeFileSync(path.join(base, "ws", "a.pdf"), "fake");
  ws = openWorkspace(path.join(base, "ws"), path.join(base, "project"), []);
});
after(() => fs.rmSync(base, { recursive: true, force: true }));

// Eight pages that all mention "capital expenditures"; page 1 matches the words best, page 7 holds the figure.
const PAGES = Array.from({ length: 8 }, (_, i) =>
  i === 0
    ? "Capital expenditures\ncapital expenditures capital expenditures overview"
    : i === 6
      ? "Cash flow statement\nCapital expenditures (1,577) (1,373)"
      : `Section ${i + 1}\nCapital expenditures are discussed here in passing, page ${i + 1}.`,
);
const store = () => createDocStore(ws, async (): Promise<ParsedPdf> => ({ pages: PAGES }));
type R = { content: { text: string }[]; details: any };
const run = (tool: { execute: Function }, params: object, signal?: AbortSignal) => tool.execute("id", params as never, signal as never) as Promise<R>;
const PARAMS = { path: "a.pdf", query: "capital expenditures" };
const shownPages = (r: R) => [...r.content[0].text.matchAll(/^page (\d+)/gm)].map((m) => Number(m[1]));

function stubScorer(result: (extracts: readonly string[]) => ScoreResult): PageScoring & { calls: { question: string; extracts: readonly string[] }[] } {
  const calls: { question: string; extracts: readonly string[] }[] = [];
  return { calls, score: async (question, extracts) => (calls.push({ question, extracts }), result(extracts)) };
}

test("search with a re-rank: the page that fits the question moves up; the shown list, details and listed pages agree", async () => {
  const events: { type: string; data: Record<string, any> }[] = [];
  const notes: string[] = [];
  const visits = new PageVisits();
  // BM25 order is 1 first; the scorer likes the page with the figure (extract contains "(1,577)").
  const scorer = stubScorer((ex) => ({ ok: true, scores: ex.map((e) => (e.includes("(1,577)") ? 0.97 : 0.02)), ms: 12, cached: 0 }));
  const tool = searchTool(store(), visits, undefined, { scorer, question: () => "What was capital expenditure in 2022?", onEvent: (type, data) => events.push({ type, data }), note: (l) => notes.push(l) });
  const r = await run(tool, PARAMS);
  const shown = shownPages(r);
  assert.equal(shown[0], 7);
  assert.equal(shown.length, 5);
  assert.deepEqual(r.details.pages, shown);
  assert.equal(scorer.calls.length, 1);
  assert.equal(scorer.calls[0].extracts.length, 8, "all eight candidates (depth 10) were scored");
  assert.equal(scorer.calls[0].question, "What was capital expenditure in 2022?");
  assert.equal(events[0].type, "page_rerank");
  assert.equal(events[0].data.plainShown.length, 5);
  assert.equal(events[0].data.plainShown[0], 1, "the audit record keeps BM25's own order");
  assert.ok(!events[0].data.plainShown.includes(7) || events[0].data.plainShown.indexOf(7) > 0);
  assert.deepEqual(events[0].data.shown, shown);
  assert.equal(events[0].data.candidates.length, 8);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^ranked 8 matching pages by fit to the question in \d+\.\d s$/);
  assert.deepEqual(visits.pending("a.pdf", [], 10).slice(0, 5), shown, "the pages listed for the read check are the pages the model saw");
});

test("search with a re-rank: the scorer's one-time note is passed on; a fully remembered search says nothing about timing", async () => {
  const notes: string[] = [];
  const noting = stubScorer(() => ({ ok: false, error: "not validated for x", ms: 0, note: "Page ranking is off for x." }));
  await run(searchTool(store(), new PageVisits(), undefined, { scorer: noting, question: () => "Q?", note: (l) => notes.push(l) }), PARAMS);
  assert.deepEqual(notes, ["Page ranking is off for x."]);
  const remembered: string[] = [];
  const allCached = stubScorer((ex) => ({ ok: true, scores: ex.map(() => 0.4), ms: 2, cached: ex.length }));
  await run(searchTool(store(), new PageVisits(), undefined, { scorer: allCached, question: () => "Q?", note: (l) => remembered.push(l) }), PARAMS);
  assert.deepEqual(remembered, []);
});

test("search with a re-rank that fails or has nothing to say: byte-identical to the plain tool, with an error event", async () => {
  const plain = await run(searchTool(store(), new PageVisits()), PARAMS);
  const events: { type: string; data: Record<string, any> }[] = [];
  const failing = stubScorer(() => ({ ok: false, error: "HTTP 500", ms: 5 }));
  const failed = await run(searchTool(store(), new PageVisits(), undefined, { scorer: failing, question: () => "Q?", onEvent: (type, data) => events.push({ type, data }) }), PARAMS);
  assert.deepEqual(failed, plain);
  assert.equal(events[0].type, "page_rerank_error");
  assert.equal(events[0].data.error, "HTTP 500");
  // an empty question: the scorer is not asked at all
  const silent = stubScorer(() => ({ ok: true, scores: [], ms: 0, cached: 0 }));
  const noQuestion = await run(searchTool(store(), new PageVisits(), undefined, { scorer: silent, question: () => "   " }), PARAMS);
  assert.deepEqual(noQuestion, plain);
  assert.equal(silent.calls.length, 0);
  // fewer than two candidates: nothing to re-order
  const one = stubScorer(() => ({ ok: true, scores: [1], ms: 0, cached: 0 }));
  const single = await run(searchTool(store(), new PageVisits(), undefined, { scorer: one, question: () => "Q?" }), { path: "a.pdf", query: "overview" });
  assert.equal(one.calls.length, 0);
  assert.deepEqual(single, await run(searchTool(store(), new PageVisits()), { path: "a.pdf", query: "overview" }));
});

test("search without a re-rank asks the index for five hits, as before; scoring never marks a page opened", async () => {
  const visits = new PageVisits();
  const scorer = stubScorer((ex) => ({ ok: true, scores: ex.map(() => 0.5), ms: 1, cached: 0 }));
  await run(searchTool(store(), visits, undefined, { scorer, question: () => "Q?" }), PARAMS);
  for (let p = 1; p <= 8; p++) assert.equal(visits.state("a.pdf", p), undefined, `page ${p} was only listed`);
  const plain = await run(searchTool(store()), PARAMS);
  assert.equal(shownPages(plain).length, 5);
  assert.deepEqual(shownPages(plain), shownPages(await run(searchTool(store(), undefined, undefined, undefined), PARAMS)));
});

test("search with a re-rank passes the stop signal to the scorer", async () => {
  let got: AbortSignal | undefined;
  const scorer: PageScoring = { score: async (_q, _e, signal) => ((got = signal), { ok: false, error: "x", ms: 0 }) };
  const ctl = new AbortController();
  await run(searchTool(store(), undefined, undefined, { scorer, question: () => "Q?" }), PARAMS, ctl.signal);
  assert.equal(got, ctl.signal);
});

// ---- the whole engine

function engineRig(pageRerank?: PageScoring) {
  const faux = fauxProvider();
  const models = createModels({ identity: { attribution: null } });
  models.setProvider(faux.provider);
  const audit: { type: string; data: Record<string, any> }[] = [];
  const out: string[] = [];
  const engine = createEngine({
    io: { write: (t) => void out.push(t), error: () => {} },
    provider: "ollama",
    model: faux.getModel(),
    modelId: "fake",
    reasoning: reasoningProfile("ollama", undefined, "fake"),
    streamFn: (m, c, o) => models.streamSimple(m, c, o),
    workspace: ws,
    audit: { write: (type, data) => void audit.push({ type, data: (data ?? {}) as Record<string, any> }) },
    filesEnabled: true,
    features: { calcShape: "expr", readMinPages: 0 },
    context: parseContextConfig({}),
    docs: store(),
    chat: false,
    links: false,
    ...(pageRerank ? { pageRerank } : {}),
  });
  return { engine, faux, audit, out };
}
const ASK = "What were capital expenditures in the cash flow statement?";
const script = (r: ReturnType<typeof engineRig>) =>
  r.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("search", PARAMS, { id: "s1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("I could not settle this from the pages listed."),
  ]);

test("engine with PAGE_RERANK: the scorer is asked with the user's question, the audit log gets page_rerank, session_start says so", async () => {
  const scorer = stubScorer((ex) => ({ ok: true, scores: ex.map((e) => (e.includes("(1,577)") ? 0.9 : 0.1)), ms: 7, cached: 0 }));
  const r = engineRig(scorer);
  script(r);
  await r.engine.ask(ASK);
  assert.equal(scorer.calls[0].question, ASK);
  const ev = r.audit.find((a) => a.type === "page_rerank");
  assert.ok(ev, "page_rerank event");
  assert.equal(ev!.data.shown[0], 7);
  assert.deepEqual(r.audit.find((a) => a.type === "session_start")!.data.pageRerank, { depth: 10, chars: 1500 });
});

test("engine without PAGE_RERANK: no page_rerank event, no pageRerank in session_start; the flow is the same as with a scorer that always fails", async () => {
  const off = engineRig();
  script(off);
  await off.engine.ask(ASK);
  assert.ok(!off.audit.some((a) => a.type.startsWith("page_rerank")));
  assert.ok(!("pageRerank" in off.audit.find((a) => a.type === "session_start")!.data));

  const failing = engineRig(stubScorer(() => ({ ok: false, error: "down", ms: 1 })));
  script(failing);
  await failing.engine.ask(ASK);
  const strip = (r: ReturnType<typeof engineRig>) => r.audit.filter((a) => !a.type.startsWith("page_rerank") && a.type !== "session_start" && a.type !== "run_start").map((a) => a.type);
  assert.deepEqual(strip(failing), strip(off), "a failing scorer leaves the audit trail as it was, apart from its own event");
  assert.equal(off.out.join(""), failing.out.join(""), "a failing scorer changes nothing the user sees");
});

test("scorer: the tokens each call used are returned, a cached page adds none, and pages scored before a failure still count", async () => {
  const counted = (p: number) => ({ ok: true, status: 200, json: async () => ({ ...(await okReply(p).json()), prompt_eval_count: 700, eval_count: 1 }) });
  const f = fakeFetch((n) => (n === 3 ? new Error("down") : counted(0.5)));
  const scorer = createPageScorer({ baseUrl: "http://localhost:11434/v1", modelId: () => "gemma4:12b", scoringOff: GEMMA, fetchFn: f.fn });
  const a = await scorer.score("Q", ["one", "two"]);
  assert.deepEqual(a.tokens, { calls: 2, input: 1400, output: 2 });
  const b = await scorer.score("Q", ["one", "three"]); // "one" is cached; "three" fails
  assert.equal(b.ok, false);
  assert.deepEqual(b.tokens, { calls: 0, input: 0, output: 0 });
  const c = await scorer.score("Q", ["two", "four"]); // "two" cached, "four" scored
  assert.deepEqual(c.tokens, { calls: 1, input: 700, output: 1 });
});

test("engine with PAGE_RERANK: the scoring tokens are in the question's and the session's usage", async () => {
  const scorer = stubScorer((ex) => ({ ok: true, scores: ex.map(() => 0.5), ms: 7, cached: 0, tokens: { calls: ex.length, input: 1000, output: 3 } }));
  const r = engineRig(scorer);
  script(r);
  await r.engine.ask(ASK);
  const end = r.audit.find((a) => a.type === "run_end")!.data;
  assert.deepEqual(end.usage.scoring, end.sessionUsage.scoring);
  assert.equal(end.usage.scoring.input, 1000);
  assert.equal(r.audit.find((a) => a.type === "page_rerank")!.data.tokens.input, 1000);
});
