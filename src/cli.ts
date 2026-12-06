// The terminal side of HarFinX: arguments, configuration, the chat loop and its commands. The work around a question
// (agent, tools, guard, checks, references, audit) is in src/engine.ts, so it can run in tests with a scripted model.
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { featuresOf, isLoopbackUrl, loadConfig, settingsForAudit, withoutCredentials, type Provider } from "./config.ts";
import { settingsListing } from "./switches.ts";
import { createModelFor } from "./model.ts";
import { aliasOf, findInstalled, listInstalledModels, parseArgs, resolveModel } from "./modelChoice.ts";
import { ensureWorkspaceDir, openWorkspace, PROJECT_ROOT } from "./workspace.ts";
import { createAuditLog } from "./audit.ts";
import { reasoningProfile } from "./reasoning.ts";
import { friendlyError } from "./errors.ts";
import { serverContext } from "./ollamaContext.ts";
import { createEngine, dim } from "./engine.ts";
import { createPageScorer } from "./pageScorer.ts";
import { discoverSkills } from "./skills/catalog.ts";
import { skillsBanner } from "./skills/listing.ts";
import { FORMULA_REPORT, FUNCTIONS } from "./calc/functions.ts";
import { formulasBanner, formulasListing } from "./calc/formulas.ts";
import { FactStore, type FactsMode } from "./facts/store.ts";

/** Where a cloud provider's model is chosen (the model is fixed for a run; only Ollama can switch). */
const CLOUD_MODEL_HINT: Record<Exclude<Provider, "ollama">, string> = {
  anthropic: "For the Anthropic provider, set ANTHROPIC_MODEL in .env.",
  bedrock: "For Amazon Bedrock, set BEDROCK_MODEL in .env.",
};

// Clickable page references (OSC 8 links) only in terminals known to support them; elsewhere the escape codes would print as junk.
const linkSupported = !!process.stdout.isTTY && !!(process.env.WT_SESSION || process.env.TERM_PROGRAM === "vscode");

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) throw new Error(parsed.error);
  const cfg = loadConfig({ model: parsed.model });
  if (parsed.model && cfg.provider !== "ollama") throw new Error(`--model applies to local Ollama models. ${CLOUD_MODEL_HINT[cfg.provider]}`);
  // `models` and `modelId` change when the user switches model with /model (Ollama only).
  let { models, model } = createModelFor(cfg);
  let modelId = cfg.provider === "ollama" ? cfg.ollamaModel : cfg.provider === "bedrock" ? cfg.bedrockModel : cfg.anthropicModel;
  // Provider- and model-specific reasoning settings live in one place (src/reasoning.ts); REASONING_HISTORY overrides the policy.
  const reasoning = reasoningProfile(cfg.provider, cfg.reasoningHistory, modelId);

  // The single folder the harness may touch. Refuses to start if it is missing or too broad.
  // Tools receive this handle; nothing else may read user files.
  const created = ensureWorkspaceDir(cfg.workspaceDir);
  if (created) console.log(dim(`Created workspace folder: ${created}`));
  const workspace = openWorkspace(cfg.workspaceDir);

  // Audit log: every write must succeed. On failure the run is aborted and nothing further runs
  // without a record (fail closed).
  const audit = createAuditLog(cfg.auditDir, workspace.root);

  // Skills (src/skills/): read once, here. A skills folder that overlaps the workspace or the audit folder, or lies outside the
  // project, stops startup like those two do; a bad skill is only skipped and reported (/skills, the audit log).
  const skills = discoverSkills({ dir: cfg.skillsDir, workspaceRoot: workspace.root, auditDir: path.resolve(PROJECT_ROOT, cfg.auditDir), explicit: cfg.skillsDirExplicit });

  // File tools work with every model, in the workspace folder only. For a model that is not on this machine the start says
  // that what it reads is sent to the provider; ALLOW_CLOUD_FILES=off is the opt-out.
  const modelIsLocal = cfg.provider === "ollama" && isLoopbackUrl(cfg.ollamaBaseUrl);
  const filesEnabled = modelIsLocal || cfg.allowCloudFiles;
  const workspaceLine = !filesEnabled
    ? "File access: OFF (ALLOW_CLOUD_FILES=off): this model is not on this machine, so no workspace file is read."
    : modelIsLocal
      ? `Workspace (the only folder the harness may read): ${workspace.root}`
      : `Workspace (the only folder the harness may read): ${workspace.root}. Files the model reads there are sent to the provider; put only the files you mean to share in it.`;

  // PAGE_RERANK=on: `search` re-ranks its pages with the chat model itself. Only with a model on this machine and file tools on.
  let pageRerank: ReturnType<typeof createPageScorer> | undefined;
  if (cfg.pageRerank) {
    if (cfg.provider === "ollama" && modelIsLocal && filesEnabled) {
      pageRerank = createPageScorer({ baseUrl: cfg.ollamaBaseUrl, modelId: () => modelId, scoringOff: (id) => reasoningProfile("ollama", undefined, id).scoringOff });
    } else {
      console.log(dim("PAGE_RERANK=on is ignored: it needs a local Ollama model and file tools."));
    }
  }

  // Saved facts (src/facts/): read from the workspace's harness folder only when FACTS is ask or auto and file tools are on. A file
  // that cannot be read stops the start; a bad line is only skipped and counted (/facts).
  const factStore = cfg.facts !== "off" && filesEnabled ? FactStore.open(workspace.root) : undefined;
  if (cfg.facts !== "off" && !filesEnabled) console.log(dim(`FACTS=${cfg.facts} is ignored: saved facts need file access.`));

  const version = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")).version;
  const engine = createEngine({
    provider: cfg.provider,
    model,
    modelId,
    reasoning,
    streamFn: (m, c, o) => models.streamSimple(m, c, o), // reads the current `models`, so /model can swap it
    workspace,
    audit,
    filesEnabled,
    skills,
    features: featuresOf(cfg),
    ...(pageRerank ? { pageRerank } : {}),
    ...(factStore ? { facts: { mode: cfg.facts as FactsMode, store: factStore } } : {}),
    context: cfg.context,
    chat: !parsed.prompt,
    links: linkSupported,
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
  const { ask, record } = engine;

  // /model: list the models installed in Ollama, or switch to one for the rest of the session. The conversation
  // continues; the reasoning settings follow the new model. Only at the prompt, never during an answer.
  async function modelCommand(arg: string): Promise<void> {
    if (cfg.provider !== "ollama") {
      console.log(`Model switching covers local Ollama models only. ${CLOUD_MODEL_HINT[cfg.provider]}`);
      return;
    }
    let installed: string[];
    try {
      installed = await listInstalledModels(cfg.ollamaBaseUrl);
    } catch (err) {
      console.error(`Could not list the installed models: ${friendlyError(err instanceof Error ? err.message : String(err), cfg.provider, modelId)}`);
      return;
    }
    if (!arg) {
      console.log("Installed models:");
      installed.forEach((m, i) => {
        const short = aliasOf(m);
        console.log(`  ${i + 1}. ${m}${short ? ` (${short})` : ""}${m === modelId ? "   <- in use" : ""}`);
      });
      console.log(dim("Switch with /model <number, short name or tag>, for example /model gemma"));
      return;
    }
    const target = findInstalled(arg, installed);
    if (!target) {
      console.error(/^\d+$/.test(arg) ? `There is no model number ${arg}. Type /model to see the list.` : `"${arg}" is not installed. Install it with: ollama pull ${resolveModel(arg)}`);
      return;
    }
    if (target === modelId) {
      console.log(dim(`Already using ${modelId}.`));
      return;
    }
    const next = createModelFor({ ...cfg, ollamaModel: target });
    models = next.models;
    modelId = target;
    engine.useModel(next.model, target, reasoningProfile(cfg.provider, cfg.reasoningHistory, target));
    console.log(dim(`Now using ${modelId}. The conversation continues; /new starts a fresh one.`));
  }

  // One-off mode: npm start -- [--model name] "question"
  if (parsed.prompt) {
    if (!modelIsLocal) console.error(`${cfg.provider}/${modelId}: ${workspaceLine}`); // stderr, plain text: the answer on stdout stays clean for scripts and redirects
    process.exitCode = (await ask(parsed.prompt)) ? 0 : 1;
    record("session_end");
    return;
  }

  // Chat mode
  if (!cfg.envFileFound) console.log(dim("No .env found: settings come from the environment or their defaults (/settings lists them; .env.example explains each)."));
  console.log(`HarFinX chat —${cfg.provider}/${modelId}`);
  console.log(
    modelIsLocal
      ? dim("Model: local (nothing leaves this machine)")
      : cfg.provider === "ollama"
        ? "Model: REMOTE Ollama server (prompts and any file contents are sent to it)"
        : cfg.provider === "bedrock"
          ? `Model: CLOUD (Amazon Bedrock, ${cfg.bedrockRegion}; prompts and any file contents are sent to it)`
          : "Model: CLOUD (prompts and any file contents are sent to the provider)",
  );
  console.log(modelIsLocal ? dim(workspaceLine) : workspaceLine);
  console.log(dim(`Audit log: ${audit.path}`));
  const skillsLine = skillsBanner(skills, filesEnabled);
  if (skillsLine) console.log(dim(skillsLine));
  const formulasLine = formulasBanner(FORMULA_REPORT);
  if (formulasLine) console.log(formulasLine);
  if (factStore) console.log(dim(`Saved facts: ${cfg.facts} mode, ${factStore.facts().length} facts and ${factStore.notes().length} notes in this workspace${factStore.skipped ? ` (${factStore.skipped} unreadable lines skipped)` : ""}`));
  console.log(dim(`Commands: /model (list or switch the model), /context (memory level), /usage (tokens used and the limits), /settings (every setting and where it came from), /files (list the files and the filing each is), /skills (the loaded skills), /formulas (every calculator formula; /formulas <name> for one)${factStore ? ", /facts (saved facts; /facts save, /facts forget <id>), /remember <note>" : ""}, /new (clear conversation), exit. Ctrl+C stops an answer; at the prompt it quits.\n`));

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => {
    if (!engine.stop()) rl.close();
  });
  const auditStopped = (): boolean => {
    const err = engine.auditError();
    if (err) console.error(`Audit log write failed (${err}). Stopping: nothing runs without a record.`);
    return !!err;
  };

  while (true) {
    let line: string;
    try {
      line = (await rl.question("you> ")).trim();
    } catch {
      break; // readline closed (Ctrl+C at the prompt, or end of input)
    }
    if (!line) continue;
    if (line === "exit" || line === "quit") break;
    if (line === "/model" || line.startsWith("/model ")) {
      await modelCommand(line.slice("/model".length).trim());
      if (auditStopped()) break;
      continue;
    }
    if (line === "/context" || line.startsWith("/context ")) {
      engine.contextCommand(line.slice("/context".length).trim());
      if (auditStopped()) break;
      continue;
    }
    if (line === "/usage") {
      engine.usageCommand();
      if (auditStopped()) break;
      continue;
    }
    if (line === "/files") {
      await engine.filesCommand();
      if (auditStopped()) break;
      continue;
    }
    if (line === "/skills") {
      engine.skillsCommand();
      if (auditStopped()) break;
      continue;
    }
    if (line === "/formulas" || line.startsWith("/formulas ")) {
      for (const l of formulasListing(FUNCTIONS, FORMULA_REPORT, line.slice("/formulas".length))) console.log(dim(l));
      continue;
    }
    if (line === "/settings") {
      for (const l of settingsListing(cfg.settings)) console.log(dim(l));
      continue;
    }
    if (line === "/facts" || line.startsWith("/facts ")) {
      engine.factsCommand(line.slice("/facts".length));
      if (auditStopped()) break;
      continue;
    }
    if (line === "/remember" || line.startsWith("/remember ")) {
      engine.rememberCommand(line.slice("/remember".length));
      if (auditStopped()) break;
      continue;
    }
    if (line === "/new") {
      engine.newConversation();
      if (auditStopped()) break;
      console.log(dim("Conversation cleared."));
      continue;
    }
    process.stdout.write("\n");
    await ask(line);
    process.stdout.write("\n");
    if (engine.auditError()) break; // ask() already reported it
  }
  record("session_end");
  rl.close();
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
