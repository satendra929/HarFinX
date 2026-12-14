import { test } from "node:test";
import assert from "node:assert/strict";
import { availableModels, chooseModel, modelRef, sameModel } from "../src/modelCatalog.ts";
import { configFrom } from "../src/config.ts";

const up = (tags: string[]) => ({ installed: async () => tags });
const down = { installed: async (): Promise<string[]> => { throw new Error("connection refused"); } };
const ids = (c: Awaited<ReturnType<typeof availableModels>>) => c.models.map((m) => `${m.provider}/${m.model}`);

test("the installed Ollama models are listed, with a short name where there is one, and run on this machine", async () => {
  const c = await availableModels(configFrom({}), up(["gemma4:12b", "llama3:8b"]));
  assert.deepEqual(c.models.map((m) => [m.model, m.label, m.where, m.local]), [
    ["gemma4:12b", "gemma4:12b (gemma)", "this machine", true],
    ["llama3:8b", "llama3:8b", "this machine", true],
  ]);
  assert.deepEqual(c.notes, []);
});

test("an Ollama server on another machine is listed as remote", async () => {
  const c = await availableModels(configFrom({ OLLAMA_BASE_URL: "http://models.example:11434/v1" }), up(["m"]));
  assert.deepEqual(c.models.map((m) => [m.where, m.local]), [["a remote Ollama server", false]]);
});

test("a provider with no key adds nothing; a key adds its models, and local and remote are listed together", async () => {
  assert.deepEqual(ids(await availableModels(configFrom({}), up(["a"]))), ["ollama/a"]);
  const bedrock = await availableModels(configFrom({ AWS_BEARER_TOKEN_BEDROCK: "k", BEDROCK_REGION: "us-east-2" }), up(["a"]));
  assert.deepEqual(bedrock.models.map((m) => [m.provider, m.model, m.where, m.local]), [
    ["ollama", "a", "this machine", true],
    ["bedrock", "us.amazon.ergo-1.0", "Amazon Bedrock (us-east-2)", false],
  ]);
  const both = await availableModels(configFrom({ AWS_BEARER_TOKEN_BEDROCK: "k", ANTHROPIC_API_KEY: "sk-ant-api-test" }), up(["a"]));
  assert.equal(both.models[0].provider, "ollama");
  assert.equal(both.models[1].provider, "bedrock");
  const anthropic = both.models.filter((m) => m.provider === "anthropic");
  assert.ok(anthropic.length > 5, "Pi's catalog of Anthropic models");
  assert.ok(anthropic.every((m) => !m.local && m.where === "Anthropic" && m.label.length > 0));
  assert.ok(anthropic.some((m) => m.model === "claude-haiku-5-5"));
});

test("a server that does not answer becomes a note; the other providers are still listed", async () => {
  const c = await availableModels(configFrom({ AWS_BEARER_TOKEN_BEDROCK: "k", OLLAMA_BASE_URL: "http://user:secret@localhost:11434/v1" }), down);
  assert.deepEqual(ids(c), ["bedrock/us.amazon.ergo-1.0"]);
  assert.equal(c.notes.length, 1);
  assert.match(c.notes[0], /does not answer/);
  assert.doesNotMatch(c.notes[0], /secret/, "no password from the URL is shown");
});

test("a subscription token keeps Anthropic out of the list, with the reason", async () => {
  for (const env of [{ ANTHROPIC_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "sk-ant-api-x" }, { ANTHROPIC_API_KEY: "sk-ant-oat-x" }]) {
    const c = await availableModels(configFrom(env), up([]));
    assert.deepEqual(ids(c), []);
    assert.match(c.notes.join(" "), /subscription token/);
  }
});

test("a subscription token alone, with no Anthropic key and no wish for Anthropic, says nothing; with a key or PROVIDER=anthropic it says why", async () => {
  assert.deepEqual((await availableModels(configFrom({ ANTHROPIC_AUTH_TOKEN: "t" }), up(["a"]))).notes, []);
  assert.equal((await availableModels(configFrom({ ANTHROPIC_AUTH_TOKEN: "t", PROVIDER: "anthropic" }), up(["a"]))).notes.length, 1);
  assert.equal((await availableModels(configFrom({ ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_API_KEY: "sk-ant-api-x" }), up(["a"]))).notes.length, 1);
});

test("tags from a server that are empty, too long or hold control or direction characters are not listed, and at most 200 are", async () => {
  const tags = ["good:1", "", "x".repeat(201), "evil\u001b[31m:1", "bidi\u202e:1", "ok:2"];
  assert.deepEqual(ids(await availableModels(configFrom({}), up(tags))), ["ollama/good:1", "ollama/ok:2"]);
  const many = Array.from({ length: 500 }, (_, i) => `m${i}:1`);
  assert.equal((await availableModels(configFrom({}), up(many))).models.length, 200);
});

test("the default is the model the settings name when it is listed, else the first listed, else none", async () => {
  const tags = ["a", "gemma4:12b"];
  assert.deepEqual((await availableModels(configFrom({}), up(tags))).default, { provider: "ollama", model: "gemma4:12b" });
  assert.deepEqual((await availableModels(configFrom({ OLLAMA_MODEL: "zzz" }), up(tags))).default, { provider: "ollama", model: "a" });
  assert.deepEqual((await availableModels(configFrom({ PROVIDER: "bedrock", AWS_BEARER_TOKEN_BEDROCK: "k" }), up(tags))).default, { provider: "bedrock", model: "us.amazon.ergo-1.0" });
  assert.equal((await availableModels(configFrom({}), up([]))).default, null);
});

test("sameModel compares the provider and the id", () => {
  assert.equal(sameModel({ provider: "ollama", model: "m" }, { provider: "ollama", model: "m" }), true);
  assert.equal(sameModel({ provider: "ollama", model: "m" }, { provider: "bedrock", model: "m" }), false);
});

test("chooseModel finds a list number, provider/model, an id, a short name, or a name served with :latest", async () => {
  const c = await availableModels(configFrom({ AWS_BEARER_TOKEN_BEDROCK: "k" }), up(["qwen3:14b", "gemma4:12b", "mistral:latest"]));
  const ref = (a: string) => modelRef(chooseModel(a, c, { number: true }));
  assert.equal(ref("2"), "ollama/gemma4:12b");
  assert.equal(ref("4"), "bedrock/us.amazon.ergo-1.0");
  assert.equal(ref("gemma"), "ollama/gemma4:12b");
  assert.equal(ref("qwen3:14b"), "ollama/qwen3:14b");
  assert.equal(ref("mistral"), "ollama/mistral:latest");
  assert.equal(ref("ollama/gemma"), "ollama/gemma4:12b");
  assert.equal(ref("Bedrock/us.amazon.ergo-1.0"), "bedrock/us.amazon.ergo-1.0");
  assert.equal(ref("us.amazon.ergo-1.0"), "bedrock/us.amazon.ergo-1.0");
  assert.equal(ref("  gemma  "), "ollama/gemma4:12b");
});

test("chooseModel says what to type when nothing matches, when the name is ambiguous and when nothing is available", async () => {
  const c = await availableModels(configFrom({ AWS_BEARER_TOKEN_BEDROCK: "k", BEDROCK_MODEL: "gemma4:12b" }), up(["gemma4:12b"]));
  assert.throws(() => chooseModel("gemma4:12b", c), /more than one model \(ollama\/gemma4:12b, bedrock\/gemma4:12b\)\. Write it as provider\/model/);
  assert.equal(modelRef(chooseModel("bedrock/gemma4:12b", c)), "bedrock/gemma4:12b");
  assert.throws(() => chooseModel("phi4", c), /"phi4" is not one of the models you can use: ollama\/gemma4:12b, bedrock\/gemma4:12b\./);
  assert.throws(() => chooseModel("0", c, { number: true }), /There is no model number 0: the list has 2/);
  assert.throws(() => chooseModel("3", c, { number: true }), /There is no model number 3/);
  assert.equal(modelRef(chooseModel("gemma", c)), "ollama/gemma4:12b"); // a short name belongs to Ollama models only, so it is not ambiguous with the Bedrock id
  const many = await availableModels(configFrom({ ANTHROPIC_API_KEY: "sk-ant-api-x" }), up([]));
  assert.match((() => { try { chooseModel("nope", many); } catch (e) { return (e as Error).message; } return ""; })(), /, and 10 more\./); // 18 listed, 8 shown
  const none = await availableModels(configFrom({}), down);
  assert.throws(() => chooseModel("gemma", none), /No model is available\. No Ollama models are listed.*Start Ollama to use a local model\. Install a model with ollama pull, or add a key/);
});

test("chooseModel: a number is taken only when asked; the error carries the reason a provider has no models, and the install hint for a short name", async () => {
  const c = await availableModels(configFrom({ AWS_BEARER_TOKEN_BEDROCK: "k" }), down); // Ollama down, Bedrock available
  assert.throws(() => chooseModel("1", c), /"1" is not one of the models you can use: bedrock/); // a number on the command line means nothing
  assert.equal(modelRef(chooseModel("1", c, { number: true })), "bedrock/us.amazon.ergo-1.0");
  assert.throws(() => chooseModel("gemma", c), (e: Error) => /"gemma" is not one of the models/.test(e.message) && /"gemma" is gemma4:12b; install it with: ollama pull gemma4:12b/.test(e.message) && /does not answer/.test(e.message));
  assert.throws(() => chooseModel("anthropic/claude-x", c), /is not one of the models/);
  assert.equal(modelRef(chooseModel("bedrock/ us.amazon.ergo-1.0", c)), "bedrock/us.amazon.ergo-1.0"); // a space after the slash is ignored
  const tok = await availableModels(configFrom({ ANTHROPIC_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "sk-ant-api-x" }), up(["a"]));
  assert.throws(() => chooseModel("anthropic/claude-haiku-5-5", tok), /subscription token/);
});

test("tags with zero-width or mark characters are not listed", async () => {
  const tags = ["ok:1", "zero"+String.fromCharCode(0x200b)+"width:1", "mark"+String.fromCharCode(0x200f)+":1"];
  assert.deepEqual(ids(await availableModels(configFrom({}), up(tags))), ["ollama/ok:1"]);
});
