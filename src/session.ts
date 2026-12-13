// A session: one conversation bound to one workspace. createSession opens and owns what a conversation needs, from the
// settings, in this order: the model client, the workspace (claimed for this session), the audit log, the skills, the page
// scorer, the saved facts, then the engine (src/engine.ts), which holds the conversation itself. A session holds no conversation
// state; its id is its audit log's id. Several sessions may be open in one process, each on its own folder; a folder that is
// held by an open session, or that contains or sits inside one, is refused until that session is closed.
// The settings are passed in: nothing here reads the environment or the project's .env (the CLI loads them, src/cli.ts).
import fs from "node:fs";
import path from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { featuresOf, isLoopbackUrl, settingsForAudit, withoutCredentials, type Config, type Provider } from "./config.ts";
import { createModelFor } from "./model.ts";
import { ensureWorkspaceDir, fold, isInside, openWorkspace, PROJECT_ROOT } from "./workspace.ts";
import { createAuditLog } from "./audit.ts";
import { reasoningProfile } from "./reasoning.ts";
import { serverContext } from "./ollamaContext.ts";
import { createEngine, type Engine, type EngineIO } from "./engine.ts";
import { createPageScorer } from "./pageScorer.ts";
import { discoverSkills, type SkillCatalog } from "./skills/catalog.ts";
import { FactStore, type FactsMode } from "./facts/store.ts";
import type { DocStore } from "./documents/store.ts";
import type { EventSink } from "./events.ts";

/** A model and the function the agent streams its replies through. */
export interface ModelClient {
  model: Model<any>;
  streamFn: StreamFn;
}

/** The client for the configured provider and model (src/model.ts). */
export function defaultModelFor(cfg: Config): ModelClient {
  const { models, model } = createModelFor(cfg);
  return { model, streamFn: (m, c, o) => models.streamSimple(m, c, o) };
}

export interface SessionOptions {
  /** The settings, loaded by the caller (the CLI: loadConfig, which also applies --model). */
  config: Config;
  /** The workspace folder, absolute. A missing folder is created only inside the project (ensureWorkspaceDir). */
  workspaceDir: string;
  /** Where the engine's output goes; default the console. */
  io?: EngineIO;
  /** Startup notes (a folder created, a setting ignored), called at the moment they happen. */
  note?: (line: string) => void;
  /** True in chat (the context meter after every answer), false for a one-off question. */
  chat: boolean;
  /** Clickable page links in the references. */
  links?: boolean;
  /** How a model client is built; default defaultModelFor. Tests pass a scripted one. */
  modelFor?: (cfg: Config) => ModelClient;
  /** The PDF store; tests pass one with a fake parser. */
  docs?: DocStore;
  /** Told what happens while a question runs (src/events.ts). The terminal output is the same with or without it. */
  onEvent?: EventSink;
}

/** Plain facts about a session, fixed when it opens (the CLI builds its banner sentences from them). */
export interface SessionInfo {
  provider: Provider;
  /** The model runs on this machine (Ollama on a loopback address). */
  modelIsLocal: boolean;
  /** The file tools are offered (always for a local model; for another, unless ALLOW_CLOUD_FILES=off). */
  filesEnabled: boolean;
  skills: SkillCatalog;
  facts?: { mode: FactsMode; facts: number; notes: number; skipped: number };
}

export interface Session {
  /** The audit log's session id. */
  readonly id: string;
  /** The workspace's real path; held by this session until it closes. */
  readonly workspaceRoot: string;
  readonly auditPath: string;
  readonly engine: Engine;
  readonly info: SessionInfo;
  /** Continues the conversation with another local model (Ollama); the caller has checked that the tag is installed. */
  switchModel(tag: string): void;
  /** Closes the engine (stops what runs, writes session_end) and frees the workspace. Idempotent. */
  close(): Promise<void>;
}

// The workspaces held by the open sessions of this process: the folded real root to the holder's session id ("" while it
// opens). Process-wide on purpose: the rule "one workspace, one session" must hold for every caller of createSession.
const held = new Map<string, string>();

function claim(root: string): string {
  const key = fold(root);
  for (const [other, id] of held) {
    if (other === key || isInside(other, key) || isInside(key, other)) {
      throw new Error(`The workspace ${root} is already open in session ${id || "(opening)"}, or contains or sits inside its workspace. Close that session first.`);
    }
  }
  held.set(key, "");
  return key;
}

export function createSession(o: SessionOptions): Session {
  const cfg = o.config;
  const modelFor = o.modelFor ?? defaultModelFor;
  const first = modelFor(cfg);
  const startModelId = cfg.provider === "ollama" ? cfg.ollamaModel : cfg.provider === "bedrock" ? cfg.bedrockModel : cfg.anthropicModel;
  // Provider- and model-specific reasoning settings live in one place (src/reasoning.ts); REASONING_HISTORY overrides the policy.
  const reasoning = reasoningProfile(cfg.provider, cfg.reasoningHistory, startModelId);

  // The single folder this session may touch. Refuses to open if it is missing or too broad, or held by another session.
  const created = ensureWorkspaceDir(o.workspaceDir);
  if (created) o.note?.(`Created workspace folder: ${created}`);
  const workspace = openWorkspace(o.workspaceDir);
  const key = claim(workspace.root);
  try {
    // Audit log: every write must succeed. On failure the run is aborted and nothing further runs without a record (fail closed).
    const audit = createAuditLog(cfg.auditDir, workspace.root);
    held.set(key, audit.session);

    // Skills (src/skills/): read once, here. A skills folder that overlaps the workspace or the audit folder, or lies outside the
    // project, stops the opening like those two do; a bad skill is only skipped and reported (/skills, the audit log).
    const skills = discoverSkills({ dir: cfg.skillsDir, workspaceRoot: workspace.root, auditDir: path.resolve(PROJECT_ROOT, cfg.auditDir), explicit: cfg.skillsDirExplicit });

    // File tools work with every model, in the workspace folder only (ALLOW_CLOUD_FILES=off is the opt-out for a remote model).
    const modelIsLocal = cfg.provider === "ollama" && isLoopbackUrl(cfg.ollamaBaseUrl);
    const filesEnabled = modelIsLocal || cfg.allowCloudFiles;

    // PAGE_RERANK=on: `search` re-ranks its pages with the chat model itself. Only with a model on this machine and file tools on.
    let engine: Engine | undefined;
    let pageRerank: ReturnType<typeof createPageScorer> | undefined;
    if (cfg.pageRerank) {
      if (cfg.provider === "ollama" && modelIsLocal && filesEnabled) {
        pageRerank = createPageScorer({ baseUrl: cfg.ollamaBaseUrl, modelId: () => engine?.modelId() ?? startModelId, scoringOff: (id) => reasoningProfile("ollama", undefined, id).scoringOff });
      } else {
        o.note?.("PAGE_RERANK=on is ignored: it needs a local Ollama model and file tools.");
      }
    }

    // Saved facts (src/facts/): read from the workspace's harness folder only when FACTS is ask or auto and file tools are on. A file
    // that cannot be read stops the opening; a bad line is only skipped and counted (/facts).
    const factStore = cfg.facts !== "off" && filesEnabled ? FactStore.open(workspace.root) : undefined;
    if (cfg.facts !== "off" && !filesEnabled) o.note?.(`FACTS=${cfg.facts} is ignored: saved facts need file access.`);

    const version = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")).version;
    engine = createEngine({
      ...(o.io ? { io: o.io } : {}),
      provider: cfg.provider,
      model: first.model,
      modelId: startModelId,
      reasoning,
      streamFn: first.streamFn,
      workspace,
      audit,
      filesEnabled,
      skills,
      features: featuresOf(cfg),
      ...(pageRerank ? { pageRerank } : {}),
      ...(factStore ? { facts: { mode: cfg.facts as FactsMode, store: factStore } } : {}),
      ...(o.docs ? { docs: o.docs } : {}),
      ...(o.onEvent ? { onEvent: o.onEvent } : {}),
      context: cfg.context,
      chat: o.chat,
      links: o.links ?? false,
      serverContext: cfg.provider === "ollama" ? (id) => serverContext(cfg.ollamaBaseUrl, id) : undefined,
      sessionStart: {
        harness: version,
        node: process.version,
        provider: cfg.provider,
        ...(cfg.provider === "ollama" ? { ollamaBaseUrl: withoutCredentials(cfg.ollamaBaseUrl) } : {}),
        ...(cfg.provider === "bedrock" ? { bedrockRegion: cfg.bedrockRegion } : {}),
        workspace: workspace.root,
        settings: settingsForAudit(cfg.settings), // every setting, where it came from; a secret only as set or not set
      },
    });
    const opened = engine;

    let closing: Promise<void> | undefined;
    return {
      id: audit.session,
      workspaceRoot: workspace.root,
      auditPath: audit.path,
      engine: opened,
      info: {
        provider: cfg.provider,
        modelIsLocal,
        filesEnabled,
        skills,
        ...(factStore ? { facts: { mode: cfg.facts as FactsMode, facts: factStore.facts().length, notes: factStore.notes().length, skipped: factStore.skipped } } : {}),
      },
      switchModel(tag) {
        const next = modelFor({ ...cfg, ollamaModel: tag });
        opened.useModel(next.model, tag, reasoningProfile(cfg.provider, cfg.reasoningHistory, tag), next.streamFn);
      },
      close() {
        closing ??= (async () => {
          try {
            await opened.close();
          } finally {
            held.delete(key); // freed even when the audit log has failed
          }
        })();
        return closing;
      },
    };
  } catch (err) {
    held.delete(key);
    throw err;
  }
}
