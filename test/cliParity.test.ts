// The CLI's output, byte for byte: a one-off question and a short chat, run as a real process (`node --import tsx src/cli.ts`)
// against a local stub of Ollama's chat route. The golden files were taken before the session code moved out of cli.ts, so
// any change to what the terminal shows (banners, tool lines, the answer with its marks, references, footer, stderr, exit
// code) fails here. Every setting with a default is pinned through the environment, so the project's .env cannot change the
// run or select a paid provider. Lines that depend on the machine rather than the code are dropped (see `normalise`).
// UPDATE_GOLDEN=1 rewrites the golden files: only on code whose output is known to be right.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configFrom, readDotenv } from "../src/config.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GOLDEN = path.join(ROOT, "test", "fixtures", "cli-parity");
const QUESTION = "What was revenue in 2023?";
const NOTES = "Annual summary (in millions)\nRevenue in 2023 was $1,234 million, up from $1,100 million in 2022.\n";

let base: string;
let server: http.Server;
let baseUrl: string;

/** One streamed chat completion: a read_file call first, then (after the tool result) an answer quoting the file. */
function reply(body: any): string[] {
  const msgs: any[] = body.messages ?? [];
  const afterTool = msgs.length > 0 && msgs[msgs.length - 1].role === "tool";
  const chunk = (delta: object, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
  const usage = { id: "c1", object: "chat.completion.chunk", model: body.model, choices: [], usage: { prompt_tokens: afterTool ? 1300 : 1200, completion_tokens: 20, total_tokens: afterTool ? 1320 : 1220 } };
  const parts = afterTool
    ? [chunk({ role: "assistant", content: "Revenue in 2023 was " }, null), chunk({ content: "$1,234 million." }, null), chunk({}, "stop")]
    : [chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "notes.txt" }) } }] }, null), chunk({}, "tool_calls")];
  return [...parts, usage].map((c) => `data: ${JSON.stringify(c)}\n\n`).concat("data: [DONE]\n\n");
}

before(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "finh-parity-")));
  fs.mkdirSync(path.join(base, "ws"));
  fs.mkdirSync(path.join(base, "audit"));
  fs.writeFileSync(path.join(base, "ws", "notes.txt"), NOTES);
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const line of reply(JSON.parse(raw))) res.write(line);
        res.end();
      } else if (req.method === "GET" && req.url?.endsWith("/api/tags")) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models: [{ name: "gemma4:12b" }, { name: "other:1" }] })); // the installed models (/model, --model)
      } else {
        res.writeHead(404).end(); // /api/ps: no context check
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

/**
 * The settings that have no default and are not secrets (OLLAMA_TEMPERATURE, REASONING_HISTORY, the CONTEXT_* knobs): the
 * environment cannot pin them to "unset", because an empty variable falls through to the project's .env. When that .env sets
 * one, the output may differ from the golden files (the /context lines do), so the tests are skipped with the names.
 */
function dotenvSetsUnpinnable(): string[] {
  const unpinnable = new Set(configFrom({}).settings.filter((s) => s.shown === "(not set)").map((s) => s.name));
  return configFrom({}, readDotenv()).settings.filter((s) => unpinnable.has(s.name) && s.source === ".env").map((s) => s.name);
}
const skipReason = (() => {
  const names = dotenvSetsUnpinnable();
  return names.length ? `the project's .env sets ${names.join(", ")}, which the test cannot unset` : undefined;
})();

/** The process environment with every setting pinned to its default, then the run's own values. */
function pinnedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const s of configFrom({}).settings) {
    if (s.shown === "(not set)" || s.shown === "not set") delete env[s.name]; // no default: unset here (from the .env only when skipReason says so; a secret does not change this output)
    else env[s.name] = s.shown;
  }
  return {
    ...env,
    PROVIDER: "ollama",
    OLLAMA_BASE_URL: baseUrl,
    WORKSPACE_DIR: path.join(base, "ws"),
    AUDIT_DIR: path.join(base, "audit"),
    SKILLS_DIR: "off",
    FORCE_COLOR: "0",
    // The remote keys are pinned to obvious fakes for every run: an unset or empty key would fall through to the project's .env, which may
    // hold a real one. No test asks a question on a remote model, and with these values none could reach a real provider.
    AWS_BEARER_TOKEN_BEDROCK: "test-key-not-real",
    ANTHROPIC_API_KEY: "sk-ant-api03-test-not-real",
  };
}

interface Run {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Runs the CLI; in chat mode each input line is sent only after the prompt asks for it (readline drops lines sent early). */
function runCli(args: string[], lines: string[] = [], extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { cwd: ROOT, env: { ...pinnedEnv(), ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let prompts = 0;
    child.stdout.on("data", (d) => {
      stdout += d;
      const seen = stdout.split("you> ").length - 1;
      while (prompts < seen) {
        const next = lines[prompts++];
        if (next === undefined) child.stdin.end();
        else child.stdin.write(next + "\n");
      }
    });
    child.stderr.on("data", (d) => (stderr += d));
    if (!lines.length) child.stdin.end();
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the CLI did not finish in time\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 60_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
  });
}

/** Paths of this run and lines that depend on the machine (the project's .env, the formulas file, a folder created) are taken out. */
function normalise(text: string): string {
  const variants = [base, base.replace(/\\/g, "/"), baseUrl];
  let t = text.replace(/\r\n/g, "\n");
  for (const v of variants) t = t.split(v).join(v === baseUrl ? "<STUB>" : "<TMP>");
  t = t.replace(/session-[0-9TZ-]+-[0-9a-f]{6}\.jsonl/g, "session-<ID>.jsonl");
  t = t.replace(/<TMP>[^\s\x1b]*/g, (p) => p.replace(/\\/g, "/")); // one separator, so the golden files hold on every system
  return t
    .split("\n")
    .filter((l) => !/No \.env found|Created workspace folder|Formulas \(formulas\.json\)/.test(l))
    .join("\n");
}

function check(name: string, run: Run): void {
  const actual = `exit code: ${run.code}\n--- stdout ---\n${normalise(run.stdout)}\n--- stderr ---\n${normalise(run.stderr)}\n`;
  const file = path.join(GOLDEN, `${name}.txt`);
  if (process.env.UPDATE_GOLDEN === "1") {
    fs.mkdirSync(GOLDEN, { recursive: true });
    fs.writeFileSync(file, actual);
    return;
  }
  assert.ok(fs.existsSync(file), `no golden file ${file}: run once with UPDATE_GOLDEN=1 on code whose output is known to be right`);
  assert.equal(actual, fs.readFileSync(file, "utf8"));
}

test("CLI parity: a one-off question prints exactly what it printed before", { skip: skipReason }, async () => {
  check("oneoff", await runCli([QUESTION]));
});

test("CLI parity: a chat (question, /context, /new, a second question, exit) prints exactly what it printed before", { skip: skipReason }, async () => {
  check("chat", await runCli([], [QUESTION, "/context", "/new", QUESTION, "exit"]));
});

// /usage in chat: it once stopped the chat (its record used `session`, a reserved audit key). Golden taken after the fix.
test("CLI parity: /usage in a chat prints the tallies and the chat goes on", { skip: skipReason }, async () => {
  check("chat-usage", await runCli([], [QUESTION, "/usage", "exit"]));
});

// Models: the terminal offers the same models as the page, local or remote. Not golden files: these look for lines, not whole outputs.
// The remote keys are fakes (pinnedEnv) and no question is asked on a remote model.

test("CLI models: --model takes any available model, by short name, tag or provider/model", async () => {
  const other = await runCli(["--model", "other:1"], ["exit"]);
  assert.match(other.stdout, /HarFinX chat .ollama\/other:1/);
  const short = await runCli(["--model=gemma"], ["exit"]);
  assert.match(short.stdout, /HarFinX chat .ollama\/gemma4:12b/);
  const remote = await runCli(["--model", "bedrock/us.amazon.ergo-1.0"], ["exit"]);
  assert.equal(remote.code, 0, remote.stderr);
  assert.match(remote.stdout, /HarFinX chat .bedrock\/us\.amazon\.ergo-1\.0/);
  assert.match(remote.stdout, /Model: CLOUD \(Amazon Bedrock/); // where it runs is stated, nothing is blocked
  assert.match(remote.stdout, /Files the model reads there are sent to the provider/);
});

test("CLI models: a model that is not available stops the start and names what is", async () => {
  const run = await runCli(["--model", "nope", QUESTION]);
  const numbered = await runCli(["--model", "2", QUESTION]); // a list number means nothing on the command line: the order of the list is not fixed
  assert.notEqual(numbered.code, 0);
  assert.match(numbered.stderr, /"2" is not one of the models you can use/);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /"nope" is not one of the models you can use: ollama\/gemma4:12b, ollama\/other:1/);
});

test("CLI models: /model lists every model with where it runs, switches within the provider, and sends another provider to a new chat", async () => {
  const run = await runCli([], ["/model", "/model other:1", "/model", "/model bedrock/us.amazon.ergo-1.0", "/model nope", "exit"]);
  assert.match(run.stdout, /Models you can use:/);
  assert.match(run.stdout, /1\. gemma4:12b \(gemma\)  \(this machine\)   <- in use/);
  assert.match(run.stdout, /2\. other:1  \(this machine\)\r?\n/);
  assert.match(run.stdout, /\d+\. us\.amazon\.ergo-1\.0  \(Amazon Bedrock \(/);
  assert.match(run.stdout, /Now using other:1\. The conversation continues/);
  assert.match(run.stdout, /2\. other:1  \(this machine\)   <- in use/); // the second list follows the switch
  assert.match(run.stdout, /bedrock\/us\.amazon\.ergo-1\.0 runs on Amazon Bedrock .*, and this chat is on ollama\/other:1\. Inside a chat only Ollama models can be switched: start a new chat on it with npm start -- --model bedrock\/us\.amazon\.ergo-1\.0/);
  assert.match(run.stderr, /"nope" is not one of the models you can use/);
});
