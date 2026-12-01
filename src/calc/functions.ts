// The function library the calculator uses: the 8 code primitives (primitives.ts) plus every active formula in
// formulas.json (formulas.ts), loaded once when this module is first imported. Signature, argument counts, `help` and the
// lists the tool shows are all derived from these entries.
import { fileURLToPath } from "node:url";
import { loadFormulaFile } from "./formulas.ts";
import { PRIMITIVES, type FnSpec } from "./primitives.ts";

export { PERIOD_DAYS_MAX, PERIOD_DAYS_MIN, power, type FnSpec, type Vector } from "./primitives.ts";

/** The formulas file at the project root (the owner's one file: the defaults and any entries added to it). */
export const FORMULAS_FILE = fileURLToPath(new URL("../../formulas.json", import.meta.url));

const loaded = loadFormulaFile(FORMULAS_FILE);
/** What was loaded: the file's sha256, the active and the switched-off names, and the entries that were skipped (with the reason). */
export const FORMULA_REPORT = loaded.report;

export const FUNCTIONS: FnSpec[] = [...PRIMITIVES, ...loaded.specs];
export const FUNCTION_MAP: ReadonlyMap<string, FnSpec> = new Map(FUNCTIONS.map((f) => [f.name, f]));
export const CATEGORIES: readonly string[] = [...new Set(FUNCTIONS.map((f) => f.category))];

/** Names that start with the same word as an unknown name ("dso" -> dso_ending, dso_average). */
export function nearNames(name: string): string[] {
  const word = name.toLowerCase().split("_")[0];
  return word ? FUNCTIONS.map((f) => f.name).filter((n) => n.split("_")[0] === word) : [];
}

/** Short catalogue for the tool's `help` argument. */
export function helpText(topic?: string): string {
  const t = topic?.trim().toLowerCase();
  const list = t ? FUNCTIONS.filter((f) => f.name === t || f.category === t || f.name.startsWith(t + "_")) : FUNCTIONS;
  if (list.length === 0) return `No function or category "${topic}". Categories: ${CATEGORIES.join(", ")}. Functions: ${FUNCTIONS.map((f) => f.name).join(", ")}.`;
  return list.map((f) => `${f.sig}: ${f.definition}`).join("\n");
}
