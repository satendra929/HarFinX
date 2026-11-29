import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_OLLAMA_CONTEXT, isLoopbackUrl, parseContextLength, withoutCredentials } from "../src/config.ts";

test("parseContextLength: unset, empty or blank means the default window", () => {
  assert.equal(parseContextLength(undefined), DEFAULT_OLLAMA_CONTEXT);
  assert.equal(parseContextLength(""), DEFAULT_OLLAMA_CONTEXT);
  assert.equal(parseContextLength("   "), DEFAULT_OLLAMA_CONTEXT);
  assert.equal(DEFAULT_OLLAMA_CONTEXT, 16384);
});

test("parseContextLength: a whole number of tokens is taken as written (surrounding spaces allowed)", () => {
  assert.equal(parseContextLength("8192"), 8192);
  assert.equal(parseContextLength(" 32768 "), 32768);
  assert.equal(parseContextLength("2048"), 2048);
  assert.equal(parseContextLength("1048576"), 1_048_576);
});

test("parseContextLength: rejects values that are not a sensible window, and says which variable", () => {
  for (const bad of ["abc", "8k", "8192.5", "-8192", "0", "2047", "1048577", "1e4", "0x2000"]) {
    assert.throws(() => parseContextLength(bad), /OLLAMA_CONTEXT_LENGTH must be a whole number/, bad);
  }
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

// ---- loadConfig: every switch, one table ---------------------------------------------------------------

import fs from "node:fs";
import { loadConfig, type Config } from "../src/config.ts";

/** Runs `fn` with these environment variables set (undefined deletes one) and restores them. */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// [variable, value, field, expected]. Each variable is set explicitly, so a local .env cannot change the outcome.
const SWITCHES: [string, string, keyof Config, unknown][] = [
  ["ALLOW_CLOUD_FILES", "1", "allowCloudFiles", true],
  ["ALLOW_CLOUD_FILES", "true", "allowCloudFiles", false], // privacy: only "1" opens file access to a remote model
  ["ALLOW_CLOUD_FILES", "yes", "allowCloudFiles", false],
  ["FIGURE_FALLBACK", "warn", "figureFallback", "warn"],
  ["FIGURE_FALLBACK", " WARN ", "figureFallback", "warn"],
  ["FIGURE_FALLBACK", "redact", "figureFallback", "redact"],
  ["FIGURE_FALLBACK", "anything", "figureFallback", "redact"],
  ["PAGE_RERANK", "on", "pageRerank", true],
  ["PAGE_RERANK", "yes", "pageRerank", false],
  ["STATEMENT_TOOL", "ON", "statementTool", true],
  ["STATEMENT_TOOL", "1", "statementTool", false],
  ["FILE_LIST_FIRST", "off", "fileListFirst", false],
  ["FILE_LIST_FIRST", "no", "fileListFirst", true],
  ["READ_SEARCH_FIRST", "on", "readSearchFirst", true],
  ["READ_SEARCH_FIRST", "true", "readSearchFirst", false],
  ["CALC_SHAPE", "expr", "calcShape", "expr"],
  ["CALC_SHAPE", "steps", "calcShape", "steps"],
  ["CALC_SHAPE", "other", "calcShape", "steps"],
  ["CALC_DISPLAY", " Exact ", "calcDisplay", "exact"],
  ["CALC_DISPLAY", "readable", "calcDisplay", "readable"],
  ["CALC_DISPLAY", "other", "calcDisplay", "readable"],
  ["CALC_REFUSE", "OFF", "calcRefuse", false],
  ["CALC_REFUSE", "on", "calcRefuse", true],
  ["CALC_REFUSE", "other", "calcRefuse", true],
  ["EMPTY_REPLY_NUDGE", "off", "emptyReplyNudge", false],
  ["EMPTY_REPLY_NUDGE", "on", "emptyReplyNudge", true],
  ["EMPTY_REPLY_NUDGE", "other", "emptyReplyNudge", true],
  ["RATIO_GUIDANCE", "on", "ratioGuidance", true],
  ["RATIO_GUIDANCE", "yes", "ratioGuidance", false],
];

test("loadConfig: each switch parses as documented (a table: variable, value, field, expected)", () => {
  for (const [name, value, field, expected] of SWITCHES) {
    assert.deepEqual(withEnv({ [name]: value }, () => loadConfig()[field]), expected, `${name}=${value}`);
  }
});

test("loadConfig: with nothing set, the defaults are the documented ones (skipped when a local .env exists: it would set them)", { skip: fs.existsSync(".env") }, () => {
  const unset = Object.fromEntries([...new Set(SWITCHES.map(([n]) => n)), "PROVIDER", "OLLAMA_TEMPERATURE"].map((n) => [n, undefined]));
  const c = withEnv(unset, () => loadConfig());
  assert.deepEqual(
    [c.provider, c.allowCloudFiles, c.figureFallback, c.pageRerank, c.statementTool, c.fileListFirst, c.readSearchFirst, c.calcShape, c.calcDisplay, c.calcRefuse, c.emptyReplyNudge, c.ratioGuidance],
    ["ollama", false, "redact", false, false, true, false, "steps", "readable", true, true, false],
  );
});

test("loadConfig: an unknown PROVIDER is an error; the Anthropic provider sends no temperature", () => {
  assert.throws(() => withEnv({ PROVIDER: "openai" }, () => loadConfig()), /PROVIDER must be "ollama" or "anthropic"/);
  assert.equal(withEnv({ PROVIDER: "anthropic", OLLAMA_TEMPERATURE: "0.5" }, () => loadConfig().ollamaTemperature), undefined);
  assert.equal(withEnv({ PROVIDER: "ollama", OLLAMA_TEMPERATURE: "0.5" }, () => loadConfig().ollamaTemperature), 0.5);
});
