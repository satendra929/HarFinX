// The calculator tool. Pure function of its arguments: no files, no network, no clock. Every calculated figure in an
// answer should come from here (see src/provenance.ts). Inputs are source numbers copied exactly as printed; the tool
// parses them, computes in exact decimal arithmetic, and returns the values to quote. It reads the ledger only to warn
// about inputs it cannot trace and writes nothing: the engine records the results from `details` (calcOf).
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { CATEGORIES, FUNCTIONS, FUNCTION_MAP, helpText } from "../calc/functions.ts";
import { PERIOD_DAYS, PERIOD_DAYS_MAX, PERIOD_DAYS_MIN, runProgram, type StepInput } from "../calc/evaluate.ts";
import { parse, timesHundred } from "../calc/parse.ts";
import { CalcError, ENGINE, ROUNDING } from "../calc/num.ts";
import { Ledger, classify, extractNumbers, normalise } from "../provenance.ts";
import { untraceableNumbers } from "../cite.ts";
import { oneLine } from "../feedback.ts";

export type CalcShape = "steps" | "expr";

// Names a function offers in two variants (NAME_ending, NAME_average) are listed once as a stem; a lone variant is listed by its own name.
const VARIANT = /^(.+)_(ending|average)$/;
/** The stems for which both variants are among `names`. */
function pairedStems(names: string[]): string[] {
  const seen = new Map<string, Set<string>>();
  for (const n of names) {
    const m = VARIANT.exec(n);
    if (m) seen.set(m[1], (seen.get(m[1]) ?? new Set()).add(m[2]));
  }
  return [...seen].filter(([, v]) => v.size === 2).map(([s]) => s);
}
/** The names the tool description lists: plain names, then the paired stems. Past `budget` characters the rest is left to `help`. */
export function functionNamesText(names: string[], budget: number): string {
  const stems = pairedStems(names);
  const plain = names.filter((n) => { const m = VARIANT.exec(n); return !(m && stems.includes(m[1])); });
  const tail = stems.length ? `; and ${stems.join(", ")}, each as NAME_ending or NAME_average` : "";
  let shown = plain;
  const text = (list: string[]) => list.join(", ") + (list.length < plain.length ? `, and ${plain.length - list.length} more (ask help)` : "") + tail;
  while (text(shown).length > budget && shown.length > 1) shown = shown.slice(0, -1);
  return text(shown);
}
/** Room for the shipped names (422 characters) plus about 200 for formulas the owner adds; past it the rest is left to `help`. */
export const NAMES_BUDGET = 620;
const FUNCTION_NAMES = functionNamesText(FUNCTIONS.map((f) => f.name), NAMES_BUDGET);

const COMMON =
  "Exact decimal calculator. Use it for EVERY calculation, ratio, percentage, average, growth rate and unit conversion; never compute in your head. " +
  'Put each number from the source in `inputs` exactly as printed, with a short name that starts with a letter (e.g. {"sales":"11,503","loss":"(473)","rate":"3.06%"}); never type a number you worked out yourself. ' +
  "Expressions may use input names, earlier step names, + - * / ^, parentheses and the functions " + FUNCTION_NAMES + " (ask `help` with a name or a category for definitions and argument order). " +
  "Rates are fractions (0.05); set pct:true to show a percent and dp for the decimal places the question asks for. ";
const EXAMPLE_STEPS = 'Example: inputs {"sales":"11,503","op":"1,306"}, steps [{"name":"margin","expr":"op / sales","dp":1,"pct":true}]. ';
const EXAMPLE_EXPR = 'Example: inputs {"sales":"11,503","op":"1,306"}, expr "op / sales", dp 1, pct true. ';
const QUOTE = "Quote the returned `shown` values exactly.";

const INPUTS_SCHEMA = { type: "object", additionalProperties: { type: "string" }, description: "name -> number copied exactly as printed in the source" };
const PERIOD_DAYS_SCHEMA = { type: "number", minimum: PERIOD_DAYS_MIN, maximum: PERIOD_DAYS_MAX, description: "Days the period covers, for days-based ratios (365 = a year); use the name period_days in expressions" };
// The day-count functions are the active formulas with a `days` parameter; the note names them (none: no note).
const DAY_NAMES = FUNCTIONS.filter((f) => f.hasDays).map((f) => f.name);
const DAY_FUNCTION = new Set(DAY_NAMES);
const DAY_STEMS = pairedStems(DAY_NAMES);
const DAY_ITEMS = [...new Set(DAY_NAMES.map((n) => { const m = VARIANT.exec(n); return m && DAY_STEMS.includes(m[1]) ? m[1] : n; }))];
const DAYS_NOTE = DAY_ITEMS.length
  ? `if this is a days ratio, ${DAY_ITEMS.length > 1 ? `${DAY_ITEMS.slice(0, -1).join(", ")} and ${DAY_ITEMS[DAY_ITEMS.length - 1]}` : DAY_ITEMS[0]}${DAY_ITEMS.every((i) => DAY_STEMS.includes(i)) ? " (each _ending or _average)" : ""} compute${DAY_ITEMS.length > 1 || DAY_STEMS.length ? "" : "s"} it; for a part of a year give period_days, which they also take as their last argument.`
  : "";
const HELP_SCHEMA = { type: "string", description: "A function name or category (" + CATEGORIES.join(", ") + ") to list definitions instead of calculating" };

interface Params {
  inputs?: Record<string, string>;
  steps?: StepInput[];
  expr?: string;
  dp?: number;
  pct?: boolean;
  period_days?: number | string;
  help?: string;
}

/** A calculation as its result's `details` record it: the printed inputs and each step's exact value and shown text. */
export interface CalcRecord {
  inputs: string[];
  /** The inputs with their names, as given (the literals are the same as in `inputs`). */
  named: { name: string; literal: string }[];
  steps: { name: string; expr: string; value: string; shown: string; pct: boolean; calls: string[]; literals: string[]; periodDays?: string }[];
}

/**
 * The calculation in a calculate result (empty for any other result). The tool only reads the ledger (to warn about
 * inputs it cannot trace); the host records the results in it from here, as it records what a reading tool showed.
 */
export function calcOf(result: unknown): CalcRecord {
  const d = (result as { details?: { inputs?: unknown; steps?: unknown } } | undefined)?.details;
  const given = Array.isArray(d?.inputs) ? d.inputs.filter((i) => typeof i?.literal === "string") : [];
  const inputs = given.map((i) => i.literal as string);
  const named = given.map((i) => ({ name: String(i.name ?? ""), literal: i.literal as string }));
  const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : []);
  const steps = Array.isArray(d?.steps)
    ? d.steps
        .filter((s) => typeof s?.name === "string" && typeof s?.value === "string" && typeof s?.shown === "string")
        .map((s) => ({ name: s.name, expr: typeof s.expr === "string" ? s.expr : "", value: s.value, shown: s.shown, pct: s.pct === true, calls: strings(s.calls), literals: strings(s.literals), ...(typeof s.periodDays === "string" ? { periodDays: s.periodDays } : {}) }))
    : [];
  return { inputs, named, steps };
}

export interface CalcToolOptions {
  /** "exact" (CALC_DISPLAY=exact) shows a plain step with 12 significant digits; the default is the readable display (src/calc/num.ts `readableValue`). */
  display?: "readable" | "exact";
  /** Refuse a call that uses a number the figure gate would not accept as printed (CALC_REFUSE=off turns it off; the tool alone defaults to off). */
  refuseUntraced?: boolean | (() => boolean);
}

/** The one fixed refusal: what was not traceable, what to do, and for a number a search result printed, which page to open. */
export function refusalText(bad: { name: string; literal: string }[], ledger: Ledger): string {
  const shown = bad.slice(0, 4).map((b) => `${b.name === "(in the expression)" ? "the number " + oneLine(b.literal, 30) + " written in an expression" : `${b.name} = ${oneLine(b.literal, 30)}`}`);
  const pages: string[] = [];
  for (const b of bad) {
    const tok = extractNumbers(normalise(b.literal))[0];
    const hit = tok ? ledger.snippetFor(tok) : undefined;
    if (hit && !pages.includes(`${hit.file} page ${hit.page}`)) pages.push(`${hit.file} page ${hit.page}`);
  }
  return (
    `Not calculated: ${shown.join("; ")}${bad.length > 4 ? `; and ${bad.length - 4} more` : ""} ${bad.length === 1 ? "is" : "are"} not printed on a page you have read, not in the question and not the result of an earlier calculation. ` +
    `Put each printed number in inputs exactly as printed; a number you worked out yourself (a sum, a difference, a conversion) must be a step computed from printed inputs. ` +
    (pages.length ? `A search result showed it on ${pages.join(", ")}: open that page with read_page first, then run the calculation again. ` : "If the page that prints it has not been read yet, read it first. ") +
    `If it is the number of days the period covers, give it as ${PERIOD_DAYS}.`
  );
}

export function calculateTool(ledger: Ledger, shape: CalcShape = "steps", options: CalcToolOptions = {}): AgentTool<any> {
  const parameters =
    shape === "steps"
      ? {
          type: "object",
          properties: {
            inputs: INPUTS_SCHEMA,
            steps: {
              type: "array",
              description: "Evaluated in order; each step may use inputs and earlier steps",
              items: {
                type: "object",
                properties: {
                  name: { type: "string", description: "Name for this result" },
                  expr: { type: "string", description: "Expression, e.g. op / sales" },
                  dp: { type: "integer", minimum: 0, maximum: 12, description: "Decimal places to show" },
                  pct: { type: "boolean", description: "Show as a percent (value x 100 with %)" },
                },
                required: ["name", "expr"],
                additionalProperties: false,
              },
            },
            period_days: PERIOD_DAYS_SCHEMA,
            help: HELP_SCHEMA,
          },
          additionalProperties: false,
        }
      : {
          type: "object",
          properties: {
            inputs: INPUTS_SCHEMA,
            expr: { type: "string", description: "Expression using input names, e.g. avg(a/b, c/d) * 100" },
            dp: { type: "integer", minimum: 0, maximum: 12, description: "Decimal places to show" },
            pct: { type: "boolean", description: "Show as a percent (value x 100 with %)" },
            period_days: PERIOD_DAYS_SCHEMA,
            help: HELP_SCHEMA,
          },
          additionalProperties: false,
        };

  return {
    name: "calculate",
    label: "Calculate",
    description: COMMON + (shape === "steps" ? EXAMPLE_STEPS : EXAMPLE_EXPR) + QUOTE,
    parameters,
    executionMode: "sequential", // the ledger must be complete before a calculation is checked against it
    execute: async (_toolCallId, params: Params) => {
      if (typeof params.help === "string") return { content: [{ type: "text", text: helpText(params.help) }], details: { help: params.help } };

      const steps: StepInput[] | undefined = shape === "steps" ? params.steps : typeof params.expr === "string" ? [{ name: "result", expr: params.expr, dp: params.dp, pct: params.pct }] : undefined;
      if (!steps) throw new Error(shape === "steps" ? "give `steps` (or `help`)" : "give `expr` (or `help`)");

      let periodDays: string | undefined;
      if (params.period_days !== undefined) {
        const text = typeof params.period_days === "string" ? params.period_days.trim() : typeof params.period_days === "number" ? String(params.period_days) : "";
        // Plain digits with at most two decimals ("182", "182.5"): no exponent, hex, sign or float noise such as 100.30000000000001.
        if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(text)) throw new Error(`${PERIOD_DAYS} must be a number from ${PERIOD_DAYS_MIN} to ${PERIOD_DAYS_MAX} with at most two decimals (365 is a full year)`);
        periodDays = text;
      }
      let run;
      try {
        run = runProgram(params.inputs ?? {}, steps, { periodDays, display: options.display });
      } catch (e) {
        if (e instanceof CalcError) throw new Error(e.message); // the model sees the message and can correct itself
        throw e;
      }

      // A number that is not printed on a page read, not in the question and not an earlier result is refused now, while the model can fix it.
      // (A function lets the host stop refusing once the reading budget is spent: the refusal tells the model to read a page, which would be blocked.)
      if (typeof options.refuseUntraced === "function" ? options.refuseUntraced() : options.refuseUntraced) {
        const bad = untraceableNumbers(run.inputs, run.steps, ledger);
        if (bad.length) throw new Error(refusalText(bad, ledger));
      }

      // Provenance of the numbers going in (warn-only for now): each input must appear in the source or the user's message.
      const warnings: string[] = [];
      for (const i of run.inputs) {
        const t = extractNumbers(normalise(i.literal));
        if (t.length === 1 && classify(t[0], ledger).cls === "X") {
          warnings.push(`input "${i.name}" = "${i.literal}" was not found in the file text you have read or in the question. Copy it exactly as printed, or read the file first.${/(?:^|_)days?(?:_|$)/i.test(i.name) ? ` If it is the number of days the period covers, give it as ${PERIOD_DAYS} (an argument of calculate), not as an input.` : ""}`);
        }
      }
      for (const s of run.steps) {
        for (const lit of s.literals) {
          const t = extractNumbers(lit);
          if (t.length === 1 && classify(t[0], ledger).cls === "X") {
            warnings.push(`step "${s.name}": the number ${lit} written in the expression is not from the source or the question; put source numbers in inputs.`);
          }
        }
      }

      // pct:true already shows the value times 100: an expression that multiplies by 100 as well shows a value 100 times too large.
      for (const s of run.steps) {
        let twice = false;
        try {
          twice = s.pct && timesHundred(parse(s.expr));
        } catch {
          twice = false;
        }
        if (twice) warnings.push(`step "${s.name}": pct:true already multiplies by 100 and the expression multiplies by 100 as well, so ${s.shown} is 100 times too large. Do not quote it: remove "* 100" from the expression (or set pct:false), then run it again.`);
      }

      // The displayed value must not be a badly rounded version of the exact one (a rate shown as 0.1 instead of 10.3%).
      for (const s of run.steps) {
        if (s.displayLoss !== undefined) {
          const fix = s.pct ? "use more decimal places in dp" : "use more decimal places in dp, or set pct:true if it is a rate to show as a percent";
          warnings.push(`step "${s.name}": shows ${s.shown} but the exact value is ${s.full}${s.pct ? " (a fraction)" : ""}; rounding changed it by ${s.displayLoss}%. Do not quote ${s.shown}: ${fix}, then run it again.`);
        }
      }

      const lines: string[] = [];
      if (run.inputs.length) lines.push("inputs: " + run.inputs.map((i) => `${i.name} = ${i.value.toFixed()} (from "${i.literal}")`).join("; "));
      // A default-rounded value is shown without its 12-digit twin: the model would quote it and the figure would match nothing.
      for (const s of run.steps) lines.push(`${s.name} = ${s.shown}   [${s.expr}${s.defaultRounded ? "" : ` = ${s.full}`}]`);
      const used = [...new Set(run.steps.flatMap((s) => s.calls))].map((n) => FUNCTION_MAP.get(n)).filter((f) => f !== undefined);
      if (used.length) lines.push("definitions: " + used.map((f) => `${f.sig} = ${f.definition}`).join("; "));
      if (run.steps.some((s) => s.periodDays !== undefined)) lines.push(`${PERIOD_DAYS} = ${run.steps.find((s) => s.periodDays !== undefined)!.periodDays} (the days the period covers: say so in the answer)`);
      for (const w of warnings) lines.push(`WARNING: ${w}`);
      // A hand-written days ratio: say once that named functions exist for it (a structural test of the expression, never of any wording).
      if (DAYS_NOTE && run.steps.some((s) => !s.calls.some((c) => DAY_FUNCTION.has(c)) && (s.periodDays !== undefined || s.literals.some((l) => l === "360" || l === "365" || l === "366")))) lines.push(`NOTE: ${DAYS_NOTE}`);
      lines.push(QUOTE + " Name the definition only if it is not obvious.");

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          engine: ENGINE,
          rounding: ROUNDING,
          inputs: run.inputs.map((i) => ({ name: i.name, literal: i.literal, value: i.value.toString() })),
          steps: run.steps.map((s) => ({ name: s.name, expr: s.expr, value: s.value.toString(), shown: s.shown, pct: s.pct, calls: s.calls, literals: s.literals, ...(s.periodDays !== undefined ? { periodDays: s.periodDays } : {}) })),
          warnings,
        },
      };
    },
  };
}
