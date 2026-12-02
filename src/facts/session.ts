// Saved facts during one engine's life: what an answer's citations give (src/facts/rows.ts) saved at once (auto) or kept for
// /facts save (ask), the /facts and /remember commands, and the companies a note is saved for. The engine owns the answer and
// the screen; this owns the store's side. Lines it returns are plain text: the engine dims them and makes them terminal-safe.
import type { DocStore } from "../documents/store.ts";
import type { Decision } from "../refs.ts";
import { oneLine } from "../feedback.ts";
import { citedRows } from "./rows.ts";
import { NOTE_MAX, sameFact, type FactRow, type FactsMode, type FactStore } from "./store.ts";

/** Facts waiting for /facts save (the oldest go first), and the entries /facts lists. */
const PENDING_MAX = 20;
const LATEST_SHOWN = 10;

export const FACTS_OFF = "Saved facts are off. Set FACTS=ask (you approve each save) or FACTS=auto in .env; they need file access.";

export interface FactsSessionOptions {
  mode: FactsMode;
  store: FactStore;
  docs: DocStore;
  /** False for a one-off question: nothing can be saved later, so ask mode proposes nothing. */
  chat: boolean;
  /** `recall` was offered at startup (the store had entries). */
  recallOn: boolean;
  record(type: string, data: Record<string, unknown>): void;
}

export type FactsSession = ReturnType<typeof createFactsSession>;

const factLine = (f: FactRow): string => `${f.entity} · ${f.context ? `${f.context} ` : ""}${f.label} · ${f.column} · ${f.value}${f.units ? ` ${f.units}` : ""} · ${f.file} p.${f.page}`;
const plural = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;

export function createFactsSession(o: FactsSessionOptions) {
  const { store, record } = o;
  let pending: FactRow[] = [];
  const entities = new Set<string>(); // the companies of the files cited or recalled in this conversation: a note is saved for them

  return {
    /**
     * The facts of the answer just shown, each with its filing: the company printed on the cover and the file's hash. A file whose
     * cover names no company gives none (a wrong company is worse than none). Returns the line to show under the answer, if any.
     */
    async collect(decisions: readonly Decision[]): Promise<string | undefined> {
      const cited = citedRows(decisions);
      if (cited.length === 0) return undefined;
      const filings = new Map<string, Pick<FactRow, "entity" | "sha256"> | undefined>();
      for (const file of new Set(cited.map((r) => r.file))) {
        try {
          const company = (await o.docs.cover(file))?.company;
          filings.set(file, company ? { entity: company, sha256: await o.docs.sha256(file) } : undefined);
        } catch {
          filings.set(file, undefined); // unreadable now: no facts from it
        }
      }
      const rows: FactRow[] = cited.flatMap((r) => {
        const f = filings.get(r.file);
        return f ? [{ ...f, ...r }] : [];
      });
      for (const r of rows) entities.add(r.entity);
      if (o.mode === "ask" && !o.chat) return undefined;
      const fresh = rows.filter((r) => !store.has(r) && !pending.some((p) => sameFact(p, r)));
      if (fresh.length === 0) return undefined;
      if (o.mode === "auto") {
        const saved = store.addFacts(fresh, "auto");
        if (saved.length === 0) return undefined;
        record("fact_saved", { origin: "auto", ids: saved.map((f) => f.id) });
        return `[facts] saved ${plural(saved.length, "fact")}: ${saved.map((f) => f.id).join(", ")} (/facts forget <id> removes one)`;
      }
      pending = [...pending, ...fresh].slice(-PENDING_MAX);
      record("facts_proposed", { count: fresh.length, waiting: pending.length, facts: fresh.map((f) => ({ entity: f.entity, label: f.label, column: f.column, value: f.value, file: f.file, page: f.page })) });
      return `[facts] ${plural(fresh.length, "fact")} can be saved: /facts save (/facts shows them)`;
    },

    /** The companies of the facts `recall` returned: a note saved later is for them too. */
    recalled(names: readonly string[]): void {
      for (const x of names) entities.add(x);
    },

    /** /facts: what is saved and what waits; /facts save [n|all]; /facts forget <id>. */
    command(arg: string, say: (line: string) => void): void {
      const [verb = "", ...rest] = arg.trim().split(/\s+/).filter(Boolean);
      const what = rest.join(" ");
      try {
        if (verb === "") {
          say(`Saved facts (FACTS=${o.mode}): ${plural(store.facts().length, "fact")} and ${plural(store.notes().length, "note")} in ${store.file}${store.skipped ? ` (${store.skipped} unreadable lines skipped)` : ""}`);
          for (const e of store.byEntity()) say(`  ${e.entity}: ${plural(e.facts, "fact")}, ${plural(e.notes, "note")}`);
          const latest = [...store.facts(), ...store.notes()].sort((a, b) => a.savedAt.localeCompare(b.savedAt)).slice(-LATEST_SHOWN);
          if (latest.length) say("Latest:");
          for (const e of latest) say(`  ${e.id}  ${e.kind === "fact" ? `${factLine(e)}${e.origin === "auto" ? "  (auto)" : ""}` : `"${oneLine(e.text, 100)}"`}`);
          if (pending.length) say("Waiting to be saved (/facts save, or /facts save 1,3):");
          pending.forEach((f, i) => say(`  ${i + 1}. ${factLine(f)}`));
          if (!o.recallOn && store.size() > 0) say("recall is offered from the next start of the harness (the tools are fixed when it starts).");
          return;
        }
        if (verb === "save") {
          if (pending.length === 0) return say("Nothing is waiting to be saved.");
          const picks = what === "" || what === "all" ? pending.map((_, i) => i + 1) : what.split(/[\s,]+/).map(Number);
          if (picks.some((k) => !Number.isInteger(k) || k < 1 || k > pending.length)) return say(`Use /facts save, /facts save all or numbers from 1 to ${pending.length}.`);
          const chosen = pending.filter((_, i) => picks.includes(i + 1));
          const saved = store.addFacts(chosen, "ask");
          pending = pending.filter((f) => !chosen.includes(f));
          record("fact_saved", { origin: "ask", ids: saved.map((f) => f.id) });
          return say(`[facts] saved ${saved.length}: ${saved.map((f) => f.id).join(", ") || "all were saved already"}`);
        }
        if (verb === "forget" && /^[fn]\d+$/.test(what)) {
          const done = store.forget(what);
          record("fact_forgotten", { id: what, done });
          return say(done ? `[facts] forgot ${what}` : `There is no saved entry ${what}.`);
        }
        say("Use /facts, /facts save [n|all] or /facts forget <id> (an id such as f3 or n1).");
      } catch (err) {
        record("facts_error", { stage: verb || "list", error: err instanceof Error ? err.message : String(err) });
        say(`[facts] ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    /** /remember <text>: the user's own words, saved for the companies of this conversation. */
    remember(text: string, say: (line: string) => void): void {
      const t = text.trim();
      if (!t) return say("Use /remember <your note>, for example /remember margin fell on freight, not price.");
      if (t.length > NOTE_MAX) return say(`A note is at most ${NOTE_MAX} characters (this one has ${t.length}).`);
      try {
        const n = store.addNote(t, [...entities]);
        record("note_saved", { id: n.id, text: n.text, entities: n.entities });
        say(`[facts] saved note ${n.id}${n.entities.length ? ` for ${n.entities.join(", ")}` : ""}`);
      } catch (err) {
        record("facts_error", { stage: "note", error: err instanceof Error ? err.message : String(err) });
        say(`[facts] the note could not be saved: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    /** /new: what was waiting and the companies of the conversation go. */
    reset(): void {
      pending = [];
      entities.clear();
    },
  };
}
