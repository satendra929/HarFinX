// The provenance count for the audit log: after each answer, which figures of the question's assistant text can be traced to
// the file the model read, the user's question or the calculator (src/provenance.ts), and which cannot. Log only: it never
// changes, blocks or adds to an answer (the figure gate, src/gate.ts, decides what is shown). "Traced" means traceable, not correct.
import type { Checked, Class } from "./provenance.ts";
import { questionStart } from "./hold.ts";

export interface CheckSummary {
  /** Numbers that are figures: S + U + C + X (years, list numbers and other non-figures are left out). */
  figures: number;
  counts: Record<Class, number>;
  /** Distinct unverified figures as written, with a snippet of the surrounding answer text. */
  unverified: { raw: string; context: string }[];
}

/** The assistant text of the current question: text blocks of every assistant message after the user message that started it. */
export function answerTextSince(messages: readonly unknown[]): string {
  const list = messages as { role?: string; content?: unknown }[];
  return list
    .slice(questionStart(list) + 1)
    .filter((m) => m?.role === "assistant" && Array.isArray(m.content))
    .flatMap((m) => m.content as { type?: string; text?: unknown }[])
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n");
}

export function summarizeCheck(checked: Checked[]): CheckSummary {
  const counts: Record<Class, number> = { S: 0, U: 0, C: 0, K: 0, X: 0 };
  const unverified = new Map<string, string>();
  for (const c of checked) {
    counts[c.cls]++;
    if (c.cls === "X" && !unverified.has(c.token.raw)) unverified.set(c.token.raw, c.context);
  }
  return {
    figures: counts.S + counts.U + counts.C + counts.X,
    counts,
    unverified: [...unverified].map(([raw, context]) => ({ raw, context })),
  };
}
