// The harness's settings: every variable is read here, once, through the one reader (src/switches.ts), from the environment,
// else the project's .env, else the default. Nothing else in the harness reads the environment for a setting.
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { DEFAULT_OLLAMA_MODEL, resolveModel } from "./modelChoice.ts";
import { readContextConfig, type ContextConfig } from "./contextSettings.ts";
import { readOne, SettingsReader, type SettingInfo } from "./switches.ts";
import { checkWorkspaceName, PROJECT_ROOT } from "./workspace.ts";

export type Provider = "ollama" | "anthropic" | "bedrock";

export interface Config {
  provider: Provider;
  ollamaModel: string;
  ollamaBaseUrl: string;
  /** The context window the harness assumes for local models, in tokens. Read from OLLAMA_CONTEXT_LENGTH, the same variable the Ollama server uses, so the two cannot drift apart. */
  ollamaContext: number;
  /** OLLAMA_TEMPERATURE: sent with every request to a local model; undefined leaves the model's own default. */
  ollamaTemperature?: number;
  anthropicModel: string;
  anthropicApiKey: string;
  /** ANTHROPIC_OAUTH_TOKEN or ANTHROPIC_AUTH_TOKEN is set (environment or .env): the Anthropic provider refuses to start (src/model.ts). */
  subscriptionTokenSet: boolean;
  /** BEDROCK_MODEL: an inference-profile id of Amazon Bedrock (the profile prefix, `us.` or `global.`, is part of it). Checked in src/model.ts. */
  bedrockModel: string;
  /** BEDROCK_REGION: the AWS Region of the Bedrock endpoint. Checked in src/model.ts. */
  bedrockRegion: string;
  /** AWS_BEARER_TOKEN_BEDROCK: a Bedrock API key. Never shown or logged. */
  bedrockApiKey: string;
  /** WORKSPACES_DIR: the folder that holds the workspaces, one subfolder each (the terminal opens one, the web page lists them). */
  workspacesDir: string;
  /** The folder the terminal chat opens: WORKSPACE_DIR, else WORKSPACES_DIR/default, or WORKSPACES_DIR/<name> after --workspace. */
  workspaceDir: string;
  /** UI_PORT: the port of the web page (npm start -- --ui); 0 picks a free one. */
  uiPort: number;
  auditDir: string;
  calcShape: "steps" | "expr";
  /** CALC_DISPLAY=exact: a plain calculator step with no dp is shown with 12 significant digits, as before the readable default (rollback switch). */
  calcDisplay: "readable" | "exact";
  /** RATIO_GUIDANCE=on (default off until measured): two sentences about flow-to-balance ratios are added to the system prompt (src/engine.ts RATIO_PROMPT). */
  ratioGuidance: boolean;
  /** CALC_REFUSE=off: a calculator call that uses a number not printed on a page read, not in the question and not an earlier result is run anyway with a warning, as before (rollback switch). */
  calcRefuse: boolean;
  /** EMPTY_REPLY_NUDGE=off: the retry of an empty reply repeats the identical context instead of sending the fixed nudge (rollback switch; only for a model with no thinking-off switch). */
  emptyReplyNudge: boolean;
  /** FILE_LIST_FIRST=off: do not put the file list in the first message (for A/B runs). */
  fileListFirst: boolean;
  /** STATEMENT_TOOL=on: add the get_line_item tool and its prompt sentence. Experimental, off by default. */
  statementTool: boolean;
  /** FIGURE_FALLBACK: what happens to a figure that cannot be cited after the one repair: `redact` (default) removes the sentence, `warn` prints the answer and a warning line. */
  figureFallback: "redact" | "warn";
  /** READ_MIN_PAGES (0 to 5, default 3; 0 is off): an answer built on fewer distinct pages gets one message naming the next pages the search listed (src/readcheck.ts). */
  readMinPages: number;
  /** READ_SEARCH_FIRST=on (default off): also ask for a search when a long answer was given with no search in the question and the conversation is about a file. Costs a second reply and a search; no measured quality gain yet. */
  readSearchFirst: boolean;
  /** PAGE_RERANK=on (default off): `search` asks the chat model to re-rank BM25's top ten pages and shows the best five (src/documents/rerank.ts). Local Ollama model only; costs about 5 seconds per search. */
  pageRerank: boolean;
  /** SKILLS_DIR (default "skills", inside the project; "off" disables): the folder of skills (src/skills/). */
  skillsDir: string;
  /** SKILLS_DIR was set by the user, so a missing folder is said at startup instead of ignored. */
  skillsDirExplicit: boolean;
  /** FACTS (default off): ask keeps the cited figures of each answer for /facts save, auto saves them at once; either way /remember saves notes and `recall` looks them up (src/facts/). */
  facts: "off" | "ask" | "auto";
  /** TOKEN_LIMIT_QUESTION (whole tokens, 0 = off, the default): tokens one question may use, prompt and output together (src/usage.ts). Checked between model calls. */
  tokenLimitQuestion: number;
  /** TOKEN_LIMIT_SESSION (whole tokens, 0 = off, the default): tokens one start of the harness may use; once used, no question is sent. */
  tokenLimitSession: number;
  /** Override of the provider's reasoning-history policy (src/reasoning.ts); undefined means the profile default. */
  reasoningHistory?: "drop" | "latest" | "keep";
  /** How much of the earlier conversation the model is shown (src/contextSettings.ts). */
  context: ContextConfig;
  /** Every setting as read: what may be shown (no secret), where it came from and its kind (/settings and the audit log). */
  settings: SettingInfo[];
  envFileFound: boolean;
}

/** The switches that change what happens to a question: the engine takes them as one object (src/engine.ts). */
export type Features = Pick<Config, "calcShape" | "calcDisplay" | "calcRefuse" | "ratioGuidance" | "emptyReplyNudge" | "fileListFirst" | "statementTool" | "figureFallback" | "readMinPages" | "readSearchFirst" | "tokenLimitQuestion" | "tokenLimitSession">;
export const featuresOf = (c: Features): Features => ({
  calcShape: c.calcShape,
  calcDisplay: c.calcDisplay,
  calcRefuse: c.calcRefuse,
  ratioGuidance: c.ratioGuidance,
  emptyReplyNudge: c.emptyReplyNudge,
  fileListFirst: c.fileListFirst,
  statementTool: c.statementTool,
  figureFallback: c.figureFallback,
  readMinPages: c.readMinPages,
  readSearchFirst: c.readSearchFirst,
  tokenLimitQuestion: c.tokenLimitQuestion,
  tokenLimitSession: c.tokenLimitSession,
});

/**
 * Whether a model server URL points at this machine (localhost, 127.x.x.x or ::1). A server anywhere else is treated as a
 * cloud model: the start says that file contents are sent to it.
 */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return host === "localhost" || host === "[::1]" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

/** One model of one provider: what a session runs on. `PROVIDER` and its model setting give the default; a session may choose another. */
export interface ModelChoice {
  provider: Provider;
  model: string;
}

/** The model id the settings name for their provider (OLLAMA_MODEL, BEDROCK_MODEL or ANTHROPIC_MODEL). */
export function modelOf(cfg: Pick<Config, "provider" | "ollamaModel" | "bedrockModel" | "anthropicModel">): string {
  return cfg.provider === "ollama" ? cfg.ollamaModel : cfg.provider === "bedrock" ? cfg.bedrockModel : cfg.anthropicModel;
}

/** The settings with this model in place of the default one. Nothing else changes: keys, windows and every switch stay as set. `source` is what the record says chose it. */
export function withModel(cfg: Config, choice: ModelChoice, source: "session choice" | "command line" = "session choice"): Config {
  const key = choice.provider === "ollama" ? "ollamaModel" : choice.provider === "bedrock" ? "bedrockModel" : "anthropicModel";
  const name = choice.provider === "ollama" ? "OLLAMA_MODEL" : choice.provider === "bedrock" ? "BEDROCK_MODEL" : "ANTHROPIC_MODEL";
  // The settings record (shown by /settings and written to the audit log) says what the session really runs on.
  // (a value typed on the command line is marked even when it equals the default: the person chose it)
  const marked = (shown: string, value: string) => shown !== value || source === "command line";
  const settings = cfg.settings.map((s) => (s.name === "PROVIDER" && marked(s.shown, choice.provider) ? { ...s, shown: choice.provider, source } : s.name === name && marked(s.shown, choice.model) ? { ...s, shown: choice.model, source } : s));
  return { ...cfg, provider: choice.provider, [key]: choice.model, settings };
}

/** The URL without any user:password part, for the audit log; a text that is not a URL is not logged at all. */
export function withoutCredentials(url: string): string {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    return u.href;
  } catch {
    return "(not a valid URL)";
  }
}

export const DEFAULT_OLLAMA_CONTEXT = 16384;
/** Amazon Ergo through its US inference profile (US Regions only), in the US Region AWS uses in its own examples. */
export const DEFAULT_BEDROCK_MODEL = "us.amazon.ergo-1.0";
export const DEFAULT_BEDROCK_REGION = "us-west-2";
export const DEFAULT_READ_MIN_PAGES = 3;
const OLLAMA_TEMPERATURE = (r: SettingsReader) => r.num("OLLAMA_TEMPERATURE", 0, 2, undefined);

/** OLLAMA_TEMPERATURE on its own: a number from 0 to 2; empty or unset means the model's own default (undefined). */
export const parseTemperature = (raw: string | undefined): number | undefined => readOne(OLLAMA_TEMPERATURE, { OLLAMA_TEMPERATURE: raw });

/**
 * The settings from these variables (`env`) and this .env text (none by default). Pure: tests use it, so a local .env never
 * changes a test. A bad value, or a key in .env that is no setting, stops it with every problem named at once.
 */
export function configFrom(env: Readonly<Record<string, string | undefined>>, dotenvText?: string, overrides: { workspace?: string } = {}): Config {
  const r = new SettingsReader(env, dotenvText === undefined ? {} : parseEnv(dotenvText.replace(/^﻿/, ""))); // Windows tools often start a UTF-8 file with a byte-order mark
  const experiment = { category: "experiment" } as const;
  const rollback = { category: "rollback" } as const;
  const provider = r.choice("PROVIDER", ["ollama", "anthropic", "bedrock"] as const, "ollama");
  const ollamaModel = r.text("OLLAMA_MODEL", DEFAULT_OLLAMA_MODEL);
  const temperature = OLLAMA_TEMPERATURE(r);
  const skillsDir = r.text("SKILLS_DIR", "skills");
  const workspacesDir = r.text("WORKSPACES_DIR", "workspaces");
  const cfg: Config = {
    provider,
    ollamaModel: resolveModel(ollamaModel),
    ollamaBaseUrl: r.text("OLLAMA_BASE_URL", "http://localhost:11434/v1", { show: withoutCredentials }),
    ollamaContext: r.int("OLLAMA_CONTEXT_LENGTH", 2048, 1_048_576, DEFAULT_OLLAMA_CONTEXT),
    ollamaTemperature: temperature, // used only when an Ollama model runs (src/model.ts); a session may choose one whatever PROVIDER says
    anthropicModel: r.text("ANTHROPIC_MODEL", "claude-haiku-5-5"),
    anthropicApiKey: r.text("ANTHROPIC_API_KEY", "", { secret: true }),
    subscriptionTokenSet: r.isSet("ANTHROPIC_OAUTH_TOKEN") || r.isSet("ANTHROPIC_AUTH_TOKEN"),
    bedrockModel: r.text("BEDROCK_MODEL", DEFAULT_BEDROCK_MODEL),
    bedrockRegion: r.text("BEDROCK_REGION", DEFAULT_BEDROCK_REGION),
    bedrockApiKey: r.text("AWS_BEARER_TOKEN_BEDROCK", "", { secret: true }),
    workspacesDir,
    workspaceDir: r.text("WORKSPACE_DIR", `${workspacesDir}/default`),
    uiPort: r.int("UI_PORT", 0, 65535, 8787),
    auditDir: r.text("AUDIT_DIR", "audit"),
    skillsDir,
    skillsDirExplicit: r.settings.find((s) => s.name === "SKILLS_DIR")?.source !== "default",
    figureFallback: r.choice("FIGURE_FALLBACK", ["redact", "warn"] as const, "redact"),
    readMinPages: r.int("READ_MIN_PAGES", 0, 5, DEFAULT_READ_MIN_PAGES),
    tokenLimitQuestion: r.int("TOKEN_LIMIT_QUESTION", 0, 1_000_000_000, 0),
    tokenLimitSession: r.int("TOKEN_LIMIT_SESSION", 0, 1_000_000_000, 0),
    reasoningHistory: r.choice("REASONING_HISTORY", ["drop", "latest", "keep"] as const, undefined),
    statementTool: r.onOff("STATEMENT_TOOL", false, experiment),
    pageRerank: r.onOff("PAGE_RERANK", false, experiment),
    ratioGuidance: r.onOff("RATIO_GUIDANCE", false, experiment),
    readSearchFirst: r.onOff("READ_SEARCH_FIRST", false, experiment),
    facts: r.choice("FACTS", ["off", "ask", "auto"] as const, "off", experiment),
    calcShape: r.choice("CALC_SHAPE", ["steps", "expr"] as const, "steps", experiment),
    calcDisplay: r.choice("CALC_DISPLAY", ["readable", "exact"] as const, "readable", rollback),
    calcRefuse: r.onOff("CALC_REFUSE", true, rollback),
    emptyReplyNudge: r.onOff("EMPTY_REPLY_NUDGE", true, rollback),
    fileListFirst: r.onOff("FILE_LIST_FIRST", true, rollback),
    context: readContextConfig(r),
    settings: r.settings,
    envFileFound: dotenvText !== undefined,
  };
  r.done();
  if (overrides.workspace !== undefined) {
    // --workspace wins over WORKSPACE_DIR: it opens workspaces/<name>
    cfg.workspaceDir = `${cfg.workspacesDir}/${checkWorkspaceName(overrides.workspace)}`;
    r.override("WORKSPACE_DIR", cfg.workspaceDir);
  }
  return cfg;
}

/** The switches' defaults (nothing set, no .env): the engine's defaults, so the CLI and an engine built elsewhere agree. */
export const DEFAULT_FEATURES: Readonly<Features> = Object.freeze(featuresOf(configFrom({})));

/** The settings of this run: the process environment and the project's .env (if there is one). `overrides.workspace` (--workspace) wins over WORKSPACE_DIR. The --model flag is applied afterwards, with `withModel`, because the model may be any provider's (src/modelCatalog.ts). */
export function loadConfig(overrides: { workspace?: string } = {}): Config {
  return configFrom(process.env, readDotenv(), overrides);
}

/** The text of the project's .env, or undefined when there is none. It is read, never put into the process environment. */
export function readDotenv(): string | undefined {
  const file = path.join(PROJECT_ROOT, ".env");
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Every setting for the audit log and an eval manifest: name to what may be shown and where it came from. */
export function settingsForAudit(settings: readonly SettingInfo[]): Record<string, { value: string; source: string }> {
  return Object.fromEntries(settings.map((s) => [s.name, { value: s.shown, source: s.source }]));
}
