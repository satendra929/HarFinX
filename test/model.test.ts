import { test } from "node:test";
import assert from "node:assert/strict";
import { BEDROCK_CONTEXT_WINDOW, BEDROCK_MAX_OUTPUT, createModelFor } from "../src/model.ts";
import { configFrom } from "../src/config.ts";
import { makePayloadHook } from "../src/payload.ts";
import { reasoningProfile } from "../src/reasoning.ts";

/** The Anthropic provider's settings, from these variables and this .env text: the same path as a real start. */
const anthropicCfg = (env: Record<string, string>, dotenv?: string) => configFrom({ PROVIDER: "anthropic", ...env }, dotenv);

test("the Anthropic provider refuses a subscription token in either variable, from the environment or .env, an OAuth-looking key and a missing key", () => {
  const key = { ANTHROPIC_API_KEY: "sk-ant-api03-fine" };
  for (const cfg of [anthropicCfg({ ...key, ANTHROPIC_OAUTH_TOKEN: "x" }), anthropicCfg({ ...key, ANTHROPIC_AUTH_TOKEN: "x" }), anthropicCfg(key, "ANTHROPIC_OAUTH_TOKEN=x\n")]) {
    assert.throws(() => createModelFor(cfg), /Subscription tokens are not allowed/);
  }
  assert.throws(() => createModelFor(anthropicCfg({ ANTHROPIC_API_KEY: "sk-ant-oat01-subscription" })), /subscription \(OAuth\) token/);
  assert.throws(() => createModelFor(anthropicCfg({})), /ANTHROPIC_API_KEY is missing/);
  assert.equal(createModelFor(anthropicCfg(key)).model.provider, "anthropic"); // a Console API key is accepted
});

test("the Anthropic key may live in .env only: the settings carry it, and the provider is built from the settings (nothing is sent)", () => {
  const cfg = anthropicCfg({}, "ANTHROPIC_API_KEY=sk-ant-api03-from-dotenv\n");
  assert.equal(cfg.anthropicApiKey, "sk-ant-api03-from-dotenv");
  assert.equal(createModelFor(cfg).model.provider, "anthropic"); // no "key is missing": model.ts reads the settings, not the environment
});

test("the local provider is not affected by the subscription variables (the check is for the Anthropic provider only)", () => {
  const { model } = createModelFor(configFrom({ ANTHROPIC_OAUTH_TOKEN: "x", ANTHROPIC_AUTH_TOKEN: "y" }));
  assert.equal(model.provider, "ollama");
});

const bedrockCfg = (env: Record<string, string> = {}) => configFrom({ PROVIDER: "bedrock", AWS_BEARER_TOKEN_BEDROCK: "bedrock-api-key-TESTVALUE", ...env });

test("Bedrock: the model is built from the settings (region URL, explicit request options, no reasoning switch, the whole window)", () => {
  const { model } = createModelFor(bedrockCfg());
  assert.equal(model.provider, "bedrock");
  assert.equal(model.id, "us.amazon.ergo-1.0");
  assert.equal(model.api, "openai-completions");
  assert.equal(model.baseUrl, "https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1");
  assert.equal(model.reasoning, false); // so no reasoning_effort is ever sent (Bedrock answers "none" with a 400)
  assert.equal(model.contextWindow, BEDROCK_CONTEXT_WINDOW);
  assert.equal(model.maxTokens, BEDROCK_MAX_OUTPUT);
  assert.ok(model.maxTokens >= 8192); // AWS: at least 8,192 because reasoning shares the cap
  assert.deepEqual(model.compat, { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: "max_completion_tokens" });
  assert.equal(createModelFor(bedrockCfg({ BEDROCK_REGION: "us-east-2", BEDROCK_MODEL: "global.amazon.ergo-1.0" })).model.baseUrl, "https://bedrock-runtime.us-east-2.amazonaws.com/openai/v1");
});

test("Bedrock: a missing key, a bad Region, the bare model id and a US profile in another Region are each refused with the way out", () => {
  assert.throws(() => createModelFor(configFrom({ PROVIDER: "bedrock" })), /AWS_BEARER_TOKEN_BEDROCK is missing/);
  assert.throws(() => createModelFor(bedrockCfg({ AWS_BEARER_TOKEN_BEDROCK: "   " })), /AWS_BEARER_TOKEN_BEDROCK is missing/);
  assert.throws(() => createModelFor(bedrockCfg({ BEDROCK_REGION: "evil.example.com/x?" })), /not an AWS Region name/);
  assert.throws(() => createModelFor(bedrockCfg({ BEDROCK_MODEL: "amazon.ergo-1.0" })), /inference profile: "us\.amazon\.ergo-1\.0".*"global\.amazon\.ergo-1\.0"/);
  assert.throws(() => createModelFor(bedrockCfg({ BEDROCK_REGION: "eu-west-1" })), /US profile but BEDROCK_REGION is eu-west-1/);
  assert.doesNotThrow(() => createModelFor(bedrockCfg({ BEDROCK_REGION: "eu-west-1", BEDROCK_MODEL: "global.amazon.ergo-1.0" })));
});

test("Bedrock: the request has the key as the bearer, a bounded reply cap, and none of the fields the service rejects (nothing is sent)", async () => {
  const { models, model } = createModelFor(bedrockCfg());
  let url = "";
  let headers: Record<string, string> = {};
  let body: any;
  const fetch = (async (u: unknown, init?: { headers?: unknown; body?: unknown }) => {
    url = String(u);
    const h = init?.headers;
    headers = Object.fromEntries((h instanceof Headers ? [...h.entries()] : Object.entries((h ?? {}) as Record<string, string>)).map(([k, v]) => [k.toLowerCase(), String(v)]));
    body = JSON.parse(String(init?.body ?? "{}"));
    throw new Error("offline test: no request is sent");
  }) as typeof globalThis.fetch;
  for await (const _ of models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never, { fetch } as never)) {
    // drain: the stream ends with an error event
  }
  assert.match(url, /^https:\/\/bedrock-runtime\.us-west-2\.amazonaws\.com\/openai\/v1\/chat\/completions/);
  assert.equal(headers.authorization, "Bearer bedrock-api-key-TESTVALUE");
  assert.equal(body.model, "us.amazon.ergo-1.0");
  assert.ok(body.max_completion_tokens > 0 && body.max_completion_tokens <= BEDROCK_MAX_OUTPUT);
  for (const field of ["store", "reasoning_effort", "max_tokens", "temperature"]) assert.equal(field in body, false, `${field} must not be sent`);
  assert.doesNotMatch(JSON.stringify(Object.entries(headers)).toLowerCase(), /claude-cli|anthropic|earendil|pi-ai|attribution/);
});

test("Bedrock: a request with tools, a reasoning level asked for and an earlier reasoning block carries no reasoning field, no strict flag and asks for usage", async () => {
  const { models, model } = createModelFor(bedrockCfg());
  const hook = makePayloadHook({ history: reasoningProfile("bedrock").history });
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const messages = [
    { role: "user", content: "add 1 and 2", timestamp: 0 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "I should call add.", thinkingSignature: "reasoning_content" },
        { type: "toolCall", id: "c1", name: "add", arguments: { a: 1, b: 2 } },
      ],
      api: "openai-completions",
      provider: "bedrock",
      model: model.id,
      usage,
      stopReason: "toolUse",
      timestamp: 1,
    },
    { role: "toolResult", toolCallId: "c1", toolName: "add", content: [{ type: "text", text: "3" }], isError: false, timestamp: 2 },
  ];
  const tools = [{ name: "add", description: "Adds two numbers.", parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } }];
  let body: any;
  const fetch = (async (_u: unknown, init?: { body?: unknown }) => {
    body = JSON.parse(String(init?.body ?? "{}"));
    throw new Error("offline test: no request is sent");
  }) as typeof globalThis.fetch;
  for await (const _ of models.streamSimple(model, { messages, tools } as never, { fetch, reasoning: "high", onPayload: (p: unknown) => hook(p) } as never)) {
    // drain: the stream ends with an error event
  }
  assert.equal("reasoning_effort" in body, false, "asking for a reasoning level must not send one: the model has no switch of that kind here");
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.ok(body.tools.length === 1 && !("strict" in body.tools[0].function), "no strict flag on the tool");
  const assistant = body.messages.find((m: any) => m.role === "assistant");
  assert.ok(assistant?.tool_calls?.length === 1);
  for (const f of ["reasoning", "reasoning_content", "reasoning_text", "reasoning_details"]) assert.equal(f in assistant, false, `${f} is not sent back`);
  assert.equal(body.messages.some((m: any) => m.role === "developer"), false);
});

/** The request headers Pi would send to the local server, captured by a fetch that never reaches the network. */
async function ollamaHeaders(): Promise<Record<string, string>> {
  const { models, model } = createModelFor(configFrom({}));
  let headers: Record<string, string> = {};
  const fetch = (async (_url: unknown, init?: { headers?: unknown }) => {
    const h = init?.headers;
    headers = Object.fromEntries(h instanceof Headers ? [...h.entries()] : Object.entries((h ?? {}) as Record<string, string>));
    throw new Error("offline test: no request is sent");
  }) as typeof globalThis.fetch;
  const stream = models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never, { fetch } as never);
  for await (const _ of stream) {
    // drain: the stream ends with an error event
  }
  return headers;
}

test("no identifying header is sent: no client attribution, no claude-cli user agent", async () => {
  const headers = await ollamaHeaders();
  assert.ok(Object.keys(headers).length > 0, "the request headers were captured");
  const text = JSON.stringify(Object.entries(headers)).toLowerCase();
  assert.doesNotMatch(text, /claude-cli|anthropic|earendil|pi-ai|attribution/);
});
