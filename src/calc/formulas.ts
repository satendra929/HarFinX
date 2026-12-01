// formulas.json: every calculator function except the 8 code primitives. One entry is a name, its parameters, an
// expression in the calculator's own expression language, and optional checks and test vectors. The file is read once
// at startup. A bad entry is skipped with a reason; inactive entries are left out. A formula may call only the
// primitives, and its expression is shown in full in the references, so a constant written in it is never hidden.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { CalcError, D, checkFinite, sig12, type Num } from "./num.ts";
import { namesOf, parse, type Node } from "./parse.ts";
import { PERIOD_DAYS_MAX, PERIOD_DAYS_MIN, power, PRIMITIVES, type FnSpec, type Vector } from "./primitives.ts";

const KEYS = new Set(["name", "category", "params", "defaults", "expr", "positive", "definition", "active", "vectors"]);
export const FORMULA_CATEGORIES = ["growth", "profit", "liquidity", "leverage", "efficiency", "returns", "user"];
const NAME = /^[a-z][a-z0-9_]{1,39}$/;
const PARAM = /^[a-z][a-z0-9_]{0,39}$/;
const PRIMITIVE_MAP: ReadonlyMap<string, FnSpec> = new Map(PRIMITIVES.map((f) => [f.name, f]));

export interface SkippedFormula {
  name: string;
  reason: string;
}
export interface FormulaReport {
  file: string;
  /** The file's "version": the release of the shipped formulas it started from (a later release that changes them is merged by hand). */
  version: number;
  sha256: string;
  /** Names of the formulas now active (from the file). */
  active: string[];
  /** Names switched off with "active": false. */
  inactive: string[];
  skipped: SkippedFormula[];
}
export interface BuiltFormulas {
  specs: FnSpec[];
  inactive: string[];
  skipped: SkippedFormula[];
}

const fail = (msg: string): never => {
  throw new CalcError(msg);
};

/** A formula's tree, evaluated with its own scope (its parameters only) and the primitives. */
function evalTree(n: Node, env: ReadonlyMap<string, Num>, fn: string): Num {
  switch (n.t) {
    case "num":
      return new D(n.v);
    case "name":
      return env.get(n.name) ?? fail(`${fn}: unknown name "${n.name}"`);
    case "neg":
      return evalTree(n.x, env, fn).neg();
    case "bin": {
      const l = evalTree(n.l, env, fn);
      const r = evalTree(n.r, env, fn);
      if (n.op === "+") return checkFinite(l.plus(r), fn);
      if (n.op === "-") return checkFinite(l.minus(r), fn);
      if (n.op === "*") return checkFinite(l.times(r), fn);
      if (n.op === "/") {
        if (r.isZero()) throw new CalcError(`${fn}: division by zero`);
        return checkFinite(l.div(r), fn);
      }
      return power(l, r);
    }
    case "call": {
      const p = PRIMITIVE_MAP.get(n.name) ?? fail(`${fn}: unknown function "${n.name}"`);
      return checkFinite(p.run(n.args.map((a) => evalTree(a, env, fn))), `${fn}: ${n.name}`);
    }
  }
}

/** Parse an expression of a formula and check that it uses only the parameters and calls only primitives with the right argument count. */
function checkTree(src: unknown, what: string, params: string[]): Node {
  if (typeof src !== "string") return fail(`${what} must be a string`);
  const tree = parse(src);
  const calls: Node[] = [];
  const walk = (n: Node): void => {
    if (n.t === "call") {
      calls.push(n);
      n.args.forEach(walk);
    } else if (n.t === "neg") walk(n.x);
    else if (n.t === "bin") {
      walk(n.l);
      walk(n.r);
    }
  };
  walk(tree);
  for (const c of calls) {
    if (c.t !== "call") continue;
    const p = PRIMITIVE_MAP.get(c.name);
    if (!p) fail(`${what}: "${c.name}" is not a primitive (a formula may call only ${[...PRIMITIVE_MAP.keys()].join(", ")})`);
    else if (c.args.length < p.minArgs || c.args.length > p.maxArgs) fail(`${what}: ${p.sig} takes ${p.minArgs === p.maxArgs ? p.minArgs : `${p.minArgs} to ${p.maxArgs}`} argument(s), got ${c.args.length}`);
  }
  for (const n of namesOf(tree)) if (!params.includes(n)) fail(`${what}: "${n}" is not a parameter`);
  return tree;
}

function compile(raw: unknown): { spec: FnSpec; active: boolean } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return fail("an entry must be an object");
  const e = raw as Record<string, unknown>;
  for (const k of Object.keys(e)) if (!KEYS.has(k)) fail(`unknown key "${k}"`);
  const name = e.name;
  if (typeof name !== "string" || !NAME.test(name)) return fail("name must be lower case letters, digits and _, starting with a letter (2 to 40 characters)");
  if (PRIMITIVE_MAP.has(name)) fail(`"${name}" is a primitive and cannot be redefined`);
  if (typeof e.category !== "string" || !FORMULA_CATEGORIES.includes(e.category)) fail(`category must be one of ${FORMULA_CATEGORIES.join(", ")}`);
  if (!Array.isArray(e.params) || e.params.length < 1 || e.params.length > 8) fail("params must be a list of 1 to 8 names");
  const params = e.params as unknown[];
  for (const p of params) if (typeof p !== "string" || !PARAM.test(p) || p === "period_days") fail(`parameter ${JSON.stringify(p)} must be lower case letters, digits and _ (and not period_days)`);
  const names = params as string[];
  if (new Set(names).size !== names.length) fail("parameter names must be different");

  const defaults = new Map<string, Num>();
  const defaultsNote: string[] = [];
  if (e.defaults !== undefined) {
    if (e.defaults === null || typeof e.defaults !== "object" || Array.isArray(e.defaults)) fail("defaults must be an object");
    for (const [k, v] of Object.entries(e.defaults as Record<string, unknown>)) {
      if (!names.includes(k)) fail(`default for "${k}": not a parameter`);
      if (typeof v !== "string") fail(`default for "${k}" must be a string`);
      let d: Num;
      try {
        d = new D(v as string);
      } catch {
        return fail(`default for "${k}" is not a number`);
      }
      if (!d.isFinite()) fail(`default for "${k}" is not a finite number`);
      if (k === "days" && (d.lt(PERIOD_DAYS_MIN) || d.gt(PERIOD_DAYS_MAX))) fail(`default for days must be from ${PERIOD_DAYS_MIN} to ${PERIOD_DAYS_MAX}`);
      defaults.set(k, d);
      defaultsNote.push(`${k} defaults to ${v}`);
    }
    const firstOptional = names.findIndex((p) => defaults.has(p));
    if (firstOptional >= 0 && names.slice(firstOptional).some((p) => !defaults.has(p))) fail("only the last parameters may have defaults");
  }
  const required = names.filter((p) => !defaults.has(p));
  if (required.length === 0) fail("at least one parameter must be required");

  const exprTree = checkTree(e.expr, "expr", names);
  const used = new Set(namesOf(exprTree));
  for (const p of names) if (!used.has(p)) fail(`parameter "${p}" is not used in expr`);

  const positive: { text: string; tree: Node }[] = [];
  if (e.positive !== undefined) {
    if (!Array.isArray(e.positive) || e.positive.length > 6) fail("positive must be a list of at most 6 items");
    for (const item of e.positive as unknown[]) positive.push({ text: String(item), tree: checkTree(item, `positive ${JSON.stringify(item)}`, names) });
  }
  if (typeof e.definition !== "string" || e.definition.length < 8 || e.definition.length > 400) fail("definition must be text of 8 to 400 characters");
  if (e.active !== undefined && typeof e.active !== "boolean") fail("active must be true or false");

  const daysIndex = names.indexOf("days");
  const sig = `${name}(${required.join(", ")}${names.filter((p) => defaults.has(p)).map((p) => `[, ${p}]`).join("")})`;
  const run = (a: Num[]): Num => {
    const env = new Map<string, Num>();
    names.forEach((p, i) => env.set(p, i < a.length ? a[i] : defaults.get(p)!));
    for (const p of positive) if (evalTree(p.tree, env, name).lte(0)) throw new CalcError(`${name}: ${p.text} must be greater than zero`);
    if (daysIndex >= 0 && a.length > daysIndex && (a[daysIndex].lt(PERIOD_DAYS_MIN) || a[daysIndex].gt(PERIOD_DAYS_MAX))) {
      throw new CalcError(`${name}: days must be from ${PERIOD_DAYS_MIN} to ${PERIOD_DAYS_MAX} (365 is a full year; ${PERIOD_DAYS_MAX} allows a 53-week year); pass period_days`);
    }
    return evalTree(exprTree, env, name);
  };
  const spec: FnSpec = {
    name, category: e.category as string, sig, definition: e.definition as string, minArgs: required.length, maxArgs: names.length, run, vectors: [],
    expr: e.expr as string, ...(positive.length ? { positive: positive.map((p) => p.text) } : {}), ...(defaultsNote.length ? { defaultsNote: defaultsNote.join("; ") } : {}), ...(daysIndex >= 0 ? { hasDays: true } : {}),
  };

  if (e.vectors !== undefined) {
    if (!Array.isArray(e.vectors) || e.vectors.length > 12) fail("vectors must be a list of at most 12 items");
    const vectors: Vector[] = [];
    for (const [i, v] of (e.vectors as unknown[]).entries()) {
      const x = v as { args?: unknown; expect?: unknown };
      if (!x || !Array.isArray(x.args) || x.args.some((s) => typeof s !== "string") || typeof x.expect !== "string") fail(`vector ${i + 1} must be {"args": [strings], "expect": string}`);
      const args = x.args as string[];
      if (args.length < spec.minArgs || args.length > spec.maxArgs) fail(`vector ${i + 1}: ${sig} takes ${spec.minArgs === spec.maxArgs ? spec.minArgs : `${spec.minArgs} to ${spec.maxArgs}`} arguments, got ${args.length}`);
      let got: string;
      try {
        got = sig12(spec.run(args.map((s) => new D(s))));
      } catch (err) {
        return fail(`vector ${i + 1} (${args.join(", ")}): ${err instanceof Error ? err.message : String(err)}`);
      }
      if (got !== x.expect) fail(`vector ${i + 1} (${args.join(", ")}): expected ${x.expect}, got ${got}`);
      vectors.push({ args, expect: x.expect as string });
    }
    spec.vectors = vectors;
  }
  return { spec, active: e.active !== false };
}

/**
 * Check and compile the entries. A bad entry is skipped with a reason (a name used twice skips both); an entry with
 * "active": false is left out (`ignoreActive` keeps it: the tests check every shipped formula whatever the owner switched off).
 */
export function buildFormulas(raw: unknown, opts: { ignoreActive?: boolean } = {}): BuiltFormulas {
  const skipped: SkippedFormula[] = [];
  if (!Array.isArray(raw)) return { specs: [], inactive: [], skipped: [{ name: "(file)", reason: "the file must hold a list of entries" }] };
  const count = new Map<string, number>();
  for (const r of raw) {
    const n = (r as { name?: unknown } | null)?.name;
    if (typeof n === "string") count.set(n, (count.get(n) ?? 0) + 1);
  }
  const specs: FnSpec[] = [];
  const inactive: string[] = [];
  for (const [i, r] of raw.entries()) {
    const label = typeof (r as { name?: unknown } | null)?.name === "string" ? (r as { name: string }).name : `(entry ${i + 1})`;
    try {
      if ((count.get(label) ?? 0) > 1) fail("the name is used by more than one entry");
      const { spec, active } = compile(r);
      if (!active && !opts.ignoreActive) inactive.push(spec.name);
      else specs.push(spec);
    } catch (e) {
      if (!(e instanceof CalcError)) throw e;
      skipped.push({ name: label, reason: e.message });
    }
  }
  return { specs, inactive, skipped };
}

/** The start-up line about the file: nothing when every entry loaded and none is switched off, otherwise what was left out and why. */
export function formulasBanner(r: FormulaReport): string | undefined {
  const parts: string[] = [];
  if (r.skipped.length) parts.push(`${r.skipped.length} entr${r.skipped.length === 1 ? "y" : "ies"} skipped (${r.skipped.slice(0, 4).map((s) => `${s.name}: ${s.reason}`).join("; ")}${r.skipped.length > 4 ? `; and ${r.skipped.length - 4} more` : ""})`);
  if (r.inactive.length) parts.push(`switched off: ${r.inactive.join(", ")}`);
  return parts.length ? `Formulas (formulas.json): ${parts.join("; ")}` : undefined;
}

/**
 * What `/formulas` prints. No topic: every function by category with its expression, then the entries switched off and
 * those skipped. A function name: that one in full (expression, defaults, checks, definition, test vectors).
 */
export function formulasListing(fns: readonly FnSpec[], report: FormulaReport, topic?: string): string[] {
  const t = topic?.trim().toLowerCase();
  if (t) {
    const f = fns.find((x) => x.name === t);
    if (f) {
      const lines = [f.sig];
      lines.push(f.expr !== undefined ? `  = ${f.expr}` : `  ${f.definition}`);
      if (f.defaultsNote) lines.push(`  ${f.defaultsNote}`);
      if (f.positive?.length) lines.push(`  must be greater than zero: ${f.positive.join(", ")}`);
      if (f.hasDays) lines.push("  days must be from 1 to 371 (a 53-week year); period_days sets it");
      if (f.expr !== undefined) lines.push(`  ${f.definition}`);
      lines.push(`  ${f.category}; ${f.expr !== undefined ? "from formulas.json" : "in code"}; ${f.vectors.length} test vector${f.vectors.length === 1 ? "" : "s"}`);
      return lines;
    }
    if (report.inactive.includes(t)) return [`${t} is switched off in formulas.json ("active": false).`];
    const bad = report.skipped.find((s) => s.name === t);
    if (bad) return [`${t} was skipped when formulas.json was read: ${bad.reason}`];
    return [`No formula named "${topic?.trim()}". /formulas lists them.`];
  }
  const lines = [`${fns.length} functions: ${fns.filter((f) => f.expr === undefined).length} in code, ${fns.filter((f) => f.expr !== undefined).length} from formulas.json (version ${report.version}; ${report.inactive.length} switched off, ${report.skipped.length} skipped)`];
  for (const cat of [...new Set(fns.map((f) => f.category))]) {
    lines.push(`${cat}${cat === "core" ? " (in code)" : ""}`);
    for (const f of fns.filter((x) => x.category === cat)) lines.push(`  ${f.sig} = ${f.expr ?? f.definition}${f.defaultsNote ? `; ${f.defaultsNote}` : ""}`);
  }
  if (report.inactive.length) lines.push(`switched off: ${report.inactive.join(", ")}`);
  for (const s of report.skipped) lines.push(`skipped: ${s.name}: ${s.reason}`);
  lines.push("/formulas <name> shows one in full. Add an entry or set \"active\": false in formulas.json, then restart.");
  return lines;
}

/** The file is {"version": <whole number from 1>, "formulas": [entries]} and nothing else; anything else is a message for the start-up error. */
function unwrap(raw: unknown): { version: number; entries: unknown[] } | string {
  const shape = 'it must be {"version": 1, "formulas": [ ... ]}';
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return shape;
  const o = raw as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => k !== "version" && k !== "formulas");
  if (extra.length) return `unknown key "${extra[0]}": ${shape}`;
  if (!Number.isInteger(o.version) || (o.version as number) < 1) return `"version" must be a whole number from 1: ${shape}`;
  if (!Array.isArray(o.formulas)) return `"formulas" must be a list: ${shape}`;
  return { version: o.version as number, entries: o.formulas };
}

/** Read formulas.json (a UTF-8 BOM is ignored). A missing, unreadable or misshapen file stops the start: the calculator would have no finance functions. */
export function loadFormulaFile(file: string): BuiltFormulas & { report: FormulaReport } {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch (e) {
    throw new Error(`cannot read the formulas file ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`the formulas file ${file} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const wrapped = unwrap(raw);
  if (typeof wrapped === "string") throw new Error(`the formulas file ${file} has the wrong shape: ${wrapped}`);
  const built = buildFormulas(wrapped.entries);
  const report: FormulaReport = { file, version: wrapped.version, sha256:createHash("sha256").update(text).digest("hex"), active: built.specs.map((s) => s.name), inactive: built.inactive, skipped: built.skipped };
  return { ...built, report };
}
