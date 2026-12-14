// What a front end tells the person when a session opens: which model, where it runs, which workspace, the audit log, skills,
// formulas and saved facts. One builder for the terminal chat and the web page's host, so neither silently skips a fact the
// other states. Pure: the caller prints (the terminal dims some lines; the web host logs them).
import fs from "node:fs";
import path from "node:path";
import { isLoopbackUrl, type Config } from "./config.ts";
import type { SessionInfo } from "./session.ts";
import { skillsBanner } from "./skills/listing.ts";
import { formulasBanner } from "./calc/formulas.ts";
import { FORMULA_REPORT } from "./calc/functions.ts";
import { PROJECT_ROOT } from "./workspace.ts";

export type BannerKind = "env" | "title" | "model" | "workspace" | "audit" | "skills" | "formulas" | "facts";
export interface BannerLine {
  kind: BannerKind;
  text: string;
  /** The terminal prints it in the dim style; the web host ignores the flag. */
  dim: boolean;
}

/** What the settings say about where the model runs and whether the file tools are offered, before any session exists. */
export function runtimeOf(cfg: Pick<Config, "provider" | "ollamaBaseUrl" | "ollamaModel" | "bedrockModel" | "anthropicModel" | "allowCloudFiles">): { provider: Config["provider"]; model: string; modelIsLocal: boolean; filesEnabled: boolean } {
  const modelIsLocal = cfg.provider === "ollama" && isLoopbackUrl(cfg.ollamaBaseUrl);
  const model = cfg.provider === "ollama" ? cfg.ollamaModel : cfg.provider === "bedrock" ? cfg.bedrockModel : cfg.anthropicModel;
  return { provider: cfg.provider, model, modelIsLocal, filesEnabled: modelIsLocal || cfg.allowCloudFiles };
}

/** The workspace sentence. For a model that is not on this machine it says that what it reads is sent to the provider. */
export function workspaceLine(info: Pick<SessionInfo, "filesEnabled" | "modelIsLocal">, workspaceRoot: string): string {
  if (!info.filesEnabled) return "File access: OFF (ALLOW_CLOUD_FILES=off): this model is not on this machine, so no workspace file is read.";
  if (info.modelIsLocal) return `Workspace (the only folder the harness may read): ${workspaceRoot}`;
  return `Workspace (the only folder the harness may read): ${workspaceRoot}. Files the model reads there are sent to the provider; put only the files you mean to share in it.`;
}

/** Where the model runs, in words. Not dim when it is not local. */
export function modelLine(cfg: Pick<Config, "provider" | "bedrockRegion">, modelIsLocal: boolean): string {
  if (modelIsLocal) return "Model: local (nothing leaves this machine)";
  if (cfg.provider === "ollama") return "Model: REMOTE Ollama server (prompts and any file contents are sent to it)";
  if (cfg.provider === "bedrock") return `Model: CLOUD (Amazon Bedrock, ${cfg.bedrockRegion}; prompts and any file contents are sent to it)`;
  return "Model: CLOUD (prompts and any file contents are sent to the provider)";
}

export interface BannerInput {
  cfg: Pick<Config, "provider" | "bedrockRegion" | "envFileFound">;
  /** The model in use (the engine's). */
  modelId: string;
  info: SessionInfo;
  workspaceRoot: string;
  auditPath: string;
}

/** The lines in the order the chat prints them. */
export function sessionBanner(i: BannerInput): BannerLine[] {
  const { cfg, info } = i;
  const out: BannerLine[] = [];
  if (!cfg.envFileFound) out.push({ kind: "env", text: "No .env found: settings come from the environment or their defaults (/settings lists them; .env.example explains each).", dim: true });
  out.push({ kind: "title", text: `HarFinX chat —${cfg.provider}/${i.modelId}`, dim: false });
  out.push({ kind: "model", text: modelLine(cfg, info.modelIsLocal), dim: info.modelIsLocal });
  out.push({ kind: "workspace", text: workspaceLine(info, i.workspaceRoot), dim: info.modelIsLocal });
  out.push({ kind: "audit", text: `Audit log: ${i.auditPath}`, dim: true });
  const skills = skillsBanner(info.skills, info.filesEnabled);
  if (skills) out.push({ kind: "skills", text: skills, dim: true });
  const formulas = formulasBanner(FORMULA_REPORT);
  if (formulas) out.push({ kind: "formulas", text: formulas, dim: false });
  const f = info.facts;
  if (f) out.push({ kind: "facts", text: `Saved facts: ${f.mode} mode, ${f.facts} facts and ${f.notes} notes in this workspace${f.skipped ? ` (${f.skipped} unreadable lines skipped)` : ""}`, dim: true });
  return out;
}

/**
 * A reminder for someone who used the old default folder: `workspace/` is no longer where the chat looks. Only when nothing was
 * chosen (no WORKSPACE_DIR, no --workspace), the old folder exists and the new default does not exist yet. Nothing is moved.
 */
export function legacyWorkspaceHint(cfg: Pick<Config, "workspaceDir" | "settings">, projectRoot: string = PROJECT_ROOT): string | undefined {
  const s = cfg.settings.find((x) => x.name === "WORKSPACE_DIR");
  if (!s || s.source !== "default") return undefined;
  const isDir = (p: string) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  if (!isDir(path.join(projectRoot, "workspace")) || isDir(path.resolve(projectRoot, cfg.workspaceDir))) return undefined;
  return `The old folder workspace/ is no longer the default. Move its files into ${cfg.workspaceDir}/, or set WORKSPACE_DIR=workspace in .env to keep using it.`;
}
