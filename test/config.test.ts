import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { configFrom, DEFAULT_FEATURES, DEFAULT_OLLAMA_CONTEXT, featuresOf, isLoopbackUrl, modelOf, settingsForAudit, withModel, withoutCredentials, type Config } from "../src/config.ts";
import { settingsListing } from "../src/switches.ts";

const window = (raw: string) => configFrom({ OLLAMA_CONTEXT_LENGTH: raw }).ollamaContext;

test("OLLAMA_CONTEXT_LENGTH: unset or blank is the default window; a whole number of tokens is taken as written; anything else is refused by name", () => {
  for (const blank of ["", "   "]) assert.equal(window(blank), DEFAULT_OLLAMA_CONTEXT);
  assert.equal(DEFAULT_OLLAMA_CONTEXT, 16384);
  for (const [raw, n] of [["8192", 8192], [" 32768 ", 32768], ["2048", 2048], ["1048576", 1_048_576]] as const) assert.equal(window(raw), n);
  for (const bad of ["abc", "8k", "8192.5", "-8192", "0", "2047", "1048577", "1e4", "0x2000"]) assert.throws(() => window(bad), /OLLAMA_CONTEXT_LENGTH must be a whole number/, bad);
});

test("isLoopbackUrl: this machine is local; any other host (a LAN address, a name, a cloud endpoint) is not, and an unreadable URL is not", () => {
  for (const u of ["http://localhost:11434/v1", "http://LOCALHOST:11434", "http://127.0.0.1:11434/v1", "http://127.1.2.3/v1", "http://[::1]:11434/v1", "http://localhost./v1"]) assert.equal(isLoopbackUrl(u), true, u);
  for (const u of ["http://192.168.1.20:11434/v1", "https://api.example.com/v1", "http://my-server:11434", "http://localhost.example.com/v1", "http://127.0.0.1.example.com/v1", "not a url", ""]) assert.equal(isLoopbackUrl(u), false, u);
});

test("withoutCredentials: a user:password part never reaches the audit log; the rest of the URL stays", () => {
  assert.equal(withoutCredentials("http://user:secret@host:11434/v1"), "http://host:11434/v1");
  assert.equal(withoutCredentials("http://token@localhost:11434/v1"), "http://localhost:11434/v1");
  assert.equal(withoutCredentials("http://localhost:11434/v1"), "http://localhost:11434/v1");
  assert.equal(withoutCredentials("nonsense with secret"), "(not a valid URL)");
});

// ---- the settings: one reader, one grammar (configFrom is pure: a local .env never changes these tests) --------------

// [variable, value, field, expected]: the on/off grammar (on, off, 1, 0, any case) and the choices (any case).
const VALUES: [string, string, keyof Config, unknown][] = [
  ["PAGE_RERANK", "1", "pageRerank", true],
  ["PAGE_RERANK", "On", "pageRerank", true],
  ["PAGE_RERANK", "0", "pageRerank", false],
  ["FIGURE_FALLBACK", " WARN ", "figureFallback", "warn"],
  ["FIGURE_FALLBACK", "redact", "figureFallback", "redact"],
  ["PAGE_RERANK", "on", "pageRerank", true],
  ["STATEMENT_TOOL", "ON", "statementTool", true],
  ["STATEMENT_TOOL", "1", "statementTool", true],
  ["FILE_LIST_FIRST", "off", "fileListFirst", false],
  ["READ_SEARCH_FIRST", "on", "readSearchFirst", true],
  ["CALC_SHAPE", "Expr", "calcShape", "expr"],
  ["CALC_DISPLAY", " Exact ", "calcDisplay", "exact"],
  ["CALC_REFUSE", "OFF", "calcRefuse", false],
  ["EMPTY_REPLY_NUDGE", "0", "emptyReplyNudge", false],
  ["RATIO_GUIDANCE", "on", "ratioGuidance", true],
  ["FACTS", " Ask ", "facts", "ask"],
  ["FACTS", "auto", "facts", "auto"],
  ["READ_MIN_PAGES", " 5 ", "readMinPages", 5],
  ["REASONING_HISTORY", " Latest ", "reasoningHistory", "latest"],
  ["OLLAMA_TEMPERATURE", "0.3", "ollamaTemperature", 0.3],
  ["OLLAMA_TEMPERATURE", "", "ollamaTemperature", undefined], // empty is unset
  ["SKILLS_DIR", "  my-skills ", "skillsDir", "my-skills"],
];

test("settings: each value parses by the one grammar (a table: variable, value, field, expected)", () => {
  for (const [name, value, field, expected] of VALUES) assert.deepEqual(configFrom({ [name]: value })[field], expected, `${name}=${value}`);
});

test("settings: nothing set gives the documented defaults, and the engine's defaults are the same ones", () => {
  const c = configFrom({});
  assert.deepEqual(
    [c.provider, c.ollamaModel, c.figureFallback, c.pageRerank, c.statementTool, c.fileListFirst, c.readSearchFirst, c.calcShape, c.calcDisplay, c.calcRefuse, c.emptyReplyNudge, c.ratioGuidance, c.facts, c.readMinPages, c.skillsDir, c.skillsDirExplicit, c.envFileFound],
    ["ollama", "gemma4:12b", "redact", false, false, true, false, "steps", "readable", true, true, false, "off", 3, "skills", false, false],
  );
  assert.deepEqual(DEFAULT_FEATURES, featuresOf(c));
});

test("settings: every bad value is named in one message, with the allowed values; nonsense is never taken as off", () => {
  const bad = { STATEMENT_TOOL: "yes", FILE_LIST_FIRST: "no", CALC_SHAPE: "other", PROVIDER: "openai", READ_MIN_PAGES: "6", OLLAMA_TEMPERATURE: "1e0", FACTS: "on", CONTEXT_TRIM_LINE: "2" };
  assert.throws(
    () => configFrom(bad),
    (err: Error) => {
      assert.match(err.message, /^8 settings are wrong:/);
      for (const re of [/STATEMENT_TOOL must be on or off \(or 1 or 0\) \(got "yes"\)/, /FILE_LIST_FIRST must be on or off/, /CALC_SHAPE must be "steps" or "expr"/, /PROVIDER must be "ollama", "anthropic" or "bedrock"/, /READ_MIN_PAGES must be a whole number from 0 to 5/, /OLLAMA_TEMPERATURE must be a number from 0 to 2/, /FACTS must be "off", "ask" or "auto"/, /CONTEXT_TRIM_LINE must be on or off/]) assert.match(err.message, re);
      return true;
    },
  );
  assert.throws(() => configFrom({ REASONING_HISTORY: "sometimes" }), /^Error: REASONING_HISTORY must be "drop", "latest" or "keep" \(got "sometimes"\)\.$/); // one problem: one plain line
});

test("settings: the environment wins over .env, .env over the default; each value says where it came from", () => {
  const dotenv = "STATEMENT_TOOL=on\nCALC_DISPLAY=exact\nOLLAMA_MODEL=qwen\n# a comment\nexport FACTS=\"ask\"\n";
  const c = configFrom({ CALC_DISPLAY: "readable" }, dotenv);
  assert.deepEqual([c.statementTool, c.calcDisplay, c.ollamaModel, c.facts, c.envFileFound], [true, "readable", "qwen3:14b", "ask", true]);
  const source = (name: string) => c.settings.find((s) => s.name === name)?.source;
  assert.deepEqual([source("STATEMENT_TOOL"), source("CALC_DISPLAY"), source("PAGE_RERANK")], [".env", "environment", "default"]);
  const flagged = withModel(configFrom({ OLLAMA_MODEL: "qwen" }), { provider: "ollama", model: "gemma4:12b" }, "command line"); // --model
  assert.equal(flagged.ollamaModel, "gemma4:12b");
  assert.deepEqual(settingsForAudit(flagged.settings).OLLAMA_MODEL, { value: "gemma4:12b", source: "command line" }); // the record names the model in use
  assert.equal(configFrom({}, "﻿FACTS=ask\n").facts, "ask"); // a .env saved with a byte-order mark (Windows PowerShell) reads the same
  assert.equal(configFrom({}, "SKILLS_DIR=mine\n").skillsDirExplicit, true);
  assert.throws(() => configFrom({}, "STATEMENT_TOOL=yes\n"), /STATEMENT_TOOL must be on or off \(or 1 or 0\) \(got "yes" in \.env\)/);
});

test("settings: a key in .env that is no setting is an error (a typo is never ignored); unknown variables in the environment are not", () => {
  assert.throws(() => configFrom({}, "STATMENT_TOOL=on\n"), /STATMENT_TOOL in \.env is not a HarFinX setting/);
  assert.doesNotThrow(() => configFrom({ STATMENT_TOOL: "on", PATH: "x" }));
  assert.doesNotThrow(() => configFrom({}, "ANTHROPIC_OAUTH_TOKEN=x\n")); // read (and refused by the Anthropic provider), not unknown
  assert.equal(configFrom({ ANTHROPIC_AUTH_TOKEN: "  " }).subscriptionTokenSet, true); // even spaces count as set
  assert.equal(configFrom({}).subscriptionTokenSet, false);
});

test("settings: what is shown and logged has no secret and no URL credentials; categories mark experiments and rollbacks", () => {
  const c = configFrom({ ANTHROPIC_API_KEY: "sk-ant-api03-secret", OLLAMA_BASE_URL: "http://user:pw@localhost:11434/v1" });
  const audit = settingsForAudit(c.settings);
  assert.deepEqual(audit.ANTHROPIC_API_KEY, { value: "set", source: "environment" });
  assert.deepEqual(audit.OLLAMA_BASE_URL, { value: "http://localhost:11434/v1", source: "environment" });
  assert.equal(settingsForAudit(configFrom({}).settings).ANTHROPIC_API_KEY.value, "not set");
  const listing = settingsListing(c.settings).join("\n");
  assert.doesNotMatch(listing + JSON.stringify(audit), /secret|pw@/);
  assert.match(listing, /STATEMENT_TOOL +off +\(default, experiment\)/);
  assert.match(listing, /CALC_REFUSE +on +\(default, rollback\)/);
  assert.match(listing, /READ_MIN_PAGES +3 +\(default\)/);
  assert.equal(c.settings.filter((s) => s.category === "experiment").length, 6);
  assert.equal(c.settings.filter((s) => s.category === "rollback").length, 4);
});

test("settings: the Amazon Bedrock provider's settings, defaults and secret key", () => {
  const d = configFrom({ PROVIDER: "bedrock" }); // reading never needs the key: model.ts checks it, so /settings works without one
  assert.deepEqual([d.provider, d.bedrockModel, d.bedrockRegion, d.bedrockApiKey], ["bedrock", "us.amazon.ergo-1.0", "us-west-2", ""]);
  const c = configFrom({ PROVIDER: "bedrock", BEDROCK_REGION: "us-east-2" }, "AWS_BEARER_TOKEN_BEDROCK=bedrock-api-key-TESTVALUE\nBEDROCK_MODEL=global.amazon.ergo-1.0\n");
  assert.deepEqual([c.bedrockModel, c.bedrockRegion, c.bedrockApiKey], ["global.amazon.ergo-1.0", "us-east-2", "bedrock-api-key-TESTVALUE"]);
  const audit = settingsForAudit(c.settings);
  assert.deepEqual(audit.AWS_BEARER_TOKEN_BEDROCK, { value: "set", source: ".env" });
  assert.doesNotMatch(settingsListing(c.settings).join("\n") + JSON.stringify(audit), /TESTVALUE/);
  assert.equal(settingsForAudit(d.settings).AWS_BEARER_TOKEN_BEDROCK.value, "not set");
});

test("settings: the audit record of a session on a chosen model says so, and the settings passed in keep their record", () => {
  const base = configFrom({ PROVIDER: "ollama" });
  const b = withModel(base, { provider: "bedrock", model: "us.example-1" });
  const row = (c: Config, n: string) => c.settings.find((s) => s.name === n);
  assert.deepEqual([row(b, "PROVIDER")?.shown, row(b, "PROVIDER")?.source, row(b, "BEDROCK_MODEL")?.shown, row(b, "BEDROCK_MODEL")?.source], ["bedrock", "session choice", "us.example-1", "session choice"]);
  assert.equal(row(b, "OLLAMA_MODEL")?.source, "default"); // an unchosen model keeps its record
  assert.deepEqual([row(base, "PROVIDER")?.shown, row(base, "BEDROCK_MODEL")?.shown], ["ollama", "us.amazon.ergo-1.0"]);
  const same = withModel(base, { provider: "ollama", model: base.ollamaModel }); // the default chosen in a session: nothing is marked
  assert.deepEqual(same.settings, base.settings);
  const typed = withModel(base, { provider: "ollama", model: base.ollamaModel }, "command line"); // typed on the command line: marked even when equal
  assert.equal(typed.settings.find((x) => x.name === "OLLAMA_MODEL")?.source, "command line");
});

test("settings: a retired setting found in .env is named as removed, not as unknown", () => {
  assert.throws(() => configFrom({}, "ALLOW_CLOUD_FILES=on\n"), /ALLOW_CLOUD_FILES in \.env was removed: file tools now work with every model.*Delete that line from \.env\./);
  assert.throws(() => configFrom({}, "SOMETHING_ELSE=1\n"), /SOMETHING_ELSE in \.env is not a HarFinX setting/);
});

test("settings: a model chosen for a session replaces only that model; the rest of the settings stay", () => {
  const base = configFrom({ PROVIDER: "ollama", AWS_BEARER_TOKEN_BEDROCK: "k", OLLAMA_TEMPERATURE: "0.3", OLLAMA_CONTEXT_LENGTH: "8192" });
  assert.equal(modelOf(base), "gemma4:12b");
  const b = withModel(base, { provider: "bedrock", model: "us.example-1" });
  assert.deepEqual([b.provider, modelOf(b), b.bedrockModel, b.ollamaModel, b.bedrockApiKey, b.ollamaTemperature, b.ollamaContext], ["bedrock", "us.example-1", "us.example-1", "gemma4:12b", "k", 0.3, 8192]);
  const a = withModel(base, { provider: "anthropic", model: "claude-x" });
  assert.deepEqual([a.provider, a.anthropicModel, modelOf(a)], ["anthropic", "claude-x", "claude-x"]);
  assert.equal(base.provider, "ollama", "the settings passed in are not changed");
  // the temperature is a setting of its own: it follows an Ollama model chosen while PROVIDER names another provider
  assert.equal(withModel(configFrom({ PROVIDER: "bedrock", OLLAMA_TEMPERATURE: "0.5" }), { provider: "ollama", model: "m" }).ollamaTemperature, 0.5);
});

test(".env.example names every setting, and each value written there is the setting's default", () => {
  const text = fs.readFileSync(".env.example", "utf8");
  assert.doesNotThrow(() => configFrom({}, text)); // the file loads as a .env exactly as copied
  const uncommented = text.replace(/^#\s*(?=[A-Z][A-Z0-9_]+=)/gm, "").replace(/\s+#.*$/gm, "");
  assert.doesNotThrow(() => configFrom({}, uncommented)); // and every value in it is valid, the CONTEXT_* examples included
  const written = new Map([...text.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=([^\s#]*)/gm)].map((m) => [m[1], m[2]]));
  const defaults = configFrom({});
  for (const s of defaults.settings) {
    assert.ok(written.has(s.name), `${s.name} is not in .env.example`);
    const value = written.get(s.name)!;
    if (value === "" || s.name === "ANTHROPIC_API_KEY" || s.shown === "(not set)") continue; // an empty line means unset; a setting with no single default (the CONTEXT_* knobs follow the level) is only named
    const parsed = configFrom({ [s.name]: value }).settings.find((x) => x.name === s.name)!;
    assert.equal(parsed.shown, s.shown, `${s.name}=${value} in .env.example is not its default (${s.shown})`);
  }
});

test("workspaces: WORKSPACES_DIR holds them, the chat opens WORKSPACES_DIR/default, WORKSPACE_DIR overrides, --workspace beats both", () => {
  const d = configFrom({});
  assert.deepEqual([d.workspacesDir, d.workspaceDir, d.uiPort], ["workspaces", "workspaces/default", 8787]);
  assert.equal(configFrom({ WORKSPACES_DIR: "all" }).workspaceDir, "all/default"); // the default follows the folder
  assert.equal(configFrom({ WORKSPACES_DIR: "all", WORKSPACE_DIR: "elsewhere" }).workspaceDir, "elsewhere"); // an explicit folder wins
  const named = configFrom({ WORKSPACES_DIR: "all", WORKSPACE_DIR: "elsewhere" }, undefined, { workspace: "acme" });
  assert.equal(named.workspaceDir, "all/acme"); // --workspace wins over WORKSPACE_DIR
  const shown = named.settings.find((s) => s.name === "WORKSPACE_DIR")!;
  assert.deepEqual([shown.shown, shown.source], ["all/acme", "command line"]);
  assert.throws(() => configFrom({}, undefined, { workspace: "../x" }), /plain name/);
  assert.throws(() => configFrom({}, undefined, { workspace: "CON" }), /plain name/);
});

test("UI_PORT: a whole number from 0 (a free port) to 65535", () => {
  assert.equal(configFrom({ UI_PORT: "0" }).uiPort, 0);
  assert.equal(configFrom({ UI_PORT: "9000" }).uiPort, 9000);
  assert.throws(() => configFrom({ UI_PORT: "70000" }), /UI_PORT must be a whole number from 0 to 65535/);
  assert.throws(() => configFrom({ UI_PORT: "http" }), /UI_PORT/);
});
