// Read-only tool: facts and notes saved in earlier chats (src/facts/store.ts). A saved fact is a pointer, never a source: each
// one is checked on its page as the file is now (same file hash, and a row with its label and its value under its column), and
// only then is that row returned the way get_line_item returns one, as printed and with the page's lines as structured content,
// so the ledger cites the figure to the live page. What the model reads about it (the filing, the units, the row) comes from the
// live file, not from the store. A fact whose file is gone or changed comes back as a count, with no figure. Notes are the
// user's own words, shown as such; they feed nothing to the ledger, so a figure in a note is not a source.
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { DocStore } from "../documents/store.ts";
import type { PageVisits } from "../documents/visits.ts";
import { describeIdentity } from "../documents/identity.ts";
import { pageLines } from "../documents/pages.ts";
import { printedLabelOf } from "../documents/printed.ts";
import { shownContent, type ShownText } from "../shown.ts";
import { findRow } from "../facts/rows.ts";
import { RECALL_LIMITS, type Fact, type FactStore, type FactQuery } from "../facts/store.ts";

/** Saved company names in the tool description: at most this many, most recent first. */
const NAMES_LISTED = 8;
/** Saved facts looked at per call, so that facts of changed files do not crowd out usable older ones. */
const LOOK_AT = RECALL_LIMITS.facts * 3;

export const NOTES_HEAD = "Notes (the user's own words from earlier chats; not a source: find a figure on a page or calculate it before you state it):";

export function recallTool(store: FactStore, docs: DocStore, visits?: PageVisits): AgentTool<any> {
  const names = store.byEntity().slice(0, NAMES_LISTED).map((e) => e.entity);
  return {
    name: "recall",
    label: "Recall saved facts",
    description:
      "Look up facts and notes saved in earlier chats, by company, period or topic (all optional). Each saved fact is checked on its page first and comes back as the row printed there, which you may quote like a page you read. " +
      `Saved companies: ${names.join("; ") || "none yet"}.`,
    parameters: {
      type: "object",
      properties: {
        entity: { type: "string", description: "Company name, or part of it" },
        period: { type: "string", description: "A year such as 2022" },
        topic: { type: "string", description: "Words of the line or subject, such as net sales" },
      },
      additionalProperties: false,
    },
    execute: async (_toolCallId, params: FactQuery, signal) => {
      const q: FactQuery = {};
      for (const k of ["entity", "period", "topic"] as const) if (typeof params?.[k] === "string" && params[k]!.trim()) q[k] = params[k]!.trim();
      const { facts, notes } = store.query(q, { facts: LOOK_AT, notes: RECALL_LIMITS.notes });
      // Each file is hashed once and parsed once per call, whatever number of facts it holds. Undefined: gone or unreadable.
      const once = <T,>(m: Map<string, Promise<T | undefined>>, key: string, make: () => Promise<T>): Promise<T | undefined> => {
        let p = m.get(key);
        if (!p) {
          p = make().catch(() => {
            if (signal?.aborted) throw new Error("stopped");
            return undefined;
          });
          m.set(key, p);
        }
        return p;
      };
      const hashes = new Map<string, Promise<string | undefined>>();
      const opened = new Map<string, Promise<{ pages: readonly string[]; filing: string } | undefined>>();
      const open = async (f: Fact) => {
        if ((await once(hashes, f.file, () => docs.sha256(f.file, signal))) !== f.sha256) return undefined; // changed since it was saved
        return once(opened, f.file, async () => ({ pages: (await docs.pdf(f.file, signal)).pages, filing: describeIdentity(await docs.cover(f.file, signal)) || f.entity }));
      };
      const shown: ShownText[] = [];
      const blocks = new Map<string, { head: string[]; saved: string[] }>(); // one block per row, with every saved value of it
      const usable: Fact[] = [];
      const stale: string[] = [];
      for (const f of facts) {
        if (usable.length >= RECALL_LIMITS.facts) break;
        signal?.throwIfAborted();
        const file = await open(f);
        const text = file?.pages[f.page - 1];
        const found = text === undefined ? undefined : findRow(pageLines(text), f);
        if (!file || !found) {
          stale.push(f.id);
          continue;
        }
        usable.push(f);
        const key = `${f.file}#${f.page}#${found.row.line}`;
        const block = blocks.get(key);
        if (block) {
          block.saved.push(`  Saved ${f.id}: ${f.column} -> ${f.value}`);
          continue;
        }
        const { row, table } = found;
        const printed = printedLabelOf(file.pages, f.page);
        visits?.opened(f.file, f.page, "passage");
        shown.push({ label: `${f.file} p.${f.page}`, text: row.text, meta: { file: f.file, page: f.page, pageLines: table.lines, lineOffset: row.line, ...(printed ? { printed } : {}) } });
        blocks.set(key, {
          head: [`${file.filing} · ${f.file} page ${f.page}`, ...(table.units ? [`  ${table.units}`] : []), `  Columns: ${table.columns.map((c) => c.heading).join(" | ")}`, `  Row as printed: ${row.text}`],
          saved: [`  Saved ${f.id}: ${f.column} -> ${f.value}`],
        });
      }
      const n = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;
      const head = usable.length || notes.length ? `[recall: ${n(usable.length, "saved fact")} checked on the page; ${n(notes.length, "note")}]` : "[recall: nothing saved matches; search the files as usual]";
      const parts = [head, ...[...blocks.values()].map((b) => [...b.head, ...b.saved].join("\n"))];
      if (stale.length) parts.push(`[${n(stale.length, "saved fact")} could not be used: the file is not in the workspace or has changed]`);
      if (notes.length) parts.push(NOTES_HEAD, ...notes.map((x) => `- ${x.id} (${x.savedAt.slice(0, 10)}): ${x.text}`));
      return {
        content: [{ type: "text", text: parts.join("\n") }],
        details: { query: q, facts: usable.map((f) => f.id), stale, notes: notes.map((x) => x.id), entities: [...new Set(usable.map((f) => f.entity))] },
        ...(shown.length ? { structuredContent: shownContent(shown) } : {}),
      };
    },
  };
}
