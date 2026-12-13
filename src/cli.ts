// The terminal side of HarFinX: arguments, configuration, the banners, the chat loop and its commands. Opening a session (model,
// workspace, audit log, skills, facts) is in src/session.ts; the work around a question (agent, tools, guard, checks, references,
// audit) is in src/engine.ts, so both can run in tests with a scripted model.
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { loadConfig, type Provider } from "./config.ts";
import { settingsListing } from "./switches.ts";
import { aliasOf, findInstalled, listInstalledModels, parseArgs, resolveModel } from "./modelChoice.ts";
import { PROJECT_ROOT } from "./workspace.ts";
import { friendlyError } from "./errors.ts";
import { dim } from "./engine.ts";
import { createSession } from "./session.ts";
import { skillsBanner } from "./skills/listing.ts";
import { FORMULA_REPORT, FUNCTIONS } from "./calc/functions.ts";
import { formulasBanner, formulasListing } from "./calc/formulas.ts";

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

  // One session (src/session.ts): the model client, the workspace (the single folder the harness may touch), the audit log
  // (fail closed), the skills, the page scorer, the saved facts and the engine. Startup notes are printed as they happen.
  const session = createSession({
    config: cfg,
    workspaceDir: path.resolve(PROJECT_ROOT, cfg.workspaceDir), // relative paths resolve against the project, not the cwd
    note: (line) => console.log(dim(line)),
    chat: !parsed.prompt,
    links: linkSupported,
  });
  const { engine } = session;
  const { modelIsLocal, filesEnabled, skills, facts } = session.info;
  const modelId = () => engine.modelId();
  // For a model that is not on this machine the start says that what it reads is sent to the provider.
  const workspaceLine = !filesEnabled
    ? "File access: OFF (ALLOW_CLOUD_FILES=off): this model is not on this machine, so no workspace file is read."
    : modelIsLocal
      ? `Workspace (the only folder the harness may read): ${session.workspaceRoot}`
      : `Workspace (the only folder the harness may read): ${session.workspaceRoot}. Files the model reads there are sent to the provider; put only the files you mean to share in it.`;
  const { ask } = engine;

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
      console.error(`Could not list the installed models: ${friendlyError(err instanceof Error ? err.message : String(err), cfg.provider, modelId())}`);
      return;
    }
    if (!arg) {
      console.log("Installed models:");
      installed.forEach((m, i) => {
        const short = aliasOf(m);
        console.log(`  ${i + 1}. ${m}${short ? ` (${short})` : ""}${m === modelId() ? "   <- in use" : ""}`);
      });
      console.log(dim("Switch with /model <number, short name or tag>, for example /model gemma"));
      return;
    }
    const target = findInstalled(arg, installed);
    if (!target) {
      console.error(/^\d+$/.test(arg) ? `There is no model number ${arg}. Type /model to see the list.` : `"${arg}" is not installed. Install it with: ollama pull ${resolveModel(arg)}`);
      return;
    }
    if (target === modelId()) {
      console.log(dim(`Already using ${modelId()}.`));
      return;
    }
    session.switchModel(target);
    console.log(dim(`Now using ${modelId()}. The conversation continues; /new starts a fresh one.`));
  }

  // One-off mode: npm start -- [--model name] "question"
  if (parsed.prompt) {
    if (!modelIsLocal) console.error(`${cfg.provider}/${modelId()}: ${workspaceLine}`); // stderr, plain text: the answer on stdout stays clean for scripts and redirects
    process.exitCode = (await ask(parsed.prompt)) ? 0 : 1;
    await session.close();
    return;
  }

  // Chat mode
  if (!cfg.envFileFound) console.log(dim("No .env found: settings come from the environment or their defaults (/settings lists them; .env.example explains each)."));
  console.log(`HarFinX chat —${cfg.provider}/${modelId()}`);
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
  console.log(dim(`Audit log: ${session.auditPath}`));
  const skillsLine = skillsBanner(skills, filesEnabled);
  if (skillsLine) console.log(dim(skillsLine));
  const formulasLine = formulasBanner(FORMULA_REPORT);
  if (formulasLine) console.log(formulasLine);
  if (facts) console.log(dim(`Saved facts: ${facts.mode} mode, ${facts.facts} facts and ${facts.notes} notes in this workspace${facts.skipped ? ` (${facts.skipped} unreadable lines skipped)` : ""}`));
  console.log(dim(`Commands: /model (list or switch the model), /context (memory level), /usage (tokens used and the limits), /settings (every setting and where it came from), /files (list the files and the filing each is), /skills (the loaded skills), /formulas (every calculator formula; /formulas <name> for one)${facts ? ", /facts (saved facts; /facts save, /facts forget <id>), /remember <note>" : ""}, /new (clear conversation), exit. Ctrl+C stops an answer; at the prompt it quits.\n`));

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
  await session.close();
  rl.close();
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
