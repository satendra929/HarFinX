// Starts the web page: `npm start -- --ui`. Prints one address with a fresh token in it; open that address in a browser.
// It runs on the same settings as the terminal chat (the root .env and the environment) and keeps its workspaces and audit logs
// in the same folders (WORKSPACES_DIR, AUDIT_DIR).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { modelOf, type Config } from "../config.ts";
import { checkWorkspacesRoot, PROJECT_ROOT } from "../workspace.ts";
import { availableModels } from "../modelCatalog.ts";
import { legacyWorkspaceHint, sessionBanner } from "../startup.ts";
import { createHost } from "./http.ts";
import { sessionFactory } from "./factory.ts";

/** The facts of a session that the chat prints at its start; the page's host terminal prints them when a session opens. */
const PER_SESSION = new Set(["model", "workspace", "audit", "skills", "formulas", "facts"]);

export async function startUi(cfg: Config): Promise<void> {
  const log = (message: string) => console.error(message);
  const here = path.dirname(fileURLToPath(import.meta.url));

  // The folders: the workspaces root is created inside the project or must exist, and stays apart from the audit log and the skills.
  const keepApart = [{ label: "the audit folder", dir: cfg.auditDir }, ...(cfg.skillsDir === "off" ? [] : [{ label: "the skills folder", dir: cfg.skillsDir }])];
  const workspacesRoot = checkWorkspacesRoot(cfg.workspacesDir, keepApart);
  if (cfg.skillsDirExplicit && cfg.skillsDir !== "off" && !fs.existsSync(path.resolve(PROJECT_ROOT, cfg.skillsDir))) {
    throw new Error(`SKILLS_DIR is set to ${cfg.skillsDir}, but that folder does not exist.`);
  }

  // The page's PDF viewer (pdf.js) is a dependency of the project.
  const viewerDir = path.join(PROJECT_ROOT, "node_modules", "pdfjs-dist");
  if (!fs.existsSync(path.join(viewerDir, "build", "pdf.min.mjs"))) throw new Error("The PDF viewer (pdfjs-dist) is not installed. Run npm install.");

  const token = crypto.randomBytes(24).toString("hex"); // per launch; the page learns it from the address fragment, which never reaches the server
  const host = createHost({
    sessionFactory: sessionFactory(cfg, {
      log,
      onOpen: (session, sessionCfg) => {
        for (const l of sessionBanner({ cfg: sessionCfg, modelId: session.engine.modelId(), info: session.info, workspaceRoot: session.workspaceRoot, auditPath: session.auditPath })) {
          if (PER_SESSION.has(l.kind)) log(l.text);
        }
      },
    }),
    workspacesRoot,
    models: () => availableModels(cfg),
    token,
    webDir: path.join(here, "page"),
    vendorDir: viewerDir,
    maxSessions: 5,
    log,
  });
  const { port } = await host.start(cfg.uiPort);

  console.log(`HarFinX web page is running. Open this address in your browser:\n\n  http://127.0.0.1:${port}/#${token}\n`);
  console.log(`Model:      chosen in the page when a session opens (default ${cfg.provider}/${modelOf(cfg)}). A model that is not on this machine is marked as such there.`);
  console.log(`Workspaces: ${workspacesRoot}\nAudit logs: ${path.resolve(PROJECT_ROOT, cfg.auditDir)}\nStop with Ctrl+C: open sessions are closed first.`);
  const hint = legacyWorkspaceHint(cfg);
  if (hint) console.log(hint);
  const explicit = (name: string) => cfg.settings.find((s) => s.name === name)?.source !== "default";
  if (explicit("WORKSPACE_DIR")) console.log("Note: WORKSPACE_DIR applies to the terminal chat only; the page lists the folders under WORKSPACES_DIR.");
  if (cfg.facts === "ask") console.log("Note: FACTS=ask has no effect in the page (it has no way to save a fact); use FACTS=auto, or the terminal chat.");
  if (cfg.tokenLimitSession > 0) console.log("Note: TOKEN_LIMIT_SESSION counts each page session on its own, and a session ends when its page is closed.");

  let stopping = false;
  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    await host.stop();
    process.exit(0);
  }
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
