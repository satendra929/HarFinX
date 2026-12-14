// The terminal side of HarFinX: arguments, configuration, the banners, the chat loop and its commands. Opening a session (model,
// workspace, audit log, skills, facts) is in src/session.ts; the work around a question (agent, tools, guard, checks, references,
// audit) is in src/engine.ts, so both can run in tests with a scripted model.
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { loadConfig, withModel } from "./config.ts";
import { settingsListing } from "./switches.ts";
import { parseArgs } from "./modelChoice.ts";
import { availableModels, chooseModel, modelRef, sameModel } from "./modelCatalog.ts";
import { PROJECT_ROOT } from "./workspace.ts";
import { dim } from "./engine.ts";
import { createSession } from "./session.ts";
import { FORMULA_REPORT, FUNCTIONS } from "./calc/functions.ts";
import { formulasListing } from "./calc/formulas.ts";
import { legacyWorkspaceHint, sessionBanner, workspaceLine } from "./startup.ts";

// Clickable page references (OSC 8 links) only in terminals known to support them; elsewhere the escape codes would print as junk.
const linkSupported = !!process.stdout.isTTY && !!(process.env.WT_SESSION || process.env.TERM_PROGRAM === "vscode");

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) throw new Error(parsed.error);
  let cfg = loadConfig({ workspace: parsed.workspace });
  // --model: any model available, local or remote, as the page offers them (provider/model, an id, a short name such as gemma).
  if (parsed.model) cfg = withModel(cfg, chooseModel(parsed.model, await availableModels(cfg)), "command line");

  if (parsed.ui) {
    // The web page: the same settings, the same engine. Imported only now, so the chat's start is as before.
    const { startUi } = await import("./ui/server.ts");
    await startUi(cfg);
    return;
  }

  // The old default folder is no longer where the chat looks: say so before the new one is created.
  const hint = legacyWorkspaceHint(cfg);
  if (hint) console.log(dim(hint));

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
  const { modelIsLocal, facts } = session.info;
  const modelId = () => engine.modelId();
  const { ask } = engine;

  // /model: list every model available (local or remote), or switch to another Ollama model for the rest of the session. The
  // conversation continues; the reasoning settings follow the new model. A chat keeps its provider (what the earlier answers read
  // would otherwise go to another provider unannounced), and a remote model's earlier turns carry its own signed reasoning, so
  // any other switch starts a new chat. Only at the prompt, never during an answer.
  async function modelCommand(arg: string): Promise<void> {
    const catalog = await availableModels(cfg);
    const current = { provider: cfg.provider, model: modelId() };
    if (!arg) {
      console.log("Models you can use:");
      catalog.models.forEach((m, i) => console.log(`  ${i + 1}. ${m.label}  (${m.where})${sameModel(m, current) ? "   <- in use" : ""}`));
      for (const n of catalog.notes) console.log(dim(n));
      console.log(dim("Switch with /model <number, name or provider/model> among the Ollama models. Any other model needs a new chat: npm start -- --model <provider/model>"));
      return;
    }
    let target;
    try {
      target = chooseModel(arg, catalog, { number: true }); // a number from the list the person has just seen
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return;
    }
    if (sameModel(target, current)) {
      console.log(dim(`Already using ${modelRef(current)}.`));
      return;
    }
    if (target.provider !== "ollama" || cfg.provider !== "ollama") {
      console.log(`${modelRef(target)} runs on ${target.where}, and this chat is on ${modelRef(current)}. Inside a chat only Ollama models can be switched: start a new chat on it with npm start -- --model ${modelRef(target)}`);
      return;
    }
    session.switchModel(target.model);
    console.log(dim(`Now using ${modelId()}. The conversation continues; /new starts a fresh one.`));
  }

  // One-off mode: npm start -- [--model name] "question"
  if (parsed.prompt) {
    if (!modelIsLocal) console.error(`${cfg.provider}/${modelId()}: ${workspaceLine(session.info, session.workspaceRoot)}`); // stderr, plain text: the answer on stdout stays clean for scripts and redirects
    process.exitCode = (await ask(parsed.prompt)) ? 0 : 1;
    await session.close();
    return;
  }

  // Chat mode
  // The banner (src/startup.ts): the same lines for every front end; the terminal dims some of them.
  for (const l of sessionBanner({ cfg, modelId: modelId(), info: session.info, workspaceRoot: session.workspaceRoot, auditPath: session.auditPath })) console.log(l.dim ? dim(l.text) : l.text);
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
