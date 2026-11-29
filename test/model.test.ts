import { test } from "node:test";
import assert from "node:assert/strict";
import { createModelFor } from "../src/model.ts";
import { loadConfig } from "../src/config.ts";

/** A full config for the Anthropic provider; only the fields under test are set. */
const anthropicCfg = (key: string) => ({ ...loadConfig({}), provider: "anthropic" as const, anthropicApiKey: key });

/** Runs `fn` with the two subscription variables set as given, and restores them. */
function withAuthEnv(env: { oauth?: string; auth?: string }, fn: () => void): void {
  const saved = { oauth: process.env.ANTHROPIC_OAUTH_TOKEN, auth: process.env.ANTHROPIC_AUTH_TOKEN };
  try {
    for (const [name, value] of [["ANTHROPIC_OAUTH_TOKEN", env.oauth], ["ANTHROPIC_AUTH_TOKEN", env.auth]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fn();
  } finally {
    for (const [name, value] of [["ANTHROPIC_OAUTH_TOKEN", saved.oauth], ["ANTHROPIC_AUTH_TOKEN", saved.auth]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("the Anthropic provider refuses a subscription token in either variable, an OAuth-looking key and a missing key", () => {
  withAuthEnv({ oauth: "x" }, () => assert.throws(() => createModelFor(anthropicCfg("sk-ant-api03-fine")), /Subscription tokens are not allowed/));
  withAuthEnv({ auth: "x" }, () => assert.throws(() => createModelFor(anthropicCfg("sk-ant-api03-fine")), /Subscription tokens are not allowed/));
  withAuthEnv({}, () => {
    assert.throws(() => createModelFor(anthropicCfg("sk-ant-oat01-subscription")), /subscription \(OAuth\) token/);
    assert.throws(() => createModelFor(anthropicCfg("")), /ANTHROPIC_API_KEY is missing/);
    const ok = createModelFor(anthropicCfg("sk-ant-api03-fine")); // a Console API key is accepted
    assert.equal(ok.model.provider, "anthropic");
  });
});

test("the local provider is not affected by the subscription variables (the check is for the Anthropic provider only)", () => {
  withAuthEnv({ oauth: "x", auth: "y" }, () => {
    const { model } = createModelFor({ ...loadConfig({}), provider: "ollama" as const });
    assert.equal(model.provider, "ollama");
  });
});

/** The request headers Pi would send to the local server, captured by a fetch that never reaches the network. */
async function ollamaHeaders(): Promise<Record<string, string>> {
  const { models, model } = createModelFor({ ...loadConfig({}), provider: "ollama" as const });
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
