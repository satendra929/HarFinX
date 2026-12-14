// Events: what a program that hosts the engine (a UI, a test) is told while a question runs. The engine reports each of them
// beside the line it prints, never instead of it, so the terminal output is the same with or without a listener.
//
// The text in an event is the text the terminal shows, without colour codes: the settled answer keeps its citation marks as
// plain "[1]" in the text, and the references arrive as the lines printed under it. Working drafts and the model's raw
// replies are never an event. A listener must only note what it is told (and hand it on): it runs inside the engine's own
// event loop, and an error it throws is swallowed.

import type { Tally } from "./usage.ts";

export const EVENT_VERSION = 1;

interface Base {
  v: typeof EVENT_VERSION;
  /** Rises by one with every event of the engine. */
  seq: number;
  ts: string;
  /** The question's number in this engine (the first is 1), counting a question refused at once by the session's token limit. */
  question: number;
}

/** Tokens used by the model calls of a question or a session (page-scoring calls are left out of these counts). */
export interface TokenCounts {
  calls: number;
  /** Every prompt token, cached or not. */
  input: number;
  /** The cached part of input. */
  cached: number;
  /** Includes reasoning. */
  output: number;
  reasoning: number;
  /** The price table's estimate; 0 when the model has none. */
  cost: number;
}

export const tokenCounts = (t: Tally): TokenCounts => ({ calls: t.calls, input: t.input, cached: t.cached, output: t.output, reasoning: t.reasoning, cost: t.cost });

/** One citation entry under an answer, with what a host needs to tell it from the other kinds. `lines` are the entry's own printed lines. */
export type ReferenceItem =
  /** A figure printed on a page: its file and page, and the matched rows. */
  | { kind: "page"; ref: number; file: string; page?: number; lines: string[] }
  /** A figure the calculator made: the formula, and the numbers of the entries its inputs came from. */
  | { kind: "calculation"; ref: number; inputsFrom: number[]; lines: string[] };

export type EventBody =
  /** A status line while the question works: a tool call, the pages a search listed, "thinking…", "writing…", a guard line. */
  | { type: "progress"; text: string; warn?: true }
  /** Model text that reached the screen. `kind` "answer" is the settled answer (checked, with its marks); "partial" and "reasoning" are text shown because the question ended early. The fixed lines the terminal adds ("withheld", "left out") are not in `text`: `withheld` and `redacted` (sentences left out) say so, and a host words them itself. */
  | { type: "answer"; kind: "answer" | "partial" | "reasoning"; text: string; withheld: boolean; redacted: number }
  /**
   * The numbered references under an answer. `lines` is the whole list as printed (one string per line). The same text comes cut
   * up: `items` (the citations, in order), `notListed` (lines saying a figure is on too many pages to list, as printed) and `note`
   * (the fixed closing line, which is about the list and not a citation), so `[...items.flatMap(i => i.lines), ...notListed, note]`
   * equals `lines`.
   */
  | { type: "references"; lines: string[]; items: ReferenceItem[]; notListed: string[]; note: string }
  /** A line printed under the answer: a warning, a limit, "the answer is incomplete", the token line. */
  | { type: "note"; text: string; warn?: true }
  /** After an answer that ended normally: the tokens of the question and (in a chat) of the session, and how full the model's window is after the last call. A limit of 0 is off. */
  | { type: "usage"; model: string; questionTokens: TokenCounts; sessionTokens: TokenCounts | null; context?: { used: number; window: number; percent: number; high: boolean }; limits: { question: number; session: number } }
  /** The question is over. `message` is what the terminal prints on stderr when it did not end well. */
  | { type: "question_end"; outcome: "ok" | "error" | "aborted" | "guard_tripped" | "runaway"; message?: string };

export type HarnessEvent = Base & EventBody;
export type EventSink = (event: HarnessEvent) => void;

/** Text as the terminal shows it, without colour codes and links (the engine's own styling only; model text had its escapes removed before). */
export function plainText(s: string): string {
  return s.replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;]*m/g, "");
}

/**
 * Sends events to the sink, in order. The body is built inside the guard and only when there is a sink, so building it can
 * never fail a question; a sink that throws (or returns a promise that rejects) changes nothing, and `onFailure` hears about the
 * first such failure.
 */
export function createEmitter(sink: EventSink | undefined, question: () => number, onFailure: (error: unknown) => void): (body: () => EventBody) => void {
  let seq = 0;
  let failed = false;
  const fail = (err: unknown): void => {
    if (failed) return;
    failed = true;
    try {
      onFailure(err);
    } catch {
      // nothing to do: the audit log has its own failure path
    }
  };
  return (body) => {
    if (!sink) return;
    try {
      const sent: unknown = sink({ ...body(), v: EVENT_VERSION, seq: ++seq, ts: new Date().toISOString(), question: question() }); // the envelope last: a body field with its name can never replace it
      if (sent && typeof (sent as { then?: unknown }).then === "function") (sent as Promise<unknown>).then(undefined, fail);
    } catch (err) {
      fail(err);
    }
  };
}
