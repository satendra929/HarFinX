// How a saved fact maps to a table row, both ways. Pure: no I/O.
//  - citedRows: the facts an answer's citations give. Only a figure cited to exactly one row of a table, in exactly one cell
//    under the heading line the columns were read from, makes one; anything less makes none (a wrong period is worse than none).
//  - findRow: the row of a saved fact on a page as it is now, by its label and the value under its column heading, not by the
//    exact text (a change to the PDF reader can change spacing; the file hash already says the file is the same).
import { headingLineAbove, tableOf, type Row } from "../documents/statements.ts";
import { conceptOfRow, normLabel } from "../documents/concepts.ts";
import { extractNumbers, normalise } from "../provenance.ts";
import type { Decision } from "../refs.ts";
import type { Located } from "../sources.ts";
import type { FactRow } from "./store.ts";

/** A fact as a citation gives it: everything but the filing (company and file hash), which the engine adds per file. */
export type CitedRow = Omit<FactRow, "entity" | "sha256">;

/** At most this many facts come from one answer. */
export const FACTS_PER_ANSWER = 8;

const holds = (cell: string | undefined, raw: string): boolean => cell !== undefined && extractNumbers(normalise(cell)).some((t) => t.raw === raw);

type Table = ReturnType<typeof tableOf>;
/** An aligned row read under the heading line its table's columns came from (a page can stack two tables with the same years). */
const underColumns = (lines: readonly string[], table: Table, row: Row): boolean => row.aligned && table.headingLine >= 0 && headingLineAbove(lines, row.line) === table.headingLine;

/** The fact a figure read from a page is, or undefined when its row, cell or column is not certain. */
export function rowOf(rec: Located): CitedRow | undefined {
  const w = rec.where;
  if (w.page === undefined || !w.pageLines || w.lineNo === undefined || !w.rowFound) return undefined;
  const lines = [...w.pageLines];
  const table = tableOf(lines);
  const row = table.rows.find((r) => r.line === w.lineNo);
  if (!row || !underColumns(lines, table, row)) return undefined;
  const cells = row.cells.flatMap((c, i) => (holds(c, rec.raw) ? [i] : []));
  const column = cells.length === 1 ? table.columns[cells[0]] : undefined;
  if (!column) return undefined;
  const concept = conceptOfRow(row);
  return {
    file: w.file,
    page: w.page,
    label: row.label,
    ...(row.context ? { context: row.context } : {}),
    ...(concept ? { concept } : {}),
    column: column.heading,
    value: rec.raw,
    ...(table.units ? { units: table.units } : {}),
  };
}

/** The facts of an answer, from the decisions its marks were made from: quotes, and the page operands of calculations. */
export function citedRows(decisions: readonly Decision[], max = FACTS_PER_ANSWER): CitedRow[] {
  const out: CitedRow[] = [];
  const keys = new Set<string>();
  const add = (recs: readonly Located[]): void => {
    const places = new Set(recs.map((r) => `${r.where.file}#${r.where.page}#${r.where.lineNo}`));
    if (places.size !== 1) return; // cited to several rows: which one is meant is not certain
    const row = rowOf(recs[0]);
    const key = row && `${row.file}#${row.page}#${row.label}#${row.column}#${row.value}`;
    if (row && key && !keys.has(key)) {
      keys.add(key);
      out.push(row);
    }
  };
  for (const d of decisions) {
    if (d.numbers.length === 0) continue; // only figures the user saw with a mark
    if (d.cited.kind === "quote") add(d.cited.recs);
    else if (d.cited.kind === "calc") for (const o of d.cited.operands) if (o.how === "page" && o.rec) add([o.rec]);
  }
  return out.slice(0, max);
}

/** The row of a saved fact on the page's lines, and its table, when exactly one row has its label and its value under its column heading. */
export function findRow(lines: string[], fact: Pick<FactRow, "label" | "context" | "column" | "value">): { row: Row; table: Table } | undefined {
  const table = tableOf(lines);
  const at = table.columns.findIndex((c) => c.heading === fact.column);
  if (at < 0) return undefined;
  const label = normLabel(fact.label);
  const found = table.rows.filter((r) => normLabel(r.label) === label && (fact.context === undefined || r.context === fact.context) && holds(r.cells[at], fact.value) && underColumns(lines, table, r));
  return found.length === 1 ? { row: found[0], table } : undefined;
}
