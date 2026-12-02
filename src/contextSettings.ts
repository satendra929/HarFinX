// Settings for the conversation memory trim (src/context.ts): named levels, each a preset of numbers, plus a choice
// that follows the model's context window. Pure: parsing and resolving only.

import { DEFAULT_LIMITS } from "./guard.ts";
import { readOne, type SettingsReader } from "./switches.ts";

export type ContextLevel = "strict" | "balanced" | "lenient";
export type ContextMode = ContextLevel | "auto" | "off";
export const CONTEXT_MODES: readonly ContextMode[] = ["auto", "strict", "balanced", "lenient", "off"];

export interface ContextKnobs {
  /** The most of the window the earlier conversation may use (0 to 0.9). */
  historyShare: number;
  /** Finished questions kept whole (their large tool results shortened); older ones keep only question and answer. */
  recentGroups: number;
  /** The last finished question keeps its tool results whole when they fit. */
  keepPrevPages: boolean;
  /** A tool result of a finished question longer than this many characters is shortened to one line. */
  stubOver: number;
  /** Tokens kept free for the reply. */
  replyReserve: number;
  /** Estimator: characters per token. */
  charsPerToken: number;
  /** What older finished questions keep: question and answer ("qa"), or nothing ("none"). */
  olderForm: "qa" | "none";
  /** Show the dim line under an answer when the view was trimmed. */
  trimLine: boolean;
}

export const CONTEXT_LEVELS: Record<ContextLevel, ContextKnobs> = {
  // strict is for small windows (under 12,000 tokens), where a 4,096-token reserve would leave no room for any history
  strict: { historyShare: 0.2, recentGroups: 1, keepPrevPages: false, stubOver: 300, replyReserve: 2048, charsPerToken: 2.5, olderForm: "qa", trimLine: true },
  balanced: { historyShare: 0.25, recentGroups: 2, keepPrevPages: true, stubOver: 400, replyReserve: 4096, charsPerToken: 2.5, olderForm: "qa", trimLine: true },
  // above the per-result cap of the guard, so nothing is shortened
  lenient: { historyShare: 0.5, recentGroups: 4, keepPrevPages: true, stubOver: DEFAULT_LIMITS.maxOutputChars + 1000, replyReserve: 4096, charsPerToken: 2.5, olderForm: "qa", trimLine: true },
};

/** `auto` picks a level from the model's context window (tokens): below the first number strict, below the second balanced, else lenient. */
export const AUTO_BALANCED_FROM = 12_000;
export const AUTO_LENIENT_FROM = 48_000;

export interface ContextConfig {
  mode: ContextMode;
  /** Single settings given on their own; they win over the level's preset. */
  overrides: Partial<ContextKnobs>;
}

export interface ResolvedContext {
  mode: ContextMode;
  /** The level in force ("off": the full history is sent). */
  level: ContextLevel | "off";
  knobs: ContextKnobs;
  /** Names of the knobs set on their own. */
  overridden: (keyof ContextKnobs)[];
}

export function autoLevel(window: number): ContextLevel {
  if (!(window > 0)) return "balanced";
  return window < AUTO_BALANCED_FROM ? "strict" : window < AUTO_LENIENT_FROM ? "balanced" : "lenient";
}

export function resolveContext(cfg: ContextConfig, window: number): ResolvedContext {
  const level: ContextLevel | "off" = cfg.mode === "off" ? "off" : cfg.mode === "auto" ? autoLevel(window) : cfg.mode;
  const base = CONTEXT_LEVELS[level === "off" ? "balanced" : level];
  return { mode: cfg.mode, level, knobs: { ...base, ...cfg.overrides }, overridden: Object.keys(cfg.overrides) as (keyof ContextKnobs)[] };
}

/** CONTEXT_MEMORY and the single-knob settings, through the settings reader. A knob that is not set is left to the level's preset. */
export function readContextConfig(r: SettingsReader): ContextConfig {
  const mode = r.choice("CONTEXT_MEMORY", CONTEXT_MODES, "auto");
  const knobs: Partial<ContextKnobs> = {
    historyShare: r.num("CONTEXT_HISTORY_SHARE", 0.05, 0.9, undefined),
    recentGroups: r.int("CONTEXT_RECENT_GROUPS", 0, 20, undefined),
    keepPrevPages: r.onOff("CONTEXT_KEEP_PREV_PAGES", undefined),
    stubOver: r.int("CONTEXT_STUB_OVER", 100, 100_000, undefined),
    replyReserve: r.int("CONTEXT_REPLY_RESERVE", 512, 100_000, undefined),
    charsPerToken: r.num("CONTEXT_CHARS_PER_TOKEN", 1, 6, undefined),
    olderForm: r.choice("CONTEXT_OLDER_FORM", ["qa", "none"] as const, undefined),
    trimLine: r.onOff("CONTEXT_TRIM_LINE", undefined),
  };
  const overrides = Object.fromEntries(Object.entries(knobs).filter(([, v]) => v !== undefined)) as Partial<ContextKnobs>;
  return { mode, overrides };
}

/** The context settings from these variables alone (tests, and engines built without the CLI). A bad value stops with every problem named. */
export const parseContextConfig = (env: Record<string, string | undefined>): ContextConfig => readOne(readContextConfig, env);
