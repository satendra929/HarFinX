import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { D, sig12, type Num } from "../src/calc/num.ts";
import { buildFormulas, formulasBanner, formulasListing, loadFormulaFile } from "../src/calc/formulas.ts";
import { FORMULAS_FILE, FORMULA_REPORT, FUNCTION_MAP, FUNCTIONS, nearNames } from "../src/calc/functions.ts";
import { runProgram } from "../src/calc/evaluate.ts";
import { functionNamesText, NAMES_BUDGET } from "../src/tools/calculate.ts";

// The 30 formulas that ship in formulas.json (the 8 primitives are code).
const SHIPPED = [
  "ratio", "pct_change", "cagr", "gross_margin", "operating_margin", "net_margin", "current_ratio", "working_capital",
  "effective_tax_rate", "free_cash_flow", "ebitda_from_operating_income", "quick_ratio", "quick_ratio_ex_inventory", "net_debt",
  "debt_to_equity", "debt_to_ebitda", "interest_coverage_ebit", "dso_ending", "dso_average", "dio_ending", "dio_average",
  "dpo_ending", "dpo_average", "inventory_turnover_ending", "inventory_turnover_average", "cash_conversion_cycle",
  "roa_ending", "roa_average", "roe_ending", "roe_average",
];

const entry = (over: Record<string, unknown> = {}) => ({
  name: "my_ratio", category: "user", params: ["a", "b"], expr: "a / b", definition: "a divided by b, as a ratio", ...over,
});
const build = (...entries: unknown[]) => buildFormulas(entries);
const reasonOf = (...entries: unknown[]) => build(...entries).skipped.map((s) => s.reason).join(" | ");
const evaluate = (spec: { run: (a: Num[]) => Num }, ...args: string[]) => sig12(spec.run(args.map((a) => new D(a))));

test("the shipped file: every one of the 30 formulas loads, each has at least two vectors, and the vectors hold", () => {
  const raw = JSON.parse(fs.readFileSync(FORMULAS_FILE, "utf8"));
  assert.equal(raw.version, 1);
  const built = buildFormulas(raw.formulas, { ignoreActive: true }); // a formula the owner switched off is still checked
  assert.deepEqual(built.skipped, []);
  const byName = new Map(built.specs.map((s) => [s.name, s]));
  for (const n of SHIPPED) {
    const s = byName.get(n);
    assert.ok(s, `${n} is missing from formulas.json`);
    assert.ok(s.vectors.length >= 2, `${n}: needs at least 2 vectors`);
    assert.ok(s.expr && s.definition.length >= 8, `${n}: expr and definition`);
  }
  assert.equal(FUNCTIONS.filter((f) => f.category === "core").length, 8); // the primitives stay in code
});

test("the loaded set: 38 functions, in the file's order after the primitives, with a report of what loaded", () => {
  assert.equal(FORMULA_REPORT.skipped.length, 0, "an entry in formulas.json was skipped: " + JSON.stringify(FORMULA_REPORT.skipped));
  for (const n of SHIPPED) assert.ok(FORMULA_REPORT.active.includes(n) || FORMULA_REPORT.inactive.includes(n), n);
  assert.match(FORMULA_REPORT.sha256, /^[0-9a-f]{64}$/);
  assert.equal(FORMULA_REPORT.version, 1);
  assert.equal(FUNCTIONS[0].name, "sum");
  assert.equal(FUNCTIONS[8].name, "ratio");
});

test("a signature is derived from the parameters: optional ones read [, name]; argument counts follow the defaults", () => {
  const dso = buildFormulas(JSON.parse(fs.readFileSync(FORMULAS_FILE, "utf8")).formulas, { ignoreActive: true }).specs.find((s) => s.name === "dso_average")!;
  assert.equal(dso.sig, "dso_average(revenue, receivables_begin, receivables_end[, days])");
  assert.equal([dso.minArgs, dso.maxArgs].join("-"), "3-4");
  assert.equal(dso.defaultsNote, "days defaults to 365");
  assert.equal(dso.hasDays, true);
});

test("a formula entry is checked: each reason names the problem, and the other entries still load", () => {
  assert.match(reasonOf(entry({ colour: "red" })), /unknown key "colour"/);
  assert.match(reasonOf(entry({ name: "My-Ratio" })), /name must be/);
  assert.match(reasonOf(entry({ name: "sum" })), /primitive and cannot be redefined/);
  assert.match(reasonOf(entry({ category: "weird" })), /category must be one of/);
  assert.match(reasonOf(entry({ params: [] })), /1 to 8 names/);
  assert.match(reasonOf(entry({ params: ["a", "a"] })), /must be different/);
  assert.match(reasonOf(entry({ params: ["a", "period_days"], expr: "a / period_days" })), /not period_days/);
  assert.match(reasonOf(entry({ expr: "a / c" })), /"c" is not a parameter/);
  assert.match(reasonOf(entry({ expr: "a" })), /parameter "b" is not used in expr/);
  assert.match(reasonOf(entry({ expr: "ratio(a, b)" })), /"ratio" is not a primitive/);
  assert.match(reasonOf(entry({ expr: "abs(a, b)" })), /abs\(x\) takes 1 argument/);
  assert.match(reasonOf(entry({ expr: "a /" })), /unexpectedly|unexpected/);
  assert.match(reasonOf(entry({ definition: "short" })), /definition must be text/);
  assert.match(reasonOf(entry({ active: "yes" })), /active must be true or false/);
  assert.match(reasonOf(entry({ positive: ["c"] })), /"c" is not a parameter/);
  assert.match(reasonOf(entry({ defaults: { a: "1" } })), /only the last parameters may have defaults/);
  assert.match(reasonOf(entry({ defaults: { b: "x" } })), /not a number/);
  assert.match(reasonOf(entry({ params: ["a", "days"], expr: "a * days", defaults: { days: "400" } })), /default for days must be from 1 to 371/);
  assert.match(reasonOf(entry({ vectors: [{ args: ["1", "2"], expect: "0.4" }] })), /vector 1 \(1, 2\): expected 0.4, got 0.5/);
  assert.match(reasonOf(entry({ vectors: [{ args: ["1"], expect: "1" }] })), /takes 2 arguments, got 1/);
  assert.match(reasonOf(entry({ vectors: [{ args: ["1", "0"], expect: "1" }] })), /division by zero/);
  const mixed = build(entry({ name: "bad one" }), entry({ name: "good_one" }));
  assert.deepEqual(mixed.specs.map((s) => s.name), ["good_one"]);
  assert.equal(mixed.skipped[0].name, "bad one");
  assert.deepEqual(buildFormulas({ not: "a list" }).skipped.map((s) => s.name), ["(file)"]);
});

test("a name used by two entries skips both: no file order decides", () => {
  const r = build(entry(), entry({ expr: "b / a" }), entry({ name: "other" }));
  assert.deepEqual(r.specs.map((s) => s.name), ["other"]);
  assert.equal(r.skipped.length, 2);
});

test("active:false leaves a formula out; the tests can still see it", () => {
  const off = [entry({ active: false }), entry({ name: "stays_on" })];
  const r = buildFormulas(off);
  assert.deepEqual(r.specs.map((s) => s.name), ["stays_on"]);
  assert.deepEqual(r.inactive, ["my_ratio"]);
  assert.deepEqual(buildFormulas(off, { ignoreActive: true }).specs.map((s) => s.name), ["my_ratio", "stays_on"]);
});

test("a formula runs in its own scope with exact decimals; division by zero is the evaluator's error; a default fills an omitted argument", () => {
  const [s] = build(entry({ params: ["a", "b", "days"], defaults: { days: "365" }, expr: "a / b * days", vectors: [{ args: ["1", "365"], expect: "1" }, { args: ["1", "730", "90"], expect: "0.123287671233" }] })).specs;
  assert.equal(evaluate(s, "1", "365"), "1");
  assert.equal(evaluate(s, "1", "730", "90"), "0.123287671233");
  assert.throws(() => evaluate(s, "1", "0"), /my_ratio: division by zero/);
  assert.throws(() => evaluate(s, "1", "2", "0"), /my_ratio: days must be from 1 to 371/);
  assert.throws(() => evaluate(s, "1", "2", "372"), /days must be from 1 to 371/);
  assert.equal(evaluate(s, "1", "2", "371"), "185.5");
});

test("the positive list: a parameter or an expression over the parameters must be greater than zero, checked before the formula", () => {
  const [s] = build(entry({ params: ["a", "b", "c"], expr: "a / ((b + c) / 2)", positive: ["avg(b, c)"] })).specs;
  assert.equal(evaluate(s, "10", "0", "4"), "5"); // a zero opening balance with a positive average is valid
  assert.throws(() => evaluate(s, "10", "-4", "4"), /my_ratio: avg\(b, c\) must be greater than zero/);
  const [t] = build(entry({ positive: ["b"] })).specs;
  assert.throws(() => evaluate(t, "1", "-2"), /my_ratio: b must be greater than zero/);
  assert.throws(() => evaluate(t, "1", "0"), /b must be greater than zero/);
});

test("the shipped guards are unchanged where it matters: negative equity, a zero opening balance, cagr inputs", () => {
  const run = (expr: string) => runProgram({}, [{ name: "r", expr }]).steps[0].full;
  assert.throws(() => run("debt_to_equity(5, -10)"), /total_equity must be greater than zero/);
  assert.throws(() => run("roe_ending(5, 0)"), /total_equity must be greater than zero/);
  assert.throws(() => run("debt_to_ebitda(5, -1)"), /ebitda must be greater than zero/);
  assert.throws(() => run("cagr(-100, -121, 2)"), /begin must be greater than zero/);
  assert.throws(() => run("cagr(100, 121, -2)"), /years must be greater than zero/);
  assert.equal(run("roa_average(5, 0, 10)"), "1");
  assert.throws(() => run("roa_average(5, -2, 2)"), /greater than zero/);
  assert.throws(() => run("inventory_turnover_ending(5, 0)"), /inventory must be greater than zero/);
  assert.equal(run("dio_ending(365, 0)"), "0"); // inventory is only a numerator here: no guard on it
  assert.throws(() => run("dso_ending(100, 5, 0)"), /days must be from 1 to 371/);
  assert.throws(() => run("ratio(1, 0)"), /division by zero/);
});

test("the day-count functions and the near-miss hint come from the loaded set", () => {
  assert.deepEqual(nearNames("dso"), ["dso_ending", "dso_average"]);
  assert.ok(FUNCTION_MAP.get("dio_average")?.hasDays);
  assert.ok(!FUNCTION_MAP.get("cash_conversion_cycle")?.hasDays);
});

test("the tool description lists a stem only when both variants exist; a lone variant keeps its own name; past the budget the rest is left to help", () => {
  assert.equal(functionNamesText(["sum", "dso_ending", "dso_average", "roa_ending"], 500), "sum, roa_ending; and dso, each as NAME_ending or NAME_average");
  assert.equal(functionNamesText(["a_ratio", "b_ratio"], 500), "a_ratio, b_ratio");
  const long = Array.from({ length: 30 }, (_, i) => `formula_number_${i}`);
  const text = functionNamesText(long, 120);
  assert.ok(text.length <= 120, text);
  assert.match(text, /, and \d+ more \(ask help\)$/);
  assert.ok(text.startsWith("formula_number_0, formula_number_1"));
});

test("the description stays inside its budget however many formulas the owner adds: the shipped names fit with room to spare, the worst case stays under 2,500 characters in all", () => {
  const shipped = functionNamesText(FUNCTIONS.map((f) => f.name), NAMES_BUDGET);
  assert.ok(!/more \(ask help\)/.test(shipped), "the shipped names must all be listed");
  const worst = functionNamesText([...FUNCTIONS.map((f) => f.name), ...Array.from({ length: 80 }, (_, i) => `user_formula_with_a_long_name_${i}`)], NAMES_BUDGET);
  assert.ok(worst.length <= NAMES_BUDGET, `${worst.length}`);
  assert.match(worst, /more \(ask help\)/);
  // 2,268 characters with the shipped list (description 1,215 + schema 1,053); the shipped cap test keeps that below 2,300.
  assert.ok(2268 - shipped.length + NAMES_BUDGET < 2500);
});

test("the file is read once: a BOM is ignored, a bad or misshapen file stops the start with a clear message, the version and hash are the file's", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "formulas-test-"));
  try {
    const good = `﻿${JSON.stringify({ version: 2, formulas: [entry()] })}`;
    fs.writeFileSync(`${dir}/f.json`, good);
    const loaded = loadFormulaFile(`${dir}/f.json`);
    assert.deepEqual(loaded.report.active, ["my_ratio"]);
    assert.equal(loaded.report.version, 2);
    assert.match(loaded.report.sha256, /^[0-9a-f]{64}$/);
    fs.writeFileSync(`${dir}/bad.json`, "{ not json");
    assert.throws(() => loadFormulaFile(`${dir}/bad.json`), /not valid JSON/);
    assert.throws(() => loadFormulaFile(`${dir}/missing.json`), /cannot read the formulas file/);
    const shapes: [unknown, RegExp][] = [
      [[entry()], /wrong shape: it must be \{"version": 1/], // the bare list of the first build
      [{ formulas: [entry()] }, /"version" must be a whole number from 1/],
      [{ version: "1", formulas: [] }, /"version" must be a whole number from 1/],
      [{ version: 0, formulas: [] }, /"version" must be a whole number from 1/],
      [{ version: 1.5, formulas: [] }, /"version" must be a whole number from 1/],
      [{ version: 1 }, /"formulas" must be a list/],
      [{ version: 1, formulas: [], extra: true }, /unknown key "extra"/],
    ];
    for (const [i, [content, want]] of shapes.entries()) {
      fs.writeFileSync(`${dir}/s${i}.json`, JSON.stringify(content));
      assert.throws(() => loadFormulaFile(`${dir}/s${i}.json`), want);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the start-up line says what was left out, and is silent when nothing was", () => {
  const base = { file: "f", version: 1, sha256: "x", active: ["a"], inactive: [], skipped: [] };
  assert.equal(formulasBanner(base), undefined);
  assert.match(formulasBanner({ ...base, inactive: ["dso_ending"] })!, /switched off: dso_ending/);
  assert.match(formulasBanner({ ...base, skipped: [{ name: "x1", reason: "bad" }] })!, /1 entry skipped \(x1: bad\)/);
});

test("/formulas: no topic lists every function by category with its expression; a name shows one in full; a switched-off or skipped name says why", () => {
  const all = formulasListing(FUNCTIONS, FORMULA_REPORT);
  assert.match(all[0], /^38 functions: 8 in code, 30 from formulas\.json \(version 1; /);
  assert.ok(all.includes("core (in code)"));
  assert.ok(all.includes("  dso_ending(revenue, receivables[, days]) = receivables / revenue * days; days defaults to 365"));
  assert.ok(all.includes("  sum(a, b, ...) = a + b + ..."));
  assert.match(all[all.length - 1], /\/formulas <name> shows one in full/);
  const one = formulasListing(FUNCTIONS, FORMULA_REPORT, " Roa_Average ").join("\n");
  assert.match(one, /roa_average\(net_income, total_assets_begin, total_assets_end\)/);
  assert.ok(one.includes("= net_income / ((total_assets_begin + total_assets_end) / 2)"));
  assert.ok(one.includes("must be greater than zero: avg(total_assets_begin, total_assets_end)"));
  assert.match(one, /returns; from formulas\.json; 3 test vectors/);
  assert.match(formulasListing(FUNCTIONS, FORMULA_REPORT, "dso_ending").join("\n"), /days defaults to 365[\s\S]*days must be from 1 to 371/);
  assert.match(formulasListing(FUNCTIONS, FORMULA_REPORT, "sum").join("\n"), /in code/);
  const report = { ...FORMULA_REPORT, inactive: ["off_one"], skipped: [{ name: "bad_one", reason: "name must be" }] };
  assert.match(formulasListing(FUNCTIONS, report).join("\n"), /switched off: off_one[\s\S]*skipped: bad_one: name must be/);
  assert.match(formulasListing(FUNCTIONS, report, "off_one")[0], /switched off/);
  assert.match(formulasListing(FUNCTIONS, report, "bad_one")[0], /skipped when formulas\.json was read: name must be/);
  assert.match(formulasListing(FUNCTIONS, report, "nope")[0], /No formula named "nope"/);
});
