import { test } from "node:test";
import assert from "node:assert/strict";
import { calcOf, calculateTool } from "../src/tools/calculate.ts";
import { readFileTool, shownSlice, CHUNK_CHARS } from "../src/tools/readFile.ts";
import { Ledger, checkText } from "../src/provenance.ts";
import { createGuard } from "../src/guard.ts";
import { D, displayLossPercent } from "../src/calc/num.ts";

/** Records a calculation's results in the ledger, as the engine does at the end of the tool call. */
const record = (ledger: Ledger, r: unknown) => {
  for (const s of calcOf(r).steps) ledger.addCalc(s.name, s.value, s.shown, s.pct);
};
const run = (tool: ReturnType<typeof calculateTool>, params: object) => tool.execute("id", params as never, undefined as never) as Promise<{ content: { text: string }[]; details: any }>;
const withSource = (text: string) => {
  const l = new Ledger();
  l.addSource("income.txt", text);
  return l;
};

test("steps shape: computes, returns shown values and definitions, and registers the results as verified", async () => {
  const ledger = withSource("Net sales 11,503 11,303 Operating income 1,306 509");
  const tool = calculateTool(ledger);
  const r = await run(tool, { inputs: { s19: "11,503", o19: "1,306", s20: "11,303", o20: "509" }, steps: [
    { name: "m19", expr: "o19 / s19", dp: 2, pct: true },
    { name: "m20", expr: "o20 / s20", dp: 2, pct: true },
    { name: "mean", expr: "avg(m19, m20)", dp: 1, pct: true },
  ] });
  const text = r.content[0].text;
  assert.match(text, /m19 = 11\.35%/);
  assert.match(text, /m20 = 4\.50%/);
  assert.match(text, /mean = 7\.9%/);
  assert.match(text, /definitions: avg\(a, b, \.\.\.\) = arithmetic mean/);
  assert.match(text, /Quote the returned `shown` values exactly/);
  assert.doesNotMatch(text, /WARNING/);
  assert.equal(r.details.steps[2].shown, "7.9%");
  assert.equal(r.details.rounding, "half away from zero");
  assert.deepEqual(checkText("7.9%", ledger).map((c) => c.cls), ["X"]); // the tool itself writes nothing to the ledger
  record(ledger, r);
  // the answer may now quote the calculated figures, but not an invented one
  const cls = checkText("margins 11.35%, 4.50%, average 7.9%, not 13.6%", ledger).map((c) => `${c.token.raw}=${c.cls}`);
  assert.deepEqual(cls, ["11.35%=C", "4.50%=C", "7.9%=C", "13.6%=X"]);
});

test("expr shape: one expression with dp and pct", async () => {
  const tool = calculateTool(withSource("revenue 4,200 5,100"), "expr");
  const r = await run(tool, { inputs: { a: "4,200", b: "5,100" }, expr: "pct_change(a, b)", dp: 1, pct: true });
  assert.match(r.content[0].text, /result = 21\.4%/);
  await assert.rejects(() => run(tool, { inputs: {} }), /give `expr`/);
});

test("inputs and literals not found in the source or question produce warnings, not silent acceptance", async () => {
  const tool = calculateTool(withSource("Net sales 11,503"));
  const r = await run(tool, { inputs: { s: "11,503", made_up: "1,223" }, steps: [{ name: "x", expr: "s + made_up + 12.5 + 100" }] });
  const text = r.content[0].text;
  assert.match(text, /WARNING: input "made_up" = "1,223" was not found/);
  assert.match(text, /WARNING: step "x": the number 12\.5/);
  assert.doesNotMatch(text, /input "s"/); // the real source number passes
  assert.doesNotMatch(text, /number 100 /); // bare constants are fine
  assert.equal(r.details.warnings.length, 2);
});

test("user-supplied numbers are valid inputs", async () => {
  const ledger = withSource("x");
  ledger.addUser("Assume 5% growth on 1,000");
  const r = await run(calculateTool(ledger), { inputs: { g: "5%", base: "1,000" }, steps: [{ name: "next", expr: "base * (1 + g)", dp: 0 }] });
  assert.doesNotMatch(r.content[0].text, /WARNING/);
  assert.match(r.content[0].text, /next = 1050/);
});

test("errors reach the model as readable messages", async () => {
  const tool = calculateTool(withSource("x"));
  await assert.rejects(() => run(tool, { inputs: { a: "5 million" }, steps: [{ name: "r", expr: "a" }] }), /Unit words/);
  await assert.rejects(() => run(tool, { steps: [{ name: "r", expr: "1 / 0" }] }), /division by zero/);
  await assert.rejects(() => run(tool, { steps: [{ name: "r", expr: "zz + 1" }] }), /unknown name "zz"/);
  await assert.rejects(() => run(tool, {}), /give `steps`/);
});

test("help lists definitions without calculating", async () => {
  const tool = calculateTool(new Ledger());
  assert.match((await run(tool, { help: "cagr" })).content[0].text, /\(end \/ begin\) \^ \(1 \/ years\) - 1/);
  assert.match((await run(tool, { help: "growth" })).content[0].text, /pct_change/);
  const profit = (await run(tool, { help: "profit" })).content[0].text;
  for (const name of ["gross_margin", "operating_margin", "net_margin"]) assert.ok(profit.includes(name + "("), name);
  const liquidity = (await run(tool, { help: "liquidity" })).content[0].text;
  for (const name of ["current_ratio", "working_capital", "quick_ratio("]) assert.ok(liquidity.includes(name.replace(/\($/, "") ), name);
  assert.match((await run(tool, { help: "dso" })).content[0].text, /dso_ending\(.*\n.*dso_average\(/); // a stem lists its variants
  assert.ok((await run(tool, { help: "efficiency" })).content[0].text.length < 2000);
  assert.match((await run(tool, { help: "nonsense" })).content[0].text, /Categories: core, growth, profit, liquidity, leverage, efficiency, returns/);
});

test("finance functions: the answer is traced to the calculator and the definition is returned", async () => {
  const ledger = withSource("Net sales 11,503 Gross profit 5,200 Current assets 9,100 Current liabilities (6,500)");
  const tool = calculateTool(ledger);
  const r = await run(tool, { inputs: { gp: "5,200", s: "11,503", ca: "9,100", cl: "6,500" }, steps: [
    { name: "gross_margin", expr: "gross_margin(gp, s)", dp: 1, pct: true },
    { name: "current_ratio", expr: "current_ratio(ca, cl)", dp: 2 },
    { name: "working_capital", expr: "working_capital(ca, cl)" },
  ] });
  const text = r.content[0].text;
  assert.match(text, /gross_margin = 45\.2%/);
  assert.match(text, /current_ratio = 1\.40/);
  assert.match(text, /working_capital = 2,?600/);
  assert.match(text, /definitions: .*gross_margin\(gross_profit, revenue\) = gross_profit \/ revenue/);
  assert.match(text, /current_ratio\(current_assets, current_liabilities\) = /);
  record(ledger, r);
  assert.deepEqual(checkText("The gross margin was 45.2% and the current ratio 1.40.", ledger).map((c) => c.cls), ["C", "C"]);
});

test("tool is sequential and its prompt footprint stays small", () => {
  for (const shape of ["steps", "expr"] as const) {
    const tool = calculateTool(new Ledger(), shape);
    assert.equal(tool.name, "calculate");
    assert.equal(tool.executionMode, "sequential");
    const size = tool.description.length + JSON.stringify(tool.parameters).length;
    assert.ok(size < 2600, `${shape}: ${size} characters`);
    assert.ok(size < 2300, `${shape}: ${size} characters (the budget with the finance functions; raise it only on purpose: 2,150 to 2,300 on 2026-11-23 for the period_days parameter, 176 characters)`);
  }
});

test("the description lists every single name and the variant stems once", () => {
  const d = calculateTool(new Ledger()).description;
  for (const n of ["sum", "gross_margin", "quick_ratio_ex_inventory", "free_cash_flow", "cash_conversion_cycle", "net_debt"]) assert.ok(d.includes(n), n);
  assert.ok(d.includes("dso, dio, dpo, inventory_turnover, roa, roe, each as NAME_ending or NAME_average"));
  assert.ok(!d.includes("dso_ending"));
});

test("second set: bracketed costs give the same value as plain ones; a swap of average balances changes nothing", async () => {
  const tool = calculateTool(new Ledger());
  const v = async (inputs: Record<string, string>, expr: string) => /\br = ([-\d,.]+)/.exec((await run(tool, { inputs, steps: [{ name: "r", expr }] })).content[0].text)?.[1];
  assert.equal(await v({ o: "38,747", c: "(11,323)" }, "free_cash_flow(o, c)"), await v({ o: "38,747", c: "11,323" }, "free_cash_flow(o, c)"));
  assert.equal(await v({ e: "1,306", i: "(207)" }, "interest_coverage_ebit(e, i)"), await v({ e: "1,306", i: "207" }, "interest_coverage_ebit(e, i)"));
  assert.equal(await v({ c: "(3,650)", i: "600" }, "dio_ending(c, i)"), "60");
  assert.equal(await v({ c: "3,650", a: "500", b: "700" }, "dio_average(c, a, b)"), await v({ c: "3,650", a: "700", b: "500" }, "dio_average(c, a, b)"));
});

test("second set: identities and the near-miss hint", async () => {
  const tool = calculateTool(new Ledger());
  const text = (await run(tool, { inputs: { r: "7,300", ar: "1,000", c: "3,650", inv: "600", ap: "450" }, steps: [
    { name: "d1", expr: "dso_ending(r, ar)" }, { name: "d2", expr: "dio_ending(c, inv)" }, { name: "d3", expr: "dpo_ending(c, ap)" },
    { name: "ccc", expr: "cash_conversion_cycle(d1, d2, d3)" }, { name: "idn", expr: "inventory_turnover_ending(c, inv) * dio_ending(c, inv)" },
  ] })).content[0].text;
  assert.match(text, /ccc = 65/);
  assert.match(text, /idn = 365/);
  await assert.rejects(run(tool, { inputs: { a: "1", b: "2" }, steps: [{ name: "x", expr: "dso(a, b)" }] }), /Did you mean dso_ending, dso_average\?/);
  await assert.rejects(run(tool, { inputs: { a: "1" }, steps: [{ name: "x", expr: "zzz(a)" }] }), (e: Error) => !/Did you mean/.test(e.message));
});

test("guard: calculate keeps working after the output budget is spent; read_file does not", async () => {
  const g = createGuard({ maxCallsPerRun: 20, maxOutputChars: 100, maxTotalChars: 50, log: () => {}, budgetExempt: ["calculate"] });
  g.startRun();
  await g.afterToolCall({ toolCall: { name: "read_file" }, result: { content: [{ type: "text", text: "x".repeat(60) }] } } as never);
  assert.equal((await g.beforeToolCall({ toolCall: { name: "read_file" } } as never))?.block, true);
  assert.equal(await g.beforeToolCall({ toolCall: { name: "calculate" } } as never), undefined);
  // calculate output does not eat the budget either
  g.startRun();
  await g.afterToolCall({ toolCall: { name: "calculate" }, result: { content: [{ type: "text", text: "y".repeat(90) }] } } as never);
  assert.equal(await g.beforeToolCall({ toolCall: { name: "read_file" } } as never), undefined);
});

test("shownSlice: a number cut by a chunk edge is excluded there and included whole in the next chunk", () => {
  const text = "ab 1,306 cd";
  assert.equal(shownSlice(text, 0, 6), "ab "); // "1,3|06": partial token held back
  assert.equal(shownSlice(text, 6, 11), "1,306 cd"); // continues from the start of the split token
  assert.equal(shownSlice(text, 0, text.length), text);
  assert.equal(shownSlice("aaaa", 0, 2), "aaaa".slice(0, 2)); // one giant token: keep what we have
});

test("read_file feeds the ledger with what the model was shown, across chunks", async () => {
  const filler = "x ".repeat((CHUNK_CHARS - 6) / 2); // 3,994 chars
  const text = filler + "1,306,000 end 2,278";
  const ws = { root: "/w", readText: async () => text };
  const ledger = new Ledger();
  const tool = readFileTool(ws as never, (p, t) => ledger.addSource(p, t));
  await tool.execute("a", { path: "f.txt", offset: 0 } as never, undefined as never);
  assert.deepEqual(checkText("1,306,000", ledger).map((c) => c.cls), ["X"]); // cut at the edge: not yet shown in full
  await tool.execute("b", { path: "f.txt", offset: CHUNK_CHARS } as never, undefined as never);
  assert.deepEqual(checkText("1,306,000 and 2,278", ledger).map((c) => c.cls), ["S", "S"]);
});

// ---- display rounding must not distort the value (a rate shown as 0.1 instead of 10.3%) ----

const marginCall = (avgPct: boolean) => ({
  inputs: { op19: "1,306", op20: "509", op21: "2,112", sales19: "11,503", sales20: "11,303", sales21: "14,082" },
  steps: [
    { name: "margin19", expr: "op19 / sales19", dp: 1, pct: true },
    { name: "margin20", expr: "op20 / sales20", dp: 1, pct: true },
    { name: "margin21", expr: "op21 / sales21", dp: 1, pct: true },
    { name: "avg_margin", expr: "(margin19 + margin20 + margin21) / 3", dp: 1, ...(avgPct ? { pct: true } : {}) },
  ],
});
const marginSource = "Net sales 11,503 11,303 14,082 Operating income 1,306 509 2,112";

test("a rate shown as a plain number with few decimals is reported to the model, with the fix", async () => {
  const r = await run(calculateTool(withSource(marginSource)), marginCall(false));
  const text = r.content[0].text;
  assert.match(text, /avg_margin = 0\.1 /);
  assert.match(text, /WARNING: step "avg_margin": shows 0\.1 but the exact value is 0\.102848862643; rounding changed it by 2\.8%/);
  assert.match(text, /set pct:true/);
  assert.equal(r.details.warnings.length, 1); // the three percent steps round by well under 1%
  assert.match(r.details.steps[3].value, /^0\.10284886264/); // the exact value is still returned and logged
  assert.equal(r.details.steps[3].shown, "0.1"); // the display itself is unchanged
});

test("the same call with pct:true on the average is clean", async () => {
  const r = await run(calculateTool(withSource(marginSource)), marginCall(true));
  assert.match(r.content[0].text, /avg_margin = 10\.3%/);
  assert.doesNotMatch(r.content[0].text, /WARNING/);
});

test("rounding a small value to zero is reported; unrounded values and ordinary roundings are not", async () => {
  const tool = () => calculateTool(withSource("a 4 b 10,000 c 1,234.567"));
  const small = await run(tool(), { inputs: { a: "4", b: "10,000" }, steps: [{ name: "r", expr: "a / b", dp: 2 }] });
  assert.match(small.content[0].text, /WARNING: step "r": shows 0\.00 but the exact value is 0\.0004; rounding changed it by 100\.0%/);
  const plain = await run(tool(), { inputs: { a: "4", b: "10,000" }, steps: [{ name: "r", expr: "a / b" }] }); // no dp: 12 significant digits
  assert.doesNotMatch(plain.content[0].text, /WARNING/);
  const ordinary = await run(tool(), { inputs: { c: "1,234.567" }, steps: [{ name: "r", expr: "c", dp: 1 }] });
  assert.doesNotMatch(ordinary.content[0].text, /WARNING/);
});

test("displayLossPercent: the 1% limit, percent display, zero and no-decimals cases", () => {
  const x = new D("0.102848862643");
  assert.equal(displayLossPercent(x, 1, false), "2.8");
  assert.equal(displayLossPercent(x, 1, true), undefined); // 10.3 vs 10.2849: 0.2%
  assert.equal(displayLossPercent(new D(0), 1, false), undefined);
  assert.equal(displayLossPercent(x, undefined, false), undefined); // 12 significant digits
  assert.equal(displayLossPercent(new D("1.01"), 0, false), undefined); // 0.99%: just inside
  assert.equal(displayLossPercent(new D("0.99"), 0, false), "1.0"); // 1.01%: just outside
  assert.equal(displayLossPercent(new D("-0.0004"), 2, false), "100.0"); // sign does not matter
});

test("a percent with no dp defaults to one decimal, and that rounding is checked too", async () => {
  const tool = calculateTool(withSource("a 4 b 10,000"));
  const r = await run(tool, { inputs: { a: "4", b: "10,000" }, steps: [{ name: "r", expr: "a / b", pct: true }] });
  assert.match(r.content[0].text, /r = 0\.0%/);
  assert.match(r.content[0].text, /WARNING: step "r": shows 0\.0% but the exact value is 0\.0004 \(a fraction\); rounding changed it by 100\.0%/);
  assert.doesNotMatch(r.content[0].text, /set pct:true/); // already a percent: the advice is only about decimals
});

test("calcOf: the record keeps the inputs with their names, and each step's expression, function calls and written numbers", async () => {
  const tool = calculateTool(withSource("Net sales 11,503 Operating income 1,306"));
  const r = await run(tool, { inputs: { s: "11,503", o: "1,306" }, steps: [{ name: "margin", expr: "o / s * 100", dp: 1 }, { name: "g", expr: "pct_change(o, s)", dp: 1, pct: true }] });
  const c = calcOf(r);
  assert.deepEqual(c.named, [{ name: "s", literal: "11,503" }, { name: "o", literal: "1,306" }]);
  assert.deepEqual(c.inputs, ["11,503", "1,306"]); // the literals alone, as before
  assert.equal(c.steps[0].expr, "o / s * 100");
  assert.deepEqual(c.steps[0].literals, ["100"]);
  assert.deepEqual(c.steps[1].calls, ["pct_change"]);
  assert.deepEqual(calcOf(undefined), { inputs: [], named: [], steps: [] }); // any other result: nothing
});

// ---- the days the period covers: period_days, the days functions' last argument, the steering note ------------------

const PAGE_DAYS = "Net sales 210,328 Receivables 21,837 Cost of sales 113,202 Inventories 6,331";

test("period_days: declared on the call, usable by name in an expression and as the last argument of a days function; the result says so", async () => {
  const tool = calculateTool(withSource(PAGE_DAYS), "expr");
  const a = await run(tool, { inputs: { ar: "21,837", sales: "210,328" }, expr: "(ar / sales) * period_days", dp: 1, period_days: 182.5 });
  assert.match(a.content[0].text, /result = 18\.9\s/);
  assert.match(a.content[0].text, /period_days = 182\.5 \(the days the period covers: say so in the answer\)/);
  assert.equal(a.details.steps[0].periodDays, "182.5");
  assert.deepEqual(a.details.steps[0].literals, []); // the name is not a literal: nothing to trace
  const b = await run(tool, { inputs: { ar: "21,837", sales: "210,328" }, expr: "dso_ending(sales, ar, period_days)", dp: 1, period_days: "182.5" }); // a numeric string is accepted
  assert.match(b.content[0].text, /result = 18\.9\s/);
  const c = await run(tool, { inputs: { ar: "21,837", sales: "210,328" }, expr: "dso_ending(sales, ar)", dp: 1 }); // the default is a full year
  assert.match(c.content[0].text, /result = 37\.9\s/);
  assert.equal(c.details.steps[0].periodDays, undefined);
});

test("period_days: only plain digits with at most two decimals are accepted (no hex, exponent, sign or float noise)", async () => {
  const tool = calculateTool(withSource(PAGE_DAYS), "expr");
  const go = (d: unknown) => run(tool, { inputs: { a: "21,837" }, expr: "a * period_days", period_days: d });
  for (const good of [1, 91, 182.5, 365, 371, "90", "182.5", " 91 ", "91.25"]) await assert.doesNotReject(go(good), String(good));
  for (const bad of ["0x10", "1e2", "+90", "-90", "90.255", "1000", "", " ", 1.1 + 2.2, 90.123, null, true, {}, "9 0"]) await assert.rejects(go(bad), /period_days must be/, String(bad));
});

test("period_days: the range 1 to 371, a reserved name, and a use without a declaration are refused with a readable message", async () => {
  const tool = calculateTool(withSource(PAGE_DAYS), "expr");
  const ok = (d: unknown) => run(tool, { inputs: { a: "21,837" }, expr: "a * period_days", period_days: d });
  await assert.doesNotReject(ok(1));
  await assert.doesNotReject(ok(371));
  for (const bad of [0, 0.5, 371.0001, 400, -5, "abc", Number.NaN]) await assert.rejects(ok(bad), /period_days must be/, String(bad));
  await assert.rejects(run(tool, { inputs: { period_days: "182" }, expr: "period_days * 2" }), /reserved/);
  await assert.rejects(run(calculateTool(withSource(PAGE_DAYS), "steps"), { inputs: { a: "21,837" }, steps: [{ name: "period_days", expr: "a * 2" }] }), /reserved/);
  await assert.rejects(run(tool, { inputs: { a: "21,837" }, expr: "a * period_days" }), /period_days is not set: pass the days the period covers/);
  await assert.rejects(run(tool, { inputs: { a: "21,837", s: "210,328" }, expr: "dso_ending(s, a, 372)" }), /days must be from 1 to 371/);
  await assert.rejects(run(tool, { inputs: { a: "21,837", s: "210,328" }, expr: "dso_ending(s, a, 0)" }), /days must be from 1 to 371/);
});

test("the pointer to period_days: names that are days (days, days_in_period, num_days) get it; names that only contain the letters (holidays, today, monday) do not", async () => {
  const tool = calculateTool(withSource(PAGE_DAYS), "expr");
  for (const name of ["days", "days_in_period", "num_days", "Days"]) assert.match((await run(tool, { inputs: { [name]: "182.5", ar: "21,837" }, expr: `ar * ${name}` })).content[0].text, /give it as period_days/, name);
  for (const name of ["holidays", "today", "monday", "daysales"]) assert.doesNotMatch((await run(tool, { inputs: { [name]: "182.5", ar: "21,837" }, expr: `ar * ${name}` })).content[0].text, /period_days/, name);
});

test("the day count as an input: an input named like days that is not printed gets a pointer to period_days; other names do not", async () => {
  const tool = calculateTool(withSource(PAGE_DAYS), "expr");
  const a = await run(tool, { inputs: { days_in_period: "182.5", ar: "21,837" }, expr: "ar * days_in_period" });
  assert.match(a.content[0].text, /WARNING: input "days_in_period" = "182\.5" was not found .* give it as period_days/);
  const b = await run(tool, { inputs: { x: "182.5", ar: "21,837" }, expr: "ar * x" });
  assert.match(b.content[0].text, /WARNING: input "x" = "182\.5" was not found/);
  assert.doesNotMatch(b.content[0].text, /period_days/);
});

test("the days note: a hand-written step with 360, 365 or 366 or period_days and no days function; never with one, never for other steps", async () => {
  const tool = calculateTool(withSource(PAGE_DAYS), "expr");
  const note = /NOTE: if this is a days ratio, dso, dio and dpo \(each _ending or _average\) compute it/;
  assert.match((await run(tool, { inputs: { ar: "21,837", s: "210,328" }, expr: "ar / s * 365" })).content[0].text, note);
  assert.match((await run(tool, { inputs: { ar: "21,837", s: "210,328" }, expr: "ar / s * 366" })).content[0].text, note);
  assert.match((await run(tool, { inputs: { ar: "21,837", s: "210,328" }, expr: "ar / s * period_days", period_days: 90 })).content[0].text, note);
  assert.doesNotMatch((await run(tool, { inputs: { ar: "21,837", s: "210,328" }, expr: "dso_ending(s, ar)" })).content[0].text, note);
  assert.doesNotMatch((await run(tool, { inputs: { ar: "21,837", s: "210,328" }, expr: "dso_ending(s, ar, period_days)", period_days: 90 })).content[0].text, note);
  assert.doesNotMatch((await run(tool, { inputs: { ar: "21,837", s: "210,328" }, expr: "ar / s" })).content[0].text, note);
  assert.doesNotMatch((await run(tool, { inputs: { ar: "21,837", s: "210,328" }, expr: "ar / s * 364" })).content[0].text, note); // not a day count by structure
});

test("calcOf carries period_days; an older record without it still reads", async () => {
  const tool = calculateTool(withSource(PAGE_DAYS), "expr");
  const r = await run(tool, { inputs: { ar: "21,837" }, expr: "ar * period_days", period_days: 91.25 });
  assert.equal(calcOf(r).steps[0].periodDays, "91.25");
  assert.equal(calcOf({ details: { inputs: [], steps: [{ name: "a", expr: "1 + 1", value: "2", shown: "2" }] } }).steps[0].periodDays, undefined);
});

// ---- F1: the readable default display in the tool text ----------------------------------------------

test("a plain step without dp is shown readable and without its 12-digit twin; CALC_DISPLAY=exact keeps the old text", async () => {
  const src = withSource("Sales 100 Units 7 Margin 25");
  const call = { inputs: { s: "100", u: "7" }, steps: [{ name: "per_unit", expr: "s / u" }, { name: "quarter", expr: "s / 4" }, { name: "fine", expr: "s / u", dp: 3 }] };
  const r = await run(calculateTool(src), call);
  const text = r.content[0].text;
  assert.match(text, /per_unit = 14\.29 {3}\[s \/ u\]/);
  assert.doesNotMatch(text.split("\n").find((l) => l.startsWith("per_unit"))!, /14\.2857/);
  assert.match(text, /quarter = 25 {3}\[s \/ 4 = 25\]/); // exact already: nothing is hidden
  assert.match(text, /fine = 14\.286 {3}\[s \/ u = 14\.2857142857\]/); // dp given: unchanged
  assert.equal(r.details.steps[0].shown, "14.29");
  assert.match(r.details.steps[0].value, /^14\.285714285714285714/); // the exact value is kept for the audit log
  assert.doesNotMatch(text, /WARNING/);
  const old = await run(calculateTool(src, "steps", { display: "exact" }), call);
  assert.match(old.content[0].text, /per_unit = 14\.2857142857 {3}\[s \/ u = 14\.2857142857\]/);
});

test("a negative default-rounded step is shown readable, its text holds no 12-digit twin and its record keeps the exact value", async () => {
  const r = await run(calculateTool(withSource("Loss 100 Units 7")), { inputs: { s: "(100)", u: "7" }, steps: [{ name: "per_unit", expr: "s / u" }] });
  assert.match(r.content[0].text, /per_unit = -14\.29 {3}\[s \/ u\]/);
  assert.doesNotMatch(r.content[0].text, /14\.2857/);
  assert.match(r.details.steps[0].value, /^-14\.2857142857/);
});

// ---- F2: a number that is not printed on a page read is refused when the call is made --------------------

function readLedger(question = "What is 12% of the cash?"): Ledger {
  const l = new Ledger();
  l.addUser(question);
  const lines = ["Balance sheet", "(in millions)", "As of December 31  |  2022  |  2021", "Cash  |  4,200  |  3,100", "Debt  |  1,500  |  1,200"];
  l.addSource("a.pdf p.3", lines.join("\n"), { file: "a.pdf", page: 3, pageLines: lines, lineOffset: 0 });
  return l;
}
const strict = (l: Ledger) => calculateTool(l, "steps", { refuseUntraced: true });

test("refusal: printed inputs, the question's numbers, constants and earlier results run; an unprinted input or expression number does not", async () => {
  const l = readLedger();
  const ok = await run(strict(l), { inputs: { cash: "4,200", debt: "1,500" }, steps: [{ name: "net", expr: "cash - debt" }, { name: "pct", expr: "net / cash * 100" }] });
  assert.match(ok.content[0].text, /net = 2700/);
  assert.doesNotMatch(ok.content[0].text, /Not calculated/);
  await assert.rejects(run(strict(l), { inputs: { cash: "4,200", extra: "2,700" }, steps: [{ name: "x", expr: "cash - extra" }] }), /Not calculated: extra = 2,700 is not printed on a page you have read/);
  await assert.rejects(run(strict(l), { inputs: { cash: "4,200" }, steps: [{ name: "x", expr: "cash * 0.41" }] }), /the number 0\.41 written in an expression/);
  const q = await run(strict(l), { inputs: { cash: "4,200", rate: "12%" }, steps: [{ name: "x", expr: "cash * rate" }] }); // 12% is in the question
  assert.match(q.content[0].text, /x = 504/);
});

test("refusal: an input the steps do not use is not looked at; an earlier step's shown value is a traced input; days go through period_days", async () => {
  const l = readLedger();
  const unused = await run(strict(l), { inputs: { cash: "4,200", junk: "99,999" }, steps: [{ name: "x", expr: "cash + 1" }] });
  assert.match(unused.content[0].text, /x = 4201/);
  const first = await run(strict(l), { inputs: { cash: "4,200", debt: "1,500" }, steps: [{ name: "ratio", expr: "cash / debt" }] });
  for (const s of calcOf(first).steps) l.addCalc(s.name, s.value, s.shown, s.pct, { call: 1, expr: s.expr, inputs: [{ name: "cash", literal: "4,200" }, { name: "debt", literal: "1,500" }], literals: s.literals, calls: s.calls });
  const next = await run(strict(l), { inputs: { r: "2.8" }, steps: [{ name: "double", expr: "r * 2" }] }); // 2.8 is the shown value of the earlier step
  assert.match(next.content[0].text, /double = 5\.6/);
  await assert.rejects(run(strict(l), { inputs: { cash: "4,200", days: "182" }, steps: [{ name: "x", expr: "cash / days" }] }), /If it is the number of days the period covers, give it as period_days/);
  const withDays = await run(strict(l), { inputs: { cash: "4,200" }, period_days: 182, steps: [{ name: "x", expr: "cash / period_days" }] });
  assert.match(withDays.content[0].text, /x = 23\.08/);
});

test("refusal: a number a search result printed is named with its page; it still does not count as read", async () => {
  const l = readLedger();
  l.addSnippets("a.pdf", "[search \"x\" in a.pdf (9 pages)]\npage 7: Summary\n  Total borrowings were 8,888 at year end.\n[read a page with read_page(path, page)]");
  await assert.rejects(run(strict(l), { inputs: { d: "8,888", cash: "4,200" }, steps: [{ name: "x", expr: "d / cash" }] }), /A search result showed it on a\.pdf page 7: open that page with read_page first/);
  // a new question forgets the pointer (the number is still refused, without a page to name)
  l.addUser("another question");
  await assert.rejects(run(strict(l), { inputs: { d: "8,888", cash: "4,200" }, steps: [{ name: "x", expr: "d / cash" }] }), /If the page that prints it has not been read yet, read it first/);
});

test("without the option the tool only warns, as before", async () => {
  const r = await run(calculateTool(readLedger()), { inputs: { extra: "2,700" }, steps: [{ name: "x", expr: "extra + 1" }] });
  assert.match(r.content[0].text, /WARNING: input "extra"/);
});

test("refusal wording: several numbers are listed with 'are', at most four, then a count of the rest", async () => {
  const l = readLedger();
  const inputs = { a: "11,111", b: "22,222", c: "33,333", d: "44,444", e: "55,555" };
  await assert.rejects(run(strict(l), { inputs, steps: [{ name: "x", expr: "a + b + c + d + e" }] }), (err: Error) => {
    assert.match(err.message, /^Not calculated: a = 11,111; b = 22,222; c = 33,333; d = 44,444; and 1 more are not printed on a page you have read/);
    return true;
  });
  await assert.rejects(run(strict(l), { inputs: { a: "11,111" }, steps: [{ name: "x", expr: "a + 1" }] }), /^Error: Not calculated: a = 11,111 is not printed/); // one number: "is"
});
