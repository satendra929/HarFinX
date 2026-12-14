// Citing the figures of an answer: a quote points to the row it was printed on, a calculation to its formula, its printed
// operands and the rows they were read from. The harness decides this from what the model was shown and what the
// calculator returned; the model is not involved. Pure: no I/O.
//
// A figure is exactly one of: exempt (a year, list number, constant, name), from the question, a quote, a calculation, or
// uncited (it could not be traced: it gets no mark). "Cited" means traceable to a printed number, not correct: the
// row, the period and the definition are still the reader's to check.
import { extractNumbers, isNonFigure, normalise, type CalcRec, type Ledger, type NumToken } from "./provenance.ts";
import { PERIOD_DAYS } from "./calc/evaluate.ts";
import { D } from "./calc/num.ts";
import { FUNCTION_MAP } from "./calc/functions.ts";
import { namesOf, parse, printNode, substitute, timesHundred, type Node } from "./calc/parse.ts";
import { buildSources, CLOSING_LINE, DEFAULT_SOURCE_LIMITS, formatEntryLines, looksLikeName, placeKey, placesOf, sourcesForAudit, type FormatOptions, type Located, type SourcesResult } from "./sources.ts";
import { oneLine } from "./feedback.ts";
import { tokenize } from "./documents/search.ts";
import { nearestHeader } from "./documents/pages.ts";
import type { Decision } from "./refs.ts";
import type { ReferenceItem } from "./events.ts";

/** "param": the days the period covers (period_days), a convention declared on the call: shown as an assumption, never a printed figure. */
export type OperandHow = "page" | "question" | "calc" | "constant" | "param";
export interface Operand {
  name: string;
  literal: string;
  how: OperandHow;
  rec?: Located;
  step?: CalcRec;
}

export type Cited =
  | { kind: "exempt" }
  | { kind: "question" }
  | { kind: "quote"; recs: Located[]; keys: string[]; /** The figure also equalled a calculation's shown text that could not be traced; why (audit only). */ afterFailedStep?: string }
  | { kind: "calc"; step: CalcRec; operands: Operand[]; keys: string[] }
  | { kind: "uncited"; reason: string };

export const calcKey = (s: CalcRec): string => `calc:${s.meta?.call ?? 0}:${s.name}`;

const MAX_DEPTH = 3;

// ---- which step produced a figure --------------------------------------------------------------------

/**
 * A figure equals a step's shown text: same digits, a percent only for a percent (or an expression that multiplies by 100),
 * and no more decimals than the shown text has. Fewer decimals are the same value only when the shown text's extra decimals
 * are zeros ("98,310" for a shown "98310.00": `canon` has no trailing fraction zeros), never a rounding of it.
 */
function shownEquals(t: NumToken, step: CalcRec): boolean {
  const s = extractNumbers(normalise(step.shown))[0];
  if (!s || t.canon !== s.canon || t.decimals > s.decimals) return false;
  if (t.percent === s.percent) return true;
  if (!t.percent || s.percent) return false; // a plain number is never a percent figure's twin ("11.3" for "11.3%")
  try {
    return step.meta !== undefined && timesHundred(parse(step.meta.expr)); // "11.3%" for a plain 11.3 that the expression itself multiplied by 100
  } catch {
    return false;
  }
}

/**
 * The step a figure of the answer quotes: the last whose shown text equals it. By default only a calculation of the question
 * being answered counts; `"earlier"` looks at the calculations of the earlier questions of the chat only. A short shown value
 * can equal digits that are printed on a page, and an old calculation must not take such a figure over.
 */
export function stepFor(t: NumToken, ledger: Ledger, scope: "current" | "earlier" = "current"): CalcRec | undefined {
  const found = ledger.calcRecs.filter((c) => (c.q === ledger.question) === (scope === "current") && shownEquals(t, c));
  return found[found.length - 1];
}

// ---- which row, when a value is printed on several ---------------------------------------------------

/** The words around a figure: the sentence it is in, and the question (tried second, when the sentence names nothing). */
export interface CiteContext {
  sentence?: string;
  question?: string;
}

const YEAR = /\b(?:19|20)\d\d\b/g;
const labelOf = (row: string): string => (/[A-Za-z]{2}/.test(row.split("|")[0]) ? row.split("|")[0] : row);

function rowScore(rec: Located, hint: string): number {
  const words = new Set(tokenize(hint));
  let score = tokenize(labelOf(rec.where.row)).filter((w) => words.has(w)).length;
  const years = hint.match(YEAR) ?? [];
  for (const y of new Set(years)) if (rec.where.row.includes(y)) score++;
  return score;
}

/**
 * The rows a figure is most likely cited to: those whose label (and year) share the most with the words around it, at
 * most two distinct rows; when no row shares anything with the first hint, the next hint is tried; when nothing
 * discriminates, every row stays (the closing line tells the reader to check the row).
 */
export function narrowRecs(recs: readonly Located[], hints: readonly (string | undefined)[]): Located[] {
  const distinct = new Set(recs.map((r) => `${placeKey(r.where)}|${r.where.row}`));
  if (distinct.size <= 1) return [...recs];
  for (const hint of hints) {
    if (!hint) continue;
    const scored = recs.map((r) => ({ r, s: rowScore(r, hint) }));
    const best = Math.max(...scored.map((x) => x.s));
    if (best <= 0) continue;
    const top = scored.filter((x) => x.s === best).map((x) => x.r);
    const rows: string[] = [];
    return top.filter((r) => {
      const k = `${placeKey(r.where)}|${r.where.row}`;
      if (!rows.includes(k)) rows.push(k);
      return rows.indexOf(k) < 2;
    });
  }
  return [...recs];
}

// ---- the page's unit against the figure's scale word ---------------------------------------------------

const SCALE_WORDS: [RegExp, string][] = [
  [/\bthousands?\b/i, "thousand"],
  [/\bmillions?\b/i, "million"],
  [/\bbillions?\b/i, "billion"],
];

/** The one scale a units line states ("(in millions, except per share)"): nothing when it names none or several. */
export function unitScale(units: string | undefined): string | undefined {
  if (!units) return undefined;
  const found = SCALE_WORDS.filter(([re]) => re.test(units)).map(([, w]) => w);
  return found.length === 1 ? found[0] : undefined;
}

/** Whether the page row's unit contradicts the scale word the answer wrote: only table rows, only one stated scale, and not when the source figure has its own scale word. */
function scaleConflict(t: NumToken, rec: Located): boolean {
  if (!t.scale || rec.scale || !rec.where.row.includes("|") || !rec.where.pageLines || rec.where.lineNo === undefined) return false;
  const page = unitScale(nearestHeader(rec.where.pageLines, rec.where.lineNo).units);
  return page !== undefined && page !== t.scale;
}

// ---- operands -----------------------------------------------------------------------------------------

type Resolved = { ok: true; operands: Operand[]; keys: string[] } | { ok: false; reason: string };

function singleToken(text: string): NumToken | undefined {
  const toks = extractNumbers(normalise(text));
  return toks.length === 1 ? toks[0] : undefined;
}

/** What one printed number (an input or a literal of an expression) was read from. */
function resolveNumber(name: string, literal: string, step: CalcRec, ledger: Ledger, depth: number, ctx: CiteContext): { operand: Operand; keys: string[] } | string {
  const t = singleToken(literal);
  if (!t) return `"${name}" is not a single number`;
  if (isNonFigure(t)) return { operand: { name, literal, how: "constant" }, keys: [] };
  const recs = ledger.findAll(t);
  const located = recs.filter((r): r is Located => r.where !== undefined);
  if (located.length) {
    const rec = narrowRecs(located, [`${name.replace(/_/g, " ")} ${step.name.replace(/_/g, " ")} ${ctx.sentence ?? ""}`, ctx.question])[0];
    return { operand: { name, literal, how: "page", rec }, keys: [placeKey(rec.where)] };
  }
  if (recs.some((r) => r.origin === "U")) return { operand: { name, literal, how: "question" }, keys: [] };
  // The latest matching step recorded before this one; the current question's steps first, then the chat's earlier ones.
  const at = ledger.calcRecs.indexOf(step);
  const prior = ledger.calcRecs.filter((c, i) => c !== step && (at < 0 || i < at) && shownEquals(t, c));
  const earlier = [...prior].reverse().find((c) => c.q === ledger.question) ?? prior[prior.length - 1];
  if (earlier && depth < MAX_DEPTH) {
    const inner = resolveStep(earlier, ledger, depth + 1, ctx);
    if (inner.ok) return { operand: { name, literal, how: "calc", step: earlier }, keys: [calcKey(earlier), ...inner.keys] };
  }
  return `${name} = ${oneLine(literal, 30)} was not printed on a page read, in the question or in an earlier calculation`;
}

/** Every number a step uses must resolve: inputs, numbers written in the expression (except plain constants) and earlier steps of the same call. */
export function resolveStep(step: CalcRec, ledger: Ledger, depth = 0, ctx: CiteContext = {}): Resolved {
  const meta = step.meta;
  if (!meta) return { ok: false, reason: "no record of how the calculation was written" };
  let tree: Node;
  try {
    tree = parse(meta.expr);
  } catch {
    return { ok: false, reason: "the expression could not be read back" };
  }
  const inputs = new Map(meta.inputs.map((i) => [i.name, i.literal]));
  const sameCall = ledger.stepsOfCall(meta.call);
  const callDays = [...sameCall.values()].map((x) => x.meta?.periodDays).find((x) => x !== undefined); // declared once on the call
  const operands: Operand[] = [];
  const keys: string[] = [];
  const seen = new Set<string>();
  const failures: string[] = [];

  const visitStep = (s: CalcRec, d: number): void => {
    if (seen.has(s.name)) return;
    seen.add(s.name);
    const m = s.meta;
    if (!m) return;
    const t = parse(m.expr);
    for (const n of namesOf(t)) {
      if (n === PERIOD_DAYS && callDays !== undefined) {
        if (!operands.some((o) => o.name === n)) operands.push({ name: n, literal: callDays, how: "param" });
        continue;
      }
      const lit = inputs.get(n);
      if (lit !== undefined) {
        if (operands.some((o) => o.name === n)) continue;
        const r = resolveNumber(n, lit, step, ledger, depth, ctx);
        if (typeof r === "string") failures.push(r);
        else {
          operands.push(r.operand);
          keys.push(...r.keys);
        }
      } else {
        const prior = sameCall.get(n);
        if (prior && prior !== s && d < MAX_DEPTH) visitStep(prior, d + 1);
        else failures.push(`"${n}" is not an input or an earlier step`);
      }
    }
    for (const lit of m.literals) {
      const r = resolveNumber("(in the expression)", lit, step, ledger, depth, ctx);
      if (typeof r === "string") failures.push(r);
      else {
        operands.push(r.operand);
        keys.push(...r.keys);
      }
    }
  };
  visitStep(step, 0);
  // A calculation made only of constants and a declared day count has no printed number behind it: it cites nothing.
  const printed = (o: Operand): boolean => {
    const t = singleToken(o.literal);
    return t !== undefined && ledger.findAll(t).length > 0;
  };
  if (!failures.length && !operands.some((o) => o.how === "page" || o.how === "question" || o.how === "calc" || (o.how === "constant" && o.name !== "(in the expression)" && printed(o)))) failures.push("no number in the calculation is printed on a page read, in the question or in an earlier calculation");
  return failures.length ? { ok: false, reason: failures[0] } : { ok: true, operands, keys: [...new Set(keys)] };
}

/** A number a calculator call uses that cannot be traced (see `untraceableNumbers`). */
export interface UntracedNumber {
  /** The input's name, or "(in the expression)". */
  name: string;
  literal: string;
  reason: string;
}

/**
 * The numbers of a calculator call that the figure gate would not accept as printed: the inputs the steps use and the numbers written in
 * the expressions, each looked at with the gate's own test (`resolveNumber`) against the ledger as it stands. Called before the
 * calculation is shown to the model, so an invented or mentally computed number is refused while the model can still fix it.
 */
export function untraceableNumbers(inputs: readonly { name: string; literal: string }[], steps: readonly { name: string; expr: string; literals: readonly string[] }[], ledger: Ledger, ctx: CiteContext = {}): UntracedNumber[] {
  const out: UntracedNumber[] = [];
  const seen = new Set<string>();
  const used = new Set<string>();
  for (const s of steps) {
    try {
      for (const n of namesOf(parse(s.expr))) used.add(n);
    } catch {
      /* the evaluator has already accepted it */
    }
  }
  const look = (name: string, literal: string, stepName: string): void => {
    const key = `${name}|${literal}`;
    if (seen.has(key)) return;
    seen.add(key);
    const fake: CalcRec = { name: stepName, full: new D(0), shown: "", pct: false };
    const r = resolveNumber(name, literal, fake, ledger, 0, ctx);
    if (typeof r === "string") out.push({ name, literal, reason: r });
  };
  for (const i of inputs) if (used.has(i.name)) look(i.name, i.literal, steps[0]?.name ?? "");
  for (const s of steps) for (const lit of s.literals) look("(in the expression)", lit, s.name);
  return out;
}

// ---- the decision for one figure ---------------------------------------------------------------------

/** Years, list numbers, constants and names are not figures; a percent is never cited to a source number printed with a currency sign. */
function quoteRecs(t: NumToken, ledger: Ledger, ctx: CiteContext): { recs: Located[]; keys: string[] } | { conflict: true } | undefined {
  const found = placesOf(t, ledger);
  if (!found) return undefined;
  const typed = found.recs.filter((r) => !(t.percent && !r.percent && /^[\s(]*[$€£]/.test(r.raw)));
  if (!typed.length) return undefined;
  const agreeing = typed.filter((r) => !scaleConflict(t, r));
  if (!agreeing.length) return { conflict: true }; // every row prints it in another unit than the answer's scale word
  const recs = narrowRecs(agreeing, [ctx.sentence, ctx.question]);
  return { recs, keys: [...new Set(recs.map((r) => placeKey(r.where)))] };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The number is followed by the word day or days ("182.5 days", "182-day", "91 calendar days") in the sentence. */
function dayWordFollows(t: NumToken, sentence: string | undefined): boolean {
  return sentence !== undefined && new RegExp(`(?<![\\d.,])${escapeRe(t.raw.trim())}\\s*-?\\s*(?:calendar\\s+|business\\s+)?days?\\b`, "i").test(sentence);
}

export function citeFigure(t: NumToken, ledger: Ledger, ctx: CiteContext = {}): Cited {
  if (isNonFigure(t) || looksLikeName(t)) return { kind: "exempt" };
  // A figure equal to a calculation's shown value is that calculation, even when the same digits sit on a page row.
  // Only a calculation of this question counts here. When it cannot be traced (an input was not printed) and the same digits
  // are printed on a page read, the figure is that quote: the calculation does not hide a printed number.
  const step = stepFor(t, ledger);
  let stepFailed: string | undefined;
  if (step) {
    const r = resolveStep(step, ledger, 0, ctx);
    if (r.ok) return { kind: "calc", step, operands: r.operands, keys: [calcKey(step), ...r.keys] };
    stepFailed = r.reason;
  }
  const q = quoteRecs(t, ledger, ctx);
  if (q && "conflict" in q) return { kind: "uncited", reason: stepFailed ?? "the page prints it in another unit than the scale word written" };
  // After a failed step the page row must be about the same thing: a label that shares a word with the sentence or the question.
  // Short shown values ("25", "0.05") equal digits printed anywhere; those must not hide an invented input from the repair.
  if (q && stepFailed !== undefined && !q.recs.some((r) => [ctx.sentence, ctx.question].some((h) => h && rowScore(r, h) > 0))) return { kind: "uncited", reason: stepFailed };
  if (q) return { kind: "quote", recs: q.recs, keys: q.keys, ...(stepFailed !== undefined ? { afterFailedStep: stepFailed } : {}) };
  // A current-question step that failed with no page row behind it: nothing else counts (an earlier question's step does not rescue it).
  if (stepFailed !== undefined) return { kind: "uncited", reason: stepFailed };
  if (ledger.findAll(t).some((r) => r.origin === "U")) return { kind: "question" };
  // A calculation of an earlier question of the chat: only when nothing printed or asked says the same.
  const old = stepFor(t, ledger, "earlier");
  if (old) {
    const r = resolveStep(old, ledger, 0, ctx);
    if (!r.ok) return { kind: "uncited", reason: r.reason };
    return { kind: "calc", step: old, operands: r.operands, keys: [calcKey(old), ...r.keys] };
  }
  // The days the period covers, as the answer states them ("182 days", "a 91-day quarter"), are cited to the calculation of this question
  // that used them (its entry shows them as an assumption). Without the word "day" after the number nothing is cited: "91 stores" is not it.
  const day = dayWordFollows(t, ctx.sentence) ? ledger.paramStepFor(t) : undefined;
  if (day) {
    const r = resolveStep(day, ledger, 0, ctx);
    if (r.ok) return { kind: "calc", step: day, operands: r.operands, keys: [calcKey(day), ...r.keys] };
  }
  return { kind: "uncited", reason: "not printed on a page read, not in the question and not from the calculator" };
}

// ---- the calculation entry ---------------------------------------------------------------------------

const FORMULA_CHARS = 90;
const MAX_WHERE = 2;

/** An input's literal as it reads in a formula: a printed negative `(473)` becomes `(-473)`. */
function literalText(literal: string): string {
  const t = literal.trim();
  const neg = /^\(\s*([^()]+?)\s*\)$/.exec(t);
  return neg ? `(-${neg[1]})` : t;
}

export interface Formula {
  /** `shown = expression`, inputs replaced by their printed numbers. */
  text: string;
  /** `where name = expression` for earlier steps kept by name when the whole formula is too long. */
  where: string[];
  /** `sig = definition` of each function the formula calls. */
  definitions: string[];
  /** What the formula assumes and no page prints: the days the period covers (period_days). */
  assumed: string[];
}

export function formulaOf(step: CalcRec, ledger: Ledger): Formula {
  const meta = step.meta;
  const none: Formula = { text: `${step.shown}`, where: [], definitions: [], assumed: [] };
  if (!meta) return none;
  const inputs = new Map(meta.inputs.map((i) => [i.name, literalText(i.literal)]));
  const sameCall = ledger.stepsOfCall(meta.call);
  const callDays = [...sameCall.values()].map((x) => x.meta?.periodDays).find((x) => x !== undefined);
  if (callDays !== undefined) inputs.set(PERIOD_DAYS, callDays); // the formula reads with the number in it (no input can carry that name: it is reserved)
  const treeOf = (s: CalcRec): Node => parse(s.meta!.expr);
  try {
    // Fully inlined: each earlier step replaced by its own expression (parentheses come from the tree).
    const inline = (s: CalcRec, d: number): Node => substitute(treeOf(s), (n) => (inputs.has(n) ? inputs.get(n) : (sameCall.get(n) && sameCall.get(n) !== s && sameCall.get(n)!.meta && d < MAX_DEPTH ? inline(sameCall.get(n)!, d + 1) : undefined)));
    const full = printNode(inline(step, 0));
    const calls = new Set<string>();
    let usesDays = false;
    const collect = (s: CalcRec, d: number): void => {
      s.meta?.calls.forEach((c) => calls.add(c));
      if (namesOf(treeOf(s)).includes(PERIOD_DAYS)) usesDays = true;
      for (const n of namesOf(treeOf(s))) {
        const prior = sameCall.get(n);
        if (prior && prior !== s && prior.meta && d < MAX_DEPTH) collect(prior, d + 1);
      }
    };
    collect(step, 0);
    // A formula from formulas.json shows its expression (so nothing in it is hidden) and its defaults; a primitive shows its definition.
    const definitions = [...calls].map((c) => FUNCTION_MAP.get(c)).filter((f) => f !== undefined).map((f) => (f.expr !== undefined ? `${f.sig} = ${f.expr}${f.defaultsNote ? `; ${f.defaultsNote}` : ""}` : `${f.sig} = ${f.definition}`));
    const assumed = usesDays && callDays !== undefined ? [`period_days = ${callDays} (the days the period covers; chosen, not a printed figure)`] : [];
    if (full.length <= FORMULA_CHARS) return { text: `${step.shown} = ${full}`, where: [], definitions, assumed };
    // Too long: keep the names of earlier steps and say what each is.
    const byInputs = (s: CalcRec): string => printNode(substitute(treeOf(s), (n) => inputs.get(n)));
    const referenced = namesOf(treeOf(step)).map((n) => sameCall.get(n)).filter((s): s is CalcRec => !!s && s !== step && !!s.meta);
    const where = referenced.slice(0, MAX_WHERE).map((s) => `where ${s.name} = ${oneLine(byInputs(s), FORMULA_CHARS)}`);
    return { text: `${step.shown} = ${oneLine(byInputs(step), FORMULA_CHARS)}`, where, definitions, assumed };
  } catch {
    return none;
  }
}

export interface CalcEntry {
  /** The reference number of the entry. */
  ref: number;
  step: CalcRec;
  /** Reference numbers of the entries its operands were read from (pages and earlier calculations). */
  inputsFrom: number[];
}

/** The lines of one calculation entry. */
export function calcEntryLines(e: CalcEntry, ledger: Ledger): string[] {
  const f = formulaOf(e.step, ledger);
  const from = e.inputsFrom.length ? `   inputs from ${e.inputsFrom.map((n) => `[${n}]`).join("")}` : "";
  const lines = [`  [${e.ref}]  ${f.text}${from}`];
  for (const w of f.where) lines.push(`    ${w}`);
  for (const a of f.assumed) lines.push(`    assumed: ${a}`);
  for (const d of f.definitions) lines.push(`    ${oneLine(d, 600)}`); // long enough for a whole expression (the parser's limit is 400 characters)
  return lines;
}

// ---- the list under the answer ------------------------------------------------------------------------

export interface CitationList {
  /** The whole list as printed. The three fields below are the same text cut up, in the same order (see the `references` event). */
  lines: string[];
  items: ReferenceItem[];
  notListed: string[];
  /** The closing line; empty when the list is. */
  note: string;
  sources: SourcesResult;
  calcEntries: CalcEntry[];
}

/** The page operands of a calculation, and of the earlier calculations it was built from. */
function pageOperands(operands: readonly Operand[], ledger: Ledger, depth = 0): Operand[] {
  const out: Operand[] = [];
  for (const o of operands) {
    if (o.how === "page") out.push(o);
    else if (o.how === "calc" && o.step && depth < MAX_DEPTH) {
      const inner = resolveStep(o.step, ledger, depth + 1);
      if (inner.ok) out.push(...pageOperands(inner.operands, ledger, depth + 1));
    }
  }
  return out;
}

/**
 * The entries under the answer, built from the decisions the marks were made from, so the list holds exactly what the
 * marks and the formulas point at: the rows each marked quote and each operand was cited to, and one entry per marked
 * calculation, in their reference numbers.
 */
export function buildCitationList(decisions: readonly Decision[], order: readonly string[], ledger: Ledger, link?: FormatOptions["link"]): CitationList {
  const chosen = new Map<string, Located[]>();
  const add = (raw: string, recs: readonly Located[]): void => {
    const have = chosen.get(raw) ?? [];
    chosen.set(raw, [...have, ...recs.filter((r) => !have.includes(r))]);
  };
  const figures: NumToken[] = [];
  const inputs: NumToken[] = [];
  const steps = new Map<string, CalcRec>();
  for (const d of decisions) {
    if (d.numbers.length === 0) continue; // only figures that carry a mark
    if (d.cited.kind === "quote") {
      figures.push(d.token);
      add(d.token.raw, d.cited.recs);
    } else if (d.cited.kind === "calc") {
      steps.set(calcKey(d.cited.step), d.cited.step);
      for (const o of d.cited.operands) if (o.how === "calc" && o.step) steps.set(calcKey(o.step), o.step);
      for (const o of pageOperands(d.cited.operands, ledger)) {
        const t = singleToken(o.literal);
        if (t && o.rec) {
          inputs.push(t);
          add(t.raw, [o.rec]);
        }
      }
    }
  }
  const sources = buildSources(figures, inputs, ledger, order, DEFAULT_SOURCE_LIMITS, chosen);
  const numberOf = (key: string): number | undefined => (order.includes(key) ? order.indexOf(key) + 1 : undefined);
  const calcEntries: CalcEntry[] = [];
  for (const [key, step] of steps) {
    const ref = numberOf(key);
    if (ref === undefined) continue;
    const r = resolveStep(step, ledger);
    const from = r.ok ? r.keys.filter((k) => k !== key).map(numberOf).filter((n): n is number => n !== undefined) : [];
    calcEntries.push({ ref, step, inputsFrom: [...new Set(from)] });
  }
  const items: ReferenceItem[] = [
    ...sources.entries.map((e): ReferenceItem => ({ kind: "page", ref: e.ref, file: e.file, ...(e.page !== undefined ? { page: e.page } : {}), lines: formatEntryLines(e, { link }) })),
    ...calcEntries.map((c): ReferenceItem => ({ kind: "calculation", ref: c.ref, inputsFrom: c.inputsFrom, lines: calcEntryLines(c, ledger) })),
  ].sort((a, b) => a.ref - b.ref);
  const notListed: string[] = [];
  for (const m of sources.many) notListed.push(`  ${oneLine(m.figure, 30)} appears on ${m.pages} pages; not listed`);
  if (sources.moreEntries > 0) notListed.push(`  and ${sources.moreEntries} more page${sources.moreEntries === 1 ? "" : "s"}`);
  const any = items.length > 0 || sources.many.length > 0;
  const note = any ? CLOSING_LINE : "";
  const lines = any ? [...items.flatMap((i) => i.lines), ...notListed, note] : [];
  return { lines, items, notListed: any ? notListed : [], note, sources, calcEntries };
}

/** A compact record of every figure decision, for the audit log. */
export function citationsForAudit(decisions: readonly Decision[], limit = 60): Record<string, unknown>[] {
  return decisions.slice(0, limit).map((d) => ({
    figure: d.token.raw,
    kind: d.cited.kind,
    marks: d.numbers,
    ...(d.cited.kind === "calc" ? { step: d.cited.step.name, call: d.cited.step.meta?.call, operands: d.cited.operands.map((o) => ({ name: o.name, literal: o.literal, how: o.how, ...(o.rec ? { file: o.rec.where.file, page: o.rec.where.page } : {}) })) } : {}),
    ...(d.cited.kind === "uncited" ? { reason: d.cited.reason } : {}),
    ...(d.cited.kind === "quote" && d.cited.afterFailedStep ? { afterFailedStep: d.cited.afterFailedStep } : {}),
    ...(d.note ? { note: d.note } : {}),
  }));
}
