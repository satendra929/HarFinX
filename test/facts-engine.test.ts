// Saved facts through the real engine with a scripted model (no Ollama): a figure shown with a citation in one chat is saved,
// recalled by a new engine and cited to the live page; a changed file makes it unusable; FACTS off changes nothing.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { openWorkspace, HARNESS_DIR, type Workspace } from "../src/workspace.ts";
import { createDocStore } from "../src/documents/store.ts";
import { createEngine, RECALL_PROMPT, SYSTEM_PROMPT, type Engine, type EngineOptions } from "../src/engine.ts";
import { reasoningProfile } from "../src/reasoning.ts";
import { parseContextConfig } from "../src/contextSettings.ts";
import { FactStore, type FactsMode } from "../src/facts/store.ts";
import { NOTES_HEAD } from "../src/tools/recall.ts";

const COVER = "UNITED STATES\nSECURITIES AND EXCHANGE COMMISSION\nFORM 10-K\nANNUAL REPORT PURSUANT TO SECTION 13 OR 15(d) OF THE SECURITIES EXCHANGE ACT OF 1934\nFor the fiscal year ended December 31, 2022\nCommission file number 1-1234\nACME CORP\n(Exact name of registrant as specified in its charter)\nDelaware | 12-3456789\n(State or other jurisdiction of | (I.R.S. Employer";
const PAGE = ["Consolidated Statements of Income", "(in millions)", "Year ended December 31  |  2022  |  2021", "Net sales  |  32,765  |  31,009", "Net income  |  5,921  |  5,100"].join("\n");
const NO_COMPANY = "Quarterly letter to shareholders\nNothing on this cover says which company it is.";

let base: string;
before(() => (base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "finh-facts-engine-")))));
after(() => fs.rmSync(base, { recursive: true, force: true }));
let n = 0;
/** A workspace of its own with a.pdf (fake bytes: the parser below is fake, the hash is real). */
function freshWorkspace(): Workspace {
  const root = path.join(base, `ws${++n}`);
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(base, `project${n}`));
  fs.writeFileSync(path.join(root, "a.pdf"), "fake v1");
  return openWorkspace(root, path.join(base, `project${n}`), []);
}

interface Rig {
  engine: Engine;
  faux: ReturnType<typeof fauxProvider>;
  audit: { type: string; data: Record<string, any> }[];
  out: string[];
  text: () => string;
}
function rig(ws: Workspace, mode: FactsMode | "off", pages = [COVER, PAGE], extra: Partial<EngineOptions> = {}): Rig {
  const faux = fauxProvider();
  const models = createModels({ identity: { attribution: null } });
  models.setProvider(faux.provider);
  const audit: Rig["audit"] = [];
  const out: string[] = [];
  const engine = createEngine({
    io: { write: (t) => void out.push(t), error: (l) => void out.push(l) },
    provider: "ollama",
    model: faux.getModel(),
    modelId: "fake",
    reasoning: reasoningProfile("ollama", undefined, "fake"),
    streamFn: (m, c, o) => models.streamSimple(m, c, o),
    workspace: ws,
    audit: { write: (type, data) => void audit.push({ type, data: (data ?? {}) as Record<string, any> }) },
    filesEnabled: true,
    context: parseContextConfig({}),
    docs: createDocStore(ws, async () => ({ pages })),
    chat: true,
    links: false,
    ...(mode === "off" ? {} : { facts: { mode, store: FactStore.open(ws.root) } }),
    ...extra,
    features: { calcShape: "expr", fileListFirst: false, calcRefuse: false, readMinPages: 0, ...extra.features },
  });
  return { engine, faux, audit, out, text: () => out.join("") };
}
const find = (r: Rig, type: string) => r.audit.filter((a) => a.type === type);
const start = (r: Rig) => find(r, "session_start")[0].data;
const readPage2 = fauxAssistantMessage([fauxToolCall("read_page", { path: "a.pdf", page: 2 }, { id: "r1" })], { stopReason: "toolUse" });
const recall = (args: Record<string, string>) => fauxAssistantMessage([fauxToolCall("recall", args, { id: "c1" })], { stopReason: "toolUse" });
const since = (r: Rig, from: number) => r.out.slice(from).join("");

/** Chat 1 in auto mode: a read and a cited answer; returns the workspace with f1 saved. */
async function savedWorkspace(): Promise<Workspace> {
  const ws = freshWorkspace();
  const r = rig(ws, "auto");
  r.faux.setResponses([readPage2, fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  assert.equal(await r.engine.ask("What were ACME's net sales in 2022?"), true);
  return ws;
}

test("auto: the cited figure of an answer is saved as a fact of its filing, with one line under the answer; the empty store offers no recall", async () => {
  const ws = freshWorkspace();
  const r = rig(ws, "auto");
  assert.ok(!start(r).tools.includes("recall")); // nothing saved yet
  assert.equal(start(r).systemPrompt, SYSTEM_PROMPT);
  assert.deepEqual(start(r).facts, { mode: "auto", file: path.join(ws.root, HARNESS_DIR, "facts.jsonl"), facts: 0, notes: 0, skipped: 0, recall: false });
  r.faux.setResponses([readPage2, fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  assert.equal(await r.engine.ask("What were net sales in 2022?"), true);
  assert.match(r.text(), /Net sales were 32,765\S* in 2022/);
  assert.match(r.text(), /\[facts\] saved 1 fact: f1 \(\/facts forget <id> removes one\)/);
  assert.deepEqual(find(r, "fact_saved").map((a) => a.data), [{ origin: "auto", ids: ["f1"] }]);
  const [f] = FactStore.open(ws.root).facts();
  assert.deepEqual(
    { entity: f.entity, file: f.file, page: f.page, label: f.label, concept: f.concept, column: f.column, value: f.value, units: f.units, origin: f.origin },
    { entity: "ACME CORP", file: "a.pdf", page: 2, label: "Net sales", concept: "revenue", column: "Year ended December 31 2022", value: "32,765", units: "(in millions)", origin: "auto" },
  );
  // the same answer again saves nothing new and says nothing
  const before = r.out.length;
  r.faux.setResponses([readPage2, fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  await r.engine.ask("Again?");
  assert.doesNotMatch(since(r, before), /\[facts\]/);
  assert.equal(FactStore.open(ws.root).facts().length, 1);
});

test("recall in a later chat: the saved row is checked on its page and the figure is cited to the live page, with no page read", async () => {
  const ws = await savedWorkspace();
  const r = rig(ws, "auto", undefined, { features: { readMinPages: 3 } }); // the read check is on, as in the CLI
  assert.ok(start(r).tools.includes("recall"));
  assert.ok(start(r).systemPrompt.includes(RECALL_PROMPT));
  assert.equal(start(r).systemPrompt.replace(RECALL_PROMPT, ""), SYSTEM_PROMPT); // one sentence, nothing else moves
  let seen = "";
  r.faux.setResponses([
    recall({ entity: "Acme", period: "2022", topic: "net sales" }),
    (ctx) => {
      seen = JSON.stringify(ctx.messages.filter((m: any) => m.role === "toolResult"));
      return fauxAssistantMessage("Net sales were 32,765 in 2022.");
    },
  ]);
  assert.equal(await r.engine.ask("What were ACME's net sales in 2022?"), true);
  assert.match(seen, /\[recall: 1 saved fact checked on the page; 0 notes\]/);
  assert.match(seen, /ACME CORP · 10-K · FY ended December 31, 2022 · a\.pdf page 2/); // the filing as the live cover reads
  assert.match(seen, /Columns: Year ended December 31 2022 \| Year ended December 31 2021/);
  assert.match(seen, /Row as printed: Net sales  \|  32,765  \|  31,009/);
  assert.match(seen, /Saved f1: Year ended December 31 2022 -> 32,765/);
  assert.equal(find(r, "read_nudge").length, 0); // a recalled row counts as a page looked at; no search listed others
  assert.match(r.text(), /32,765\S*\[1\]/); // marked
  assert.match(r.text(), /\[1\].*a\.pdf.*p(?:age|\.) ?2/s); // the reference is the live page
  assert.equal(find(r, "provenance")[0].data.unverified.length, 0);
  assert.equal(find(r, "gate_repair").length, 0);
  assert.equal(find(r, "tool_start").filter((t) => t.data.tool === "read_page").length, 0);
  assert.deepEqual(find(r, "recall").map((a) => a.data), [{ query: { entity: "Acme", period: "2022", topic: "net sales" }, facts: ["f1"], stale: [], notes: [], entities: ["ACME CORP"] }]);
  // the figure was not saved a second time
  assert.equal(FactStore.open(ws.root).facts().length, 1);
});

test("recall of a fact whose file changed or is gone: a count only, no figure; a figure taken from it is not shown", async () => {
  const ws = await savedWorkspace();
  fs.writeFileSync(path.join(ws.root, "a.pdf"), "fake v2"); // same name, other bytes
  const r = rig(ws, "auto");
  let seen = "";
  r.faux.setResponses([
    recall({ entity: "ACME" }),
    (ctx) => {
      seen = JSON.stringify(ctx.messages.filter((m: any) => m.role === "toolResult"));
      return fauxAssistantMessage("Net sales were 32,765 in 2022.");
    },
    fauxAssistantMessage("Net sales were 32,765 in 2022."), // the answer to the repair message: still nothing to cite it to
  ]);
  await r.engine.ask("What were ACME's net sales in 2022?");
  assert.match(seen, /\[recall: nothing saved matches; search the files as usual\]/);
  assert.match(seen, /1 saved fact could not be used: the file is not in the workspace or has changed/);
  assert.doesNotMatch(seen, /32,765/);
  assert.doesNotMatch(r.text(), /32,765/); // the gate kept it from the user
  assert.deepEqual(find(r, "recall")[0].data.stale, ["f1"]);
  fs.rmSync(path.join(ws.root, "a.pdf"));
  const gone = rig(ws, "auto");
  gone.faux.setResponses([recall({}), fauxAssistantMessage("Nothing found.")]);
  await gone.engine.ask("Anything saved?");
  assert.deepEqual(find(gone, "recall")[0].data.stale, ["f1"]);
});

test("ask: facts wait for /facts save; /facts lists, saves by number or all, and forgets; nothing is written before a save", async () => {
  const ws = freshWorkspace();
  const r = rig(ws, "ask");
  r.faux.setResponses([readPage2, fauxAssistantMessage("Net sales were 32,765 and net income 5,921 in 2022.")]);
  await r.engine.ask("Net sales and net income in 2022?");
  assert.match(r.text(), /\[facts\] 2 facts can be saved: \/facts save/);
  assert.equal(find(r, "facts_proposed")[0].data.count, 2);
  assert.equal(fs.existsSync(path.join(ws.root, HARNESS_DIR)), false);

  let from = r.out.length;
  r.engine.factsCommand("");
  assert.match(since(r, from), /Waiting to be saved/);
  assert.match(since(r, from), /1\. ACME CORP · Net sales · Year ended December 31 2022 · 32,765 \(in millions\) · a\.pdf p\.2/);
  r.engine.factsCommand("save 3");
  assert.match(r.text(), /numbers from 1 to 2/);
  r.engine.factsCommand("save 2");
  assert.deepEqual(FactStore.open(ws.root).facts().map((f) => [f.id, f.label, f.origin]), [["f1", "Net income", "ask"]]);
  r.engine.factsCommand("save all");
  assert.deepEqual(FactStore.open(ws.root).facts().map((f) => f.label), ["Net income", "Net sales"]);
  from = r.out.length;
  r.engine.factsCommand("save");
  assert.match(since(r, from), /Nothing is waiting to be saved/);
  r.engine.factsCommand("forget f1");
  r.engine.factsCommand("forget f1");
  assert.match(r.text(), /forgot f1/);
  assert.match(r.text(), /There is no saved entry f1/);
  r.engine.factsCommand("bogus");
  assert.match(r.text(), /Use \/facts, \/facts save/);
  from = r.out.length;
  r.engine.factsCommand("");
  assert.match(since(r, from), /1 fact and 0 notes/);
  assert.match(since(r, from), /recall is offered from the next start/);
  assert.deepEqual(find(r, "fact_saved").map((a) => a.data.ids), [["f1"], ["f2"]]);
  assert.deepEqual(find(r, "fact_forgotten").map((a) => a.data), [{ id: "f1", done: true }, { id: "f1", done: false }]);

  // a new conversation drops what was waiting
  r.faux.setResponses([readPage2, fauxAssistantMessage("Net income was 5,100 in 2021.")]);
  await r.engine.ask("Net income in 2021?");
  r.engine.newConversation();
  from = r.out.length;
  r.engine.factsCommand("save");
  assert.match(since(r, from), /Nothing is waiting/);
});

test("/remember: the user's words are saved for the companies of this conversation and come back from recall as notes, not as a source", async () => {
  const ws = await savedWorkspace();
  const r = rig(ws, "ask");
  r.engine.rememberCommand("   ");
  assert.match(r.text(), /Use \/remember <your note>/);
  r.engine.rememberCommand("x".repeat(601));
  assert.match(r.text(), /at most 600 characters/);
  r.faux.setResponses([recall({ entity: "acme" }), fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  await r.engine.ask("ACME net sales 2022?");
  r.engine.rememberCommand("Margin fell on freight, not price; target 12% next year.");
  assert.match(r.text(), /saved note n1 for ACME CORP/);
  assert.deepEqual(find(r, "note_saved")[0].data.entities, ["ACME CORP"]);

  const later = rig(ws, "ask");
  let seen = "";
  later.faux.setResponses([
    recall({ entity: "ACME", topic: "margin" }),
    (ctx) => {
      seen = JSON.stringify(ctx.messages.filter((m: any) => m.role === "toolResult"));
      return fauxAssistantMessage("Margin fell on freight. The target is 12%.");
    },
    fauxAssistantMessage("Margin fell on freight. The target is 12%."),
  ]);
  await later.engine.ask("Why did ACME's margin fall?");
  assert.ok(seen.includes(NOTES_HEAD.replace(/"/g, '\\"')));
  assert.match(seen, /n1 \(\d{4}-\d\d-\d\d\): Margin fell on freight, not price; target 12% next year\./);
  assert.match(later.text(), /Margin fell on freight/);
  assert.doesNotMatch(later.text(), /12%/); // a figure in a note is not a source
});

test("no facts from an answer whose file has no company on its cover, nor from a withheld answer", async () => {
  const ws = freshWorkspace();
  const r = rig(ws, "auto", [NO_COMPANY, PAGE]);
  r.faux.setResponses([readPage2, fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  await r.engine.ask("Net sales in 2022?");
  assert.match(r.text(), /32,765/);
  assert.equal(find(r, "fact_saved").length, 0);
  assert.equal(fs.existsSync(path.join(ws.root, HARNESS_DIR)), false);

  const w = rig(freshWorkspace(), "auto");
  w.faux.setResponses([readPage2, fauxAssistantMessage("Net sales were 99,999."), fauxAssistantMessage("Net sales were 99,999.")]);
  await w.engine.ask("Net sales?");
  assert.match(w.text(), /left out|withheld|could not be traced/i);
  assert.equal(find(w, "fact_saved").length + find(w, "facts_proposed").length, 0);
  w.faux.setResponses([readPage2, fauxAssistantMessage("Net sales were 32,765 in 2022.")]); // the same rig saves a cited answer
  await w.engine.ask("Net sales in 2022?");
  assert.equal(find(w, "fact_saved").length, 1);
});

test("ask in a one-off question proposes nothing: no later /facts save could take it", async () => {
  const r = rig(freshWorkspace(), "ask", undefined, { chat: false });
  r.faux.setResponses([readPage2, fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  await r.engine.ask("Net sales in 2022?");
  assert.doesNotMatch(r.text(), /\[facts\]/);
  assert.equal(find(r, "facts_proposed").length, 0);
});

test("recall: facts of changed files do not crowd out an older usable one; two saved values of one row come back as one row", async () => {
  const ws = await savedWorkspace();
  const store = FactStore.open(ws.root);
  store.addFacts([{ ...store.facts()[0], value: "31,009", column: "Year ended December 31 2021" }], "auto"); // f2: same row, other column
  store.addFacts(Array.from({ length: 7 }, (_, i) => ({ ...store.facts()[0], sha256: `old${i}` })), "auto"); // f3..f9: an earlier copy of the file
  const r = rig(ws, "auto");
  let seen = "";
  r.faux.setResponses([
    recall({ entity: "acme" }),
    (ctx) => {
      seen = JSON.stringify(ctx.messages.filter((m: any) => m.role === "toolResult"));
      return fauxAssistantMessage("Net sales were 32,765 in 2022 and 31,009 in 2021.");
    },
  ]);
  await r.engine.ask("ACME net sales?");
  const d = find(r, "recall")[0].data;
  assert.deepEqual(d.facts, ["f2", "f1"]);
  assert.equal(d.stale.length, 7);
  assert.equal(seen.match(/Row as printed/g)?.length, 1);
  assert.match(seen, /Saved f2: Year ended December 31 2021 -> 31,009\\n  Saved f1: Year ended December 31 2022 -> 32,765/);
  assert.match(r.text(), /32,765\S*\[1\]\S* in 2022 and 31,009\S*\[1\]/); // both figures cited to the one live page
});

test("a calculation's page inputs are saved as facts too", async () => {
  const ws = freshWorkspace();
  const r = rig(ws, "auto");
  r.faux.setResponses([
    readPage2,
    fauxAssistantMessage([fauxToolCall("calculate", { inputs: { a: "32,765", b: "31,009" }, expr: "(a - b) / b", dp: 1, pct: true }, { id: "k1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Net sales grew 5.7% in 2022."),
  ]);
  await r.engine.ask("How much did net sales grow in 2022?");
  assert.match(r.text(), /5\.7%/);
  assert.deepEqual(FactStore.open(ws.root).facts().map((f) => [f.value, f.column]).sort(), [["31,009", "Year ended December 31 2021"], ["32,765", "Year ended December 31 2022"]]);
});

test("FACTS off: no tool, no prompt sentence, no session field, nothing read or written; the commands say how to turn it on", async () => {
  const ws = await savedWorkspace(); // a store exists, but the switch is off
  const r = rig(ws, "off");
  assert.ok(!start(r).tools.includes("recall"));
  assert.equal(start(r).systemPrompt, SYSTEM_PROMPT);
  assert.equal("facts" in start(r), false);
  r.faux.setResponses([readPage2, fauxAssistantMessage("Net income was 5,921 in 2022.")]);
  await r.engine.ask("Net income in 2022?");
  assert.doesNotMatch(r.text(), /\[facts\]/);
  assert.equal(FactStore.open(ws.root).facts().length, 1); // nothing added
  r.engine.factsCommand("");
  r.engine.rememberCommand("a note");
  assert.equal(r.text().match(/Saved facts are off/g)?.length, 2);
  assert.equal(FactStore.open(ws.root).notes().length, 0);
  // without file access the facts are off whatever the switch says
  const noFiles = rig(ws, "auto", undefined, { filesEnabled: false });
  assert.ok(!start(noFiles).tools.includes("recall"));
  assert.equal("facts" in start(noFiles), false);
});

test("a save that fails is said and logged; the answer stands", async () => {
  const ws = freshWorkspace();
  const r = rig(ws, "auto");
  fs.writeFileSync(path.join(ws.root, HARNESS_DIR), "a file where the folder should be");
  r.faux.setResponses([readPage2, fauxAssistantMessage("Net sales were 32,765 in 2022.")]);
  assert.equal(await r.engine.ask("Net sales in 2022?"), true);
  assert.match(r.text(), /Net sales were 32,765/);
  assert.match(r.text(), /\[facts\] the facts of this answer could not be saved/);
  assert.equal(find(r, "facts_error")[0].data.stage, "collect");
});
