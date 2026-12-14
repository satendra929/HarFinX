import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { legacyWorkspaceHint, modelLine, sessionBanner, workspaceLine, type BannerInput } from "../src/startup.ts";
import { configFrom } from "../src/config.ts";

// The wording below is what the terminal chat printed before the builder existed (src/cli.ts), written out line by line, so a change
// to a sentence or to which lines are dim shows up here. Skills and formulas lines have their own tests.
const emptySkills = { dir: undefined, notes: [], skills: [], rejected: [] } as never;
const info = (o: Partial<BannerInput["info"]> = {}): BannerInput["info"] => ({ provider: "ollama", modelIsLocal: true, filesEnabled: true, skills: emptySkills, ...o });
const input = (o: Partial<BannerInput> = {}): BannerInput => ({
  cfg: { provider: "ollama", bedrockRegion: "us-west-2", envFileFound: true },
  modelId: "gemma4:12b",
  info: info(),
  workspaceRoot: "C:\\w",
  auditPath: "C:\\a\\s.jsonl",
  ...o,
});
const lines = (i: BannerInput) => sessionBanner(i).filter((l) => l.kind !== "formulas").map((l) => [l.kind, l.dim, l.text]);

test("a local model: the title is plain, the model, workspace and audit lines are dim", () => {
  assert.deepEqual(lines(input()), [
    ["title", false, "HarFinX chat —ollama/gemma4:12b"],
    ["model", true, "Model: local (nothing leaves this machine)"],
    ["workspace", true, "Workspace (the only folder the harness may read): C:\\w"],
    ["audit", true, "Audit log: C:\\a\\s.jsonl"],
  ]);
});

test("no .env file: one dim line comes first", () => {
  const l = lines(input({ cfg: { provider: "ollama", bedrockRegion: "x", envFileFound: false } }));
  assert.deepEqual(l[0], ["env", true, "No .env found: settings come from the environment or their defaults (/settings lists them; .env.example explains each)."]);
  assert.equal(l.length, 5);
});

test("a model that is not local: the lines are plain and say that files are sent to the provider", () => {
  const remote = (provider: "ollama" | "anthropic" | "bedrock", extra: Partial<BannerInput["info"]> = {}) =>
    lines(input({ cfg: { provider, bedrockRegion: "us-west-2", envFileFound: true }, info: info({ provider, modelIsLocal: false, ...extra }) }));
  const sent = "Workspace (the only folder the harness may read): C:\\w. Files the model reads there are sent to the provider; put only the files you mean to share in it.";
  assert.deepEqual(remote("ollama")[1], ["model", false, "Model: REMOTE Ollama server (prompts and any file contents are sent to it)"]);
  assert.deepEqual(remote("ollama")[2], ["workspace", false, sent]);
  assert.deepEqual(remote("bedrock")[1], ["model", false, "Model: CLOUD (Amazon Bedrock, us-west-2; prompts and any file contents are sent to it)"]);
  assert.deepEqual(remote("anthropic")[1], ["model", false, "Model: CLOUD (prompts and any file contents are sent to the provider)"]);
  assert.deepEqual(remote("anthropic", { filesEnabled: false })[2], ["workspace", false, "File access: OFF (ALLOW_CLOUD_FILES=off): this model is not on this machine, so no workspace file is read."]);
});

test("saved facts and skills lines", () => {
  const facts = lines(input({ info: info({ facts: { mode: "ask", facts: 3, notes: 1, skipped: 0 } }) })).at(-1);
  assert.deepEqual(facts, ["facts", true, "Saved facts: ask mode, 3 facts and 1 notes in this workspace"]);
  assert.match(String(lines(input({ info: info({ facts: { mode: "auto", facts: 0, notes: 0, skipped: 2 } }) })).at(-1)![2]), /\(2 unreadable lines skipped\)$/);
  const noted = lines(input({ info: info({ skills: { dir: undefined, notes: ["SKILLS_DIR is off."], skills: [], rejected: [] } as never }) }));
  assert.deepEqual(noted.find((l) => l[0] === "skills"), ["skills", true, "SKILLS_DIR is off."]);
});

test("the sentences are the same ones the one-off mode prints on stderr", () => {
  assert.equal(workspaceLine({ filesEnabled: true, modelIsLocal: true }, "R"), "Workspace (the only folder the harness may read): R");
  assert.equal(modelLine({ provider: "ollama", bedrockRegion: "x" }, true), "Model: local (nothing leaves this machine)");
});

test("legacyWorkspaceHint: only when the old folder exists, nothing was chosen and the new default is missing", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "finh-hint-")));
  const cfg = (env: Record<string, string> = {}, o: { workspace?: string } = {}) => configFrom(env, undefined, o);
  assert.equal(legacyWorkspaceHint(cfg(), root), undefined); // no old folder
  fs.mkdirSync(path.join(root, "workspace"));
  assert.match(legacyWorkspaceHint(cfg(), root)!, /old folder workspace\/ is no longer the default.*workspaces\/default\/.*WORKSPACE_DIR=workspace/);
  assert.equal(legacyWorkspaceHint(cfg({ WORKSPACE_DIR: "workspace" }), root), undefined); // chosen in the environment
  assert.equal(legacyWorkspaceHint(cfg({}, { workspace: "acme" }), root), undefined); // chosen on the command line
  fs.mkdirSync(path.join(root, "workspaces", "default"), { recursive: true });
  assert.equal(legacyWorkspaceHint(cfg(), root), undefined); // the new default exists
});
