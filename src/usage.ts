// Token usage: what the model calls of one question and of one session (a start of the harness) used, and the token
// limits (TOKEN_LIMIT_QUESTION, TOKEN_LIMIT_SESSION). Pure; the engine keeps the two tallies and feeds them at the end of
// every reply and after every page-scoring call.
// "Input" here means every prompt token, cached or not (Pi's own `input` leaves the cached part out); `cached` is the
// cached share of it. "Output" includes reasoning. Limits count input, output and page scoring alike.
import { compactTokens, promptTokens, type TokenUsage } from "./contextFit.ts";

/** The part of a Pi reply's `usage` read here. */
export interface ReplyUsage extends TokenUsage {
  output?: number;
  reasoning?: number;
  cost?: { total?: number };
}

export interface Tally {
  /** Questions sent (the session tally only). */
  questions: number;
  /** Model replies that reached the model. */
  calls: number;
  input: number;
  cached: number;
  output: number;
  /** Of output, where the provider reports it. */
  reasoning: number;
  /** Replies stopped while streaming: the model server reports their tokens only at the end, so they are not counted. */
  cutOff: number;
  /** Pi's estimate from the model's price table; 0 when the model has none. */
  cost: number;
  /** Page re-rank calls (PAGE_RERANK, src/pageScorer.ts). */
  scoring: { calls: number; input: number; output: number };
}

export const emptyTally = (): Tally => ({ questions: 0, calls: 0, input: 0, cached: 0, output: 0, reasoning: 0, cutOff: 0, cost: 0, scoring: { calls: 0, input: 0, output: 0 } });

/**
 * Adds one finished reply. A reply with no usage at all is either cut off while streaming (stopReason "aborted": it reached
 * the model, its tokens are unknown) or the stand-in Pi writes for a request that failed (not a model call: nothing added).
 */
export function addReply(t: Tally, m: { usage?: ReplyUsage; stopReason?: string }): void {
  const u = m.usage;
  const input = promptTokens(u);
  const output = u?.output ?? 0;
  if (input + output === 0) {
    if (m.stopReason === "aborted") {
      t.calls++;
      t.cutOff++;
    }
    return;
  }
  t.calls++;
  t.input += input;
  t.cached += u?.cacheRead ?? 0;
  t.output += output;
  t.reasoning += u?.reasoning ?? 0;
  t.cost += u?.cost?.total ?? 0;
}

export function addScoring(t: Tally, tokens: { calls: number; input: number; output: number }): void {
  t.scoring.calls += tokens.calls;
  t.scoring.input += tokens.input;
  t.scoring.output += tokens.output;
}

/** What the limits count. */
export const used = (t: Tally): number => t.input + t.output + t.scoring.input + t.scoring.output;

/** Whole tokens; 0 is no limit. */
export interface TokenLimits {
  question: number;
  session: number;
}
export type LimitScope = "question" | "session";

/**
 * The limit that is reached once `next` more tokens are used, if any. Before a tool runs, `next` is the last prompt of the
 * question (the next prompt is at least that: a question's own messages are never trimmed); after a reply it is 0.
 */
export function limitReached(question: Tally, session: Tally, next: number, limits: TokenLimits): LimitScope | undefined {
  if (limits.question > 0 && used(question) + next >= limits.question) return "question";
  if (limits.session > 0 && used(session) + next >= limits.session) return "session";
  return undefined;
}

/** The guard's reason for a refused call (audit log and the guard line). */
export const limitReason = (scope: LimitScope, limits: TokenLimits): string => `token limit reached (${limits[scope].toLocaleString("en-US")} per ${scope})`;

const full = (n: number) => Math.round(n).toLocaleString("en-US");
const inOut = (t: Tally, k: (n: number) => string) => `${k(t.input)} in${t.cached ? ` (${k(t.cached)} cached)` : ""} · ${k(t.output)} out`;

/** The line under an answer: the question's tokens, the session's (chat only; in a one-off run they are the same), and the context meter. */
export function footerLine(question: Tally, session: Tally | undefined, meter: string | undefined): string {
  return [`tokens ${inOut(question, compactTokens)}`, ...(session ? [`session ${compactTokens(session.input)} in · ${compactTokens(session.output)} out`] : []), ...(meter ? [meter] : [])].join(" | ");
}

/** The /usage lines. `last` is the latest question's tally (undefined before the first); `context` the last call against the window. */
export function usageReport(session: Tally, last: Tally | undefined, context: { used: number; window: number } | undefined, limits: TokenLimits): string[] {
  const out = [`Session: ${session.questions} question${session.questions === 1 ? "" : "s"}, ${session.calls} model call${session.calls === 1 ? "" : "s"}`];
  out.push(`  input   ${full(session.input)} tokens${session.cached ? ` (${full(session.cached)} cached)` : ""}`);
  out.push(`  output  ${full(session.output)} tokens${session.reasoning ? ` (${full(session.reasoning)} reasoning)` : ""}`);
  if (session.scoring.calls) out.push(`  page scoring: ${session.scoring.calls} call${session.scoring.calls === 1 ? "" : "s"}, ${full(session.scoring.input)} in, ${full(session.scoring.output)} out`);
  if (session.cost > 0) out.push(`  estimated cost: $${session.cost < 0.01 ? session.cost.toFixed(4) : session.cost.toFixed(2)} (from the model's price table, not a bill)`);
  if (session.cutOff) out.push(`  ${session.cutOff} ${session.cutOff === 1 ? "reply was" : "replies were"} cut off while streaming: ${session.cutOff === 1 ? "its" : "their"} tokens are not fully counted`);
  if (last && session.questions) out.push(`Last question: ${inOut(last, full)}, ${last.calls} model call${last.calls === 1 ? "" : "s"}${last.scoring.calls ? `, page scoring ${full(last.scoring.input + last.scoring.output)}` : ""}`);
  if (context && context.window > 0) out.push(`Context at the last call: ${full(context.used)} of ${full(context.window)} tokens (${Math.round((100 * context.used) / context.window)}%)`);
  const set = [
    ...(limits.question > 0 ? [`question ${full(limits.question)}`] : []),
    ...(limits.session > 0 ? [`session ${full(limits.session)} (${full(Math.max(0, limits.session - used(session)))} left)`] : []),
  ];
  out.push(`Limits: ${set.length ? set.join(" · ") : "none (TOKEN_LIMIT_QUESTION, TOKEN_LIMIT_SESSION)"}`);
  return out;
}
