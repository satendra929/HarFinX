// Cost control for eval runs on a paid remote model (Amazon Bedrock): what an attempt cost, when a run must stop, how long to
// wait after a rate limit. Pure functions, except `scanSpend`, which only reads audit files. Nothing here writes or deletes.
// The run's budget is checked against the audit logs themselves (every attempt's file), never a running total kept in memory,
// so a retry, a resume, a killed child or a second start cannot hide spend. Prices are an estimate: the AWS bill is the truth.
import fs from "node:fs";
import path from "node:path";

/** Dollars per million tokens. */
export interface Rates {
  profile: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  asOf: string;
}

/** Ergo on Bedrock, US inference profile (the global profile is 10% cheaper), from the public price page; `asOf` is the date the prices were read. */
export const ERGO_US_RATES: Rates = { profile: "us.amazon.ergo-1.0", input: 1.1, output: 3.3, cacheRead: 0.033, cacheWrite: 1.375, asOf: "2026-12-02" };

export interface Tokens {
  input: number; // fresh prompt tokens (Pi's `input` leaves the cached part out)
  output: number; // includes hidden reasoning
  cacheRead: number;
  cacheWrite: number;
}
export const noTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export const addTokens = (a: Tokens, b: Tokens): Tokens => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite });

export const costOf = (t: Tokens, r: Rates): number => (t.input * r.input + t.output * r.output + t.cacheRead * r.cacheRead + t.cacheWrite * r.cacheWrite) / 1e6;

// ---- limits of a remote run (one place; the manifest records them) -----------------------------------------------------
/** Per question: input plus output tokens summed over its calls (see src/usage.ts `used`). It trips at about 135,000 (the check is made before a tool call), and the model then gets one more reply. */
export const REMOTE_QUESTION_TOKEN_CAP = 150_000;
export const REMOTE_TIMEOUT_MIN = 6;
export const MAX_ATTEMPTS = 3; // per question, and only after a rate limit
/** Expected spend per question, for the projection printed before a run. */
export const EXPECTED_USD_PER_QUESTION = 0.02;
/** An attempt that never wrote `run_end` (the child was killed): the call in flight is not in the log. A reply is capped at 16,384 tokens. */
export const KILLED_SURCHARGE_USD = 0.06;
export const EARLY_STOP_AFTER = 20; // questions done before the projection is trusted
export const EARLY_STOP_FACTOR = 1.25; // projected total above this times the budget stops the run
export const FAILURES_IN_A_ROW = 3;
export const BACKOFF_SECONDS = [60, 120, 240];

// ---- what one audit log cost -----------------------------------------------------------------------------------------
export type ErrorClass = "rate_limit" | "auth" | "other";

/** What a failed question's error text means. Only the class is stored: raw error text never goes into the ledger. */
export function classifyError(raw: string | undefined): ErrorClass | undefined {
  if (!raw) return undefined;
  const m = raw.toLowerCase();
  if (/\b429\b|too many requests|throttl|rate_limit|rate limit/.test(m)) return "rate_limit";
  if (/\b(?:401|403)\b|unauthorized|forbidden|api key|expired|invalid.*token/.test(m)) return "auth";
  return "other";
}

export interface AttemptSpend {
  tokens: Tokens;
  calls: number;
  /** Tokens at the rates, plus the killed-attempt surcharge. */
  costUsd: number;
  /** True when the log has a `run_end`; false for a killed child or an empty folder. */
  ended: boolean;
  outcome?: string;
  errorClass?: ErrorClass;
}

/** The spend of one session log (JSONL text): every model reply's usage, and the way the question ended. */
export function spendOfLog(text: string, rates: Rates): AttemptSpend {
  let tokens = noTokens();
  let calls = 0;
  let ended = false;
  let outcome: string | undefined;
  let error: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let r: any;
    try {
      r = JSON.parse(line);
    } catch {
      continue; // a killed child can leave a partial last line
    }
    if (r.type === "message" && r.message?.role === "assistant" && r.message.usage) {
      const u = r.message.usage;
      calls++;
      tokens = addTokens(tokens, { input: u.input ?? 0, output: u.output ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0 });
    } else if (r.type === "run_end") {
      ended = true;
      outcome = r.outcome;
      if (typeof r.error === "string") error = r.error;
    }
  }
  const costUsd = costOf(tokens, rates) + (ended ? 0 : KILLED_SURCHARGE_USD);
  return { tokens, calls, costUsd, ended, outcome, errorClass: classifyError(error) };
}

export interface RunSpend {
  costUsd: number;
  tokens: Tokens;
  calls: number;
  files: number;
  /** Logs with no `run_end` (killed or orphaned children). */
  unfinished: number;
}

/** Every `.jsonl` under a folder, however deep: all attempts of all questions, orphans included. A missing folder is zero. */
export function scanSpend(root: string, rates: Rates): RunSpend {
  const total: RunSpend = { costUsd: 0, tokens: noTokens(), calls: 0, files: 0, unfinished: 0 };
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".jsonl")) {
        const s = spendOfLog(fs.readFileSync(full, "utf8"), rates);
        total.costUsd += s.costUsd;
        total.tokens = addTokens(total.tokens, s.tokens);
        total.calls += s.calls;
        total.files++;
        if (!s.ended) total.unfinished++;
      }
    }
  };
  walk(root);
  return total;
}

// ---- when to stop ------------------------------------------------------------------------------------------------------
export interface StopInput {
  spent: number;
  budget: number;
  done: number; // questions finished (answered or not run) in this run, resumes included
  total: number;
  failuresInARow: number; // questions that ended in an error, a timeout or no log
  notRunInARow: number; // questions that stayed rate-limited after every attempt
  authFailed: boolean;
  stopFile: boolean;
  elapsedMs: number;
  maxMs: number; // 0 = no limit
}

/** The reason to stop before the next attempt, or undefined to go on. Checked before every question and every retry. */
export function decideStop(i: StopInput): string | undefined {
  if (i.stopFile) return "a STOP file is in the run folder";
  if (i.authFailed) return "the key was refused (401 or 403): check AWS_BEARER_TOKEN_BEDROCK, it may have expired";
  if (i.spent >= i.budget) return `the budget is spent ($${i.spent.toFixed(3)} of $${i.budget.toFixed(2)})`;
  if (i.failuresInARow >= FAILURES_IN_A_ROW) return `${FAILURES_IN_A_ROW} questions in a row ended in an error`;
  if (i.notRunInARow >= FAILURES_IN_A_ROW) return `${FAILURES_IN_A_ROW} questions in a row stayed rate-limited after every attempt`;
  if (i.maxMs > 0 && i.elapsedMs >= i.maxMs) return "the time limit is reached";
  if (i.done >= EARLY_STOP_AFTER && (i.spent / i.done) * i.total > EARLY_STOP_FACTOR * i.budget) {
    return `at this rate the run would cost about $${((i.spent / i.done) * i.total).toFixed(2)}, over ${EARLY_STOP_FACTOR} times the budget`;
  }
  return undefined;
}

/** Budget thresholds (as fractions) passed by a new spend: for the 50% and 80% warnings. */
export function crossedWarnings(before: number, after: number, budget: number, marks = [0.5, 0.8]): number[] {
  return marks.filter((m) => before < m * budget && after >= m * budget);
}

/** Seconds to wait after the given rate-limited attempt (1-based); the last value repeats. */
export const backoffSeconds = (attempt: number): number => BACKOFF_SECONDS[Math.min(Math.max(attempt, 1), BACKOFF_SECONDS.length) - 1];

// ---- pacing --------------------------------------------------------------------------------------------------------------
export interface Pacing {
  pauseS: number; // seconds between questions now
  clean: number; // questions in a row without a rate limit
}
export const PAUSE_CEILING_S = 120;
export const CLEAN_TO_RESET = 5;

/** The pause doubles after a rate limit and returns to the base after five clean questions. */
export function nextPacing(p: Pacing, base: number, event: "rate_limited" | "clean"): Pacing {
  if (event === "rate_limited") return { pauseS: Math.min(Math.max(p.pauseS, base, 1) * 2, PAUSE_CEILING_S), clean: 0 };
  const clean = p.clean + 1;
  return clean >= CLEAN_TO_RESET ? { pauseS: base, clean: 0 } : { pauseS: p.pauseS, clean };
}

// ---- a fixed random order --------------------------------------------------------------------------------------------
/** The same ids in an order that depends only on the seed (so a resume and a repeat run agree, and an early slice is not an id-ordered one). */
export function seededOrder<T>(items: readonly T[], seed: string): T[] {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 3432918353), (h = (h << 13) | (h >>> 19));
  let s = h >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ---- the run lock ------------------------------------------------------------------------------------------------------
export interface LockState {
  pid: number;
  startedAt: string;
  state: "running" | "finished";
}

/** True when the lock text names a process that is still alive and not finished. */
export function lockHeld(text: string | undefined, isAlive: (pid: number) => boolean): boolean {
  if (!text) return false;
  try {
    const l = JSON.parse(text) as LockState;
    return l.state === "running" && Number.isInteger(l.pid) && isAlive(l.pid);
  } catch {
    return false;
  }
}
