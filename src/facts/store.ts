// The saved facts of one workspace: an append-only JSONL file in the workspace's harness folder. Two kinds of entry:
//  - a fact: one figure the user was shown with a citation, built by the harness from that citation (src/facts/rows.ts),
//    with the filing's company, the file's hash, the page, the row label and column as printed and the value as printed;
//  - a note: the user's own words (/remember).
// Nothing is rewritten: forgetting appends a `forget` record, and a restated figure in another filing is a second fact (its
// file hash differs). The model has no way to write here. Loaded once at startup; a line that is not a valid entry is
// skipped and counted, a file that cannot be read stops the start.
import fs from "node:fs";
import path from "node:path";
import { HARNESS_DIR } from "../workspace.ts";
import { tokenize } from "../documents/search.ts";
import { conceptById } from "../documents/concepts.ts";

export const FACTS_FILE = "facts.jsonl";
export type FactsMode = "ask" | "auto";

/** What a citation gives (src/facts/rows.ts) plus the filing it is in. */
export interface FactRow {
  /** The registrant's name as printed on the cover. */
  entity: string;
  /** Workspace-relative path when it was saved. */
  file: string;
  sha256: string;
  page: number;
  /** The row label as printed, and the label-only line above it when there is one ("Earnings per share:"). */
  label: string;
  context?: string;
  /** The standard line it maps to (src/documents/concepts.ts), when it does. */
  concept?: string;
  /** The column heading as printed ("Year ended December 31 2022"). */
  column: string;
  /** The figure as the page prints it. */
  value: string;
  /** The page's units line when it was saved (for /facts; recall shows the live page's). */
  units?: string;
}
export interface Fact extends FactRow {
  kind: "fact";
  id: string;
  savedAt: string;
  origin: FactsMode;
}
export interface Note {
  kind: "note";
  id: string;
  savedAt: string;
  text: string;
  /** The companies of the files cited in the conversation it was saved in. */
  entities: string[];
}
type Forget = { kind: "forget"; id: string; at: string };

export const NOTE_MAX = 600;

const SUFFIXES = new Set(["inc", "incorporated", "corp", "corporation", "co", "company", "ltd", "limited", "plc", "llc", "lp"]);
/** A company name's words for matching: lower case, punctuation dropped, a leading "the" and trailing legal suffixes dropped ("THE BOEING COMPANY" is "boeing"). */
export function entityWords(name: string): string[] {
  const words = name.toLowerCase().replace(/[’'`]/g, "").split(/[^a-z0-9&]+/).filter(Boolean);
  if (words[0] === "the" && words.length > 1) words.shift();
  while (words.length > 1 && SUFFIXES.has(words[words.length - 1])) words.pop();
  return words;
}
/** A name asked for matches a saved one when every word of it is a word of the saved name ("Boeing" matches "THE BOEING COMPANY"). */
export function entityMatches(asked: string, saved: string): boolean {
  const want = entityWords(asked);
  const have = new Set(entityWords(saved));
  return want.length > 0 && want.every((w) => have.has(w));
}

/** One fact twice: the same file (by hash), page, row label, column and value. */
export const sameFact = (a: FactRow, b: FactRow): boolean => a.sha256 === b.sha256 && a.page === b.page && a.label === b.label && a.column === b.column && a.value === b.value;

// The file lives in the user's folder and may have been copied or edited, so what goes back to the model or the tool description
// is held to the shapes the harness writes: one line each, within a length.
const TEXT_MAX = 200;
const ENTITY_MAX = 100;
const line = (v: unknown, max = TEXT_MAX): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v);
const optional = (v: unknown) => v === undefined || line(v);
function valid(r: any): r is Fact | Note | Forget {
  if (!r || typeof r !== "object" || !/^[fn]\d+$/.test(r.id)) return false;
  if (r.kind === "fact") {
    return line(r.entity, ENTITY_MAX) && [r.file, r.sha256, r.label, r.column, r.value, r.savedAt].every((v) => line(v)) && [r.context, r.concept, r.units].every(optional) && Number.isInteger(r.page) && r.page > 0 && (r.origin === "ask" || r.origin === "auto");
  }
  if (r.kind === "note") return line(r.text, NOTE_MAX) && line(r.savedAt) && Array.isArray(r.entities) && r.entities.every((e: unknown) => line(e, ENTITY_MAX));
  return r.kind === "forget";
}

export interface FactQuery {
  entity?: string;
  period?: string;
  topic?: string;
}
export const RECALL_LIMITS = { facts: 6, notes: 3 };

export class FactStore {
  private entries: (Fact | Note)[] = [];
  private forgotten = new Set<string>();
  private counter = { f: 0, n: 0 };
  /** Lines of the file that were not a valid entry. */
  skipped = 0;

  private constructor(readonly file: string) {}

  /** The store of the workspace at `root`; empty when the file does not exist yet (nothing is created until the first save). */
  static open(root: string): FactStore {
    const store = new FactStore(path.join(root, HARNESS_DIR, FACTS_FILE));
    let text: string;
    try {
      text = fs.readFileSync(store.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return store;
      throw new Error(`Cannot read the facts file ${store.file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let r: unknown;
      try {
        r = JSON.parse(line);
      } catch {
        store.skipped++;
        continue;
      }
      if (valid(r)) store.take(r);
      else store.skipped++;
    }
    return store;
  }

  private take(r: Fact | Note | Forget): void {
    if (r.kind === "forget") this.forgotten.add(r.id);
    else this.entries.push(r);
    const m = /^([fn])(\d+)$/.exec(r.id);
    if (m) this.counter[m[1] as "f" | "n"] = Math.max(this.counter[m[1] as "f" | "n"], Number(m[2]));
  }

  private append(r: Fact | Note | Forget): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(r) + "\n");
    this.take(r);
  }

  facts(): Fact[] {
    return this.entries.filter((e): e is Fact => e.kind === "fact" && !this.forgotten.has(e.id));
  }
  notes(): Note[] {
    return this.entries.filter((e): e is Note => e.kind === "note" && !this.forgotten.has(e.id));
  }
  size(): number {
    return this.facts().length + this.notes().length;
  }
  has(row: FactRow): boolean {
    return this.facts().some((f) => sameFact(f, row));
  }

  /** Saves the rows that are not saved yet (same file hash, page, label, column and value); returns what was saved. */
  addFacts(rows: readonly FactRow[], origin: FactsMode): Fact[] {
    const saved: Fact[] = [];
    for (const row of rows) {
      if (this.has(row)) continue;
      const fact: Fact = { ...row, kind: "fact", id: `f${this.counter.f + 1}`, savedAt: new Date().toISOString(), origin };
      if (!valid(fact)) continue; // never write what would be skipped on load (a label too long for one line)
      this.append(fact);
      saved.push(fact);
    }
    return saved;
  }

  addNote(text: string, entities: readonly string[]): Note {
    const t = text.trim();
    if (!line(t, NOTE_MAX)) throw new Error(`a note is one line of 1 to ${NOTE_MAX} characters`);
    const note: Note = { kind: "note", id: `n${this.counter.n + 1}`, savedAt: new Date().toISOString(), text: t, entities: [...new Set(entities)] };
    this.append(note);
    return note;
  }

  /** False when there is no live entry with that id. */
  forget(id: string): boolean {
    if (!this.entries.some((e) => e.id === id && !this.forgotten.has(id))) return false;
    this.append({ kind: "forget", id, at: new Date().toISOString() });
    return true;
  }

  /** Facts and notes per company, most recently saved first. */
  byEntity(): { entity: string; facts: number; notes: number }[] {
    const m = new Map<string, { entity: string; facts: number; notes: number; last: number }>();
    const bump = (entity: string, kind: "facts" | "notes", savedAt: string) => {
      const k = entityWords(entity).join(" ");
      const e = m.get(k) ?? { entity, facts: 0, notes: 0, last: 0 };
      e[kind]++;
      e.last = Math.max(e.last, Date.parse(savedAt) || 0);
      m.set(k, e);
    };
    for (const f of this.facts()) bump(f.entity, "facts", f.savedAt);
    for (const n of this.notes()) for (const e of n.entities) bump(e, "notes", n.savedAt);
    return [...m.values()].sort((a, b) => b.last - a.last).map(({ entity, facts, notes }) => ({ entity, facts, notes }));
  }

  /**
   * What `recall` returns, newest first: facts of the company asked for (every word of the name), of a year the period names
   * (in the column heading), and, when a topic is given, only those whose label, the line above it or its standard line share
   * a word with it; notes of that company (or saved with no company) that share a word with the topic.
   */
  query(q: FactQuery, limits = RECALL_LIMITS): { facts: Fact[]; notes: Note[] } {
    const years = q.period?.match(/\b(?:19|20)\d\d\b/g) ?? [];
    const topic = new Set(tokenize(q.topic ?? ""));
    const shares = (text: string) => topic.size === 0 || tokenize(text).some((w) => topic.has(w));
    const facts = this.facts()
      .filter((f) => !q.entity || entityMatches(q.entity, f.entity))
      .filter((f) => years.length === 0 || years.some((y) => f.column.includes(y)))
      .filter((f) => shares(`${f.label} ${f.context ?? ""} ${f.concept ? (conceptById(f.concept)?.title ?? "") : ""}`))
      .reverse()
      .slice(0, limits.facts);
    const notes = this.notes()
      .filter((n) => !q.entity || n.entities.length === 0 || n.entities.some((e) => entityMatches(q.entity!, e)))
      .filter((n) => shares(n.text))
      .reverse()
      .slice(0, limits.notes);
    return { facts, notes };
  }
}
