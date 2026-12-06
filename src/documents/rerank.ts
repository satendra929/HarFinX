// Page re-ranking helpers for `search` (PAGE_RERANK=on). The local chat model is asked, for each of BM25's top pages, "does this
// page contain the figure or fact the question needs?"; its yes-probability re-orders the list the tool shows. The score only
// changes the ORDER of a list of pointers: it is a number, never text, and nothing it says reaches the user or the model.
// The numbers here (a window of 1,500 characters around the best-matching line, depth 10) were chosen on the train companies
// by a rule fixed before the held-out run of an offline test on 115 filings questions. Pure: no I/O.

export const RERANK_DEPTH = 10; // BM25 candidates that are scored; five are shown
export const RERANK_CHARS = 1500; // characters of the page the scorer reads (a window around the best-matching line)
export const RERANK_QUESTION_CHARS = 600;
export const RERANK_INSTRUCTION = "Does the page contain the specific figure or fact needed to answer the question?";

const collapse = (s: string): string => s.replace(/\s+/g, " ");

/** The user's question as the scorer sees it: whitespace collapsed, at most 600 characters. */
export const questionForScoring = (question: string): string => collapse(question).trim().slice(0, RERANK_QUESTION_CHARS);

/**
 * What the scorer reads of a page: whitespace collapsed, a window of `chars` characters that starts a third of the window
 * before the best-matching line (the search snippet), or the start of the page when the line is not found.
 */
export function extractOf(pageText: string, snippet: string, chars: number = RERANK_CHARS): string {
  const text = collapse(pageText);
  const probe = collapse(snippet).slice(0, 60);
  const pos = probe ? text.indexOf(probe) : -1;
  if (pos < 0) return text.slice(0, chars);
  const start = Math.max(0, pos - Math.floor(chars / 3));
  return text.slice(start, start + chars);
}

/** The one request text of a scoring call. */
export const scoringPrompt = (question: string, extract: string): string =>
  `Question: ${question}\n\nPage: ${extract}\n\n${RERANK_INSTRUCTION} Answer with exactly one word: yes or no.`;

/**
 * The probability of "yes" among the first token's candidates (`yes`/`no`, any case), from the server's top log-probabilities.
 * Undefined when neither word is among them (the call is then a failure, never a guess).
 */
export function yesProbability(top: readonly { token?: unknown; logprob?: unknown }[]): number | undefined {
  let yes = 0;
  let no = 0;
  for (const x of top) {
    const word = String(x?.token ?? "").trim().toLowerCase();
    const p = Math.exp(Number(x?.logprob));
    if (!Number.isFinite(p)) continue;
    if (word === "yes") yes += p;
    else if (word === "no") no += p;
  }
  return yes + no > 0 ? yes / (yes + no) : undefined;
}

/** Best `shown` hits by score, highest first; equal scores keep their BM25 order (stable). */
export function orderPages<T>(hits: readonly T[], scores: readonly number[], shown: number): T[] {
  return hits
    .map((hit, i) => ({ hit, i, s: scores[i] ?? 0 }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, shown)
    .map((x) => x.hit);
}

/** What the scoring calls of one search used, as the server reported it (a call that failed reports nothing). */
export interface ScoreTokens {
  calls: number;
  input: number;
  output: number;
}

/**
 * `note` (failures only): a one-time line for the user, shown through the engine's printer (the model is not validated; scoring
 * was switched off). `tokens`: on a failure too, since pages scored before it still used tokens.
 */
export type ScoreResult = { ok: true; scores: number[]; ms: number; cached: number; tokens?: ScoreTokens } | { ok: false; error: string; ms: number; note?: string; tokens?: ScoreTokens };

/** Scores page extracts for one question (src/pageScorer.ts). It never throws: a failure is a result, and the search keeps BM25's order. */
export interface PageScoring {
  score(question: string, extracts: readonly string[], signal?: AbortSignal): Promise<ScoreResult>;
}

/** What `searchTool` needs to re-rank; absent means the tool behaves exactly as it always did. */
export interface SearchRerank {
  scorer: PageScoring;
  /** The user's words of the question being answered. */
  question: () => string;
  /** Audit events (`page_rerank`, `page_rerank_error`). */
  onEvent?: (type: string, data: Record<string, unknown>) => void;
  /** A dim line for the user, through the engine's printer: a one-time note from the scorer, or how long ranking took. */
  note?: (line: string) => void;
}
