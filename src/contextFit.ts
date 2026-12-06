// Warns when a prompt is close to the model's context window. A local model server (Ollama) cuts a prompt that does not
// fit without saying so, and the oldest text, which can include instructions, is what goes; a cloud API refuses it instead.
// Reports only; changes nothing.

/** Share of the window at which a prompt counts as "near the limit". */
export const NEAR_LIMIT = 0.95; // raised from 0.8: reading three pages per question uses about 65% of a 16k window

export interface TokenUsage {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
}

/** Prompt size of one model call: the reported input plus any cached part of the prompt. */
export function promptTokens(usage: TokenUsage | undefined): number {
  return (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
}

/** A token count in a few characters: 950, 7.4k, 1.05M. */
export function compactTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export interface ContextWarning {
  used: number;
  window: number;
  text: string;
}

export interface ContextMeter {
  percent: number;
  /** Tokens of the last call (prompt plus reply) and the window they are measured against. */
  used: number;
  window: number;
  /** At or past the near-limit share: the caller shows it as a warning. */
  high: boolean;
  text: string;
}

/**
 * How full the conversation is after a question: the last call's prompt plus the reply it wrote, which is about what
 * the next question starts from. Undefined when there is no usable figure. `chat` adds the way out (/new).
 */
export function contextMeter(usage: TokenUsage | undefined, window: number, chat = false): ContextMeter | undefined {
  const used = promptTokens(usage) + (usage?.output ?? 0);
  if (!(window > 0) || !(used > 0)) return undefined;
  const percent = Math.min(999, Math.round((100 * used) / window));
  const high = used >= NEAR_LIMIT * window;
  const base = `context ${percent}% (${compactTokens(used)} of ${compactTokens(window)})`;
  return {
    percent,
    used,
    window,
    high,
    text: high ? `${base}: near the limit${chat ? "; /new starts a fresh conversation" : ""}` : base,
  };
}

/** A warning when the call's prompt used at least NEAR_LIMIT of the window; otherwise undefined. */
export function contextWarning(usage: TokenUsage | undefined, window: number): ContextWarning | undefined {
  const used = promptTokens(usage);
  if (!(window > 0) || used < NEAR_LIMIT * window) return undefined;
  return {
    used,
    window,
    text: `[context] this step's prompt used ${used} of ${window} tokens. Near the limit the model may lose the oldest text (a local server drops it silently, a cloud API refuses the prompt); ask a narrower question, start a fresh conversation with /new, or (a local model) raise its context window.`,
  };
}
