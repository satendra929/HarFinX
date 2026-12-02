import { test } from "node:test";
import assert from "node:assert/strict";
import { createModelFor } from "../src/model.ts";
import { configFrom } from "../src/config.ts";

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
