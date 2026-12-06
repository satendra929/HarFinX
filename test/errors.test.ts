import { test } from "node:test";
import assert from "node:assert/strict";
import { friendlyError } from "../src/errors.ts";

test("Ollama: its own wording for a timeout, a refused connection and a missing model", () => {
  assert.match(friendlyError("Headers Timeout Error", "ollama", "gemma4:12b"), /Ollama may be overloaded/);
  assert.match(friendlyError("fetch failed", "ollama", "gemma4:12b"), /Cannot reach Ollama/);
  assert.match(friendlyError("404 model not found", "ollama", "gemma4:12b"), /ollama pull gemma4:12b/);
});

test("Anthropic: names the Anthropic setting, and only for Anthropic", () => {
  assert.match(friendlyError("401 invalid x-api-key", "anthropic", "m"), /ANTHROPIC_API_KEY/);
  assert.match(friendlyError("404", "anthropic", "claude-x"), /ANTHROPIC_MODEL/);
  assert.doesNotMatch(friendlyError("401 unauthorized", "ollama", "m") + friendlyError("401 unauthorized", "bedrock", "m"), /ANTHROPIC/);
});

test("Bedrock: a wrong key (401 or 403), a wrong model or Region, throttling, a timeout and no connection each say what to check", () => {
  for (const raw of ["401 Unauthorized", "403 Forbidden: the key may not invoke this model", "Invalid API key"]) {
    assert.match(friendlyError(raw, "bedrock", "us.amazon.ergo-1.0"), /AWS_BEARER_TOKEN_BEDROCK/, raw);
  }
  assert.match(friendlyError("404 The model does not exist", "bedrock", "us.amazon.ergo-9"), /"us\.amazon\.ergo-9" was not found\. Check BEDROCK_MODEL and BEDROCK_REGION/);
  assert.match(friendlyError("429 Too many requests", "bedrock", "m"), /throttling/);
  assert.match(friendlyError("ThrottlingException", "bedrock", "m"), /throttling/);
  assert.match(friendlyError("request timed out", "bedrock", "m"), /Amazon Bedrock timed out/);
  assert.match(friendlyError("fetch failed", "bedrock", "m"), /Cannot reach Amazon Bedrock/);
});

test("a status code is matched as a whole number: a token count that contains 403 is not an authentication failure", () => {
  const raw = "400 prompt is too long: 140312 tokens > 131072 maximum";
  assert.equal(friendlyError(raw, "bedrock", "m"), raw);
});

test("the first matching kind wins: a timeout that mentions 401 is a timeout; a 403 that says not found is a missing model", () => {
  assert.match(friendlyError("request timed out after 401 ms", "bedrock", "m"), /timed out/);
  assert.match(friendlyError("403 model not found for this key", "bedrock", "m"), /was not found/);
});

test("throttling has its own wording per provider, and an unknown provider name gets the generic cloud wording", () => {
  assert.match(friendlyError("429", "ollama", "m"), /busy/);
  assert.match(friendlyError("429", "anthropic", "m"), /rate limiting/);
  assert.match(friendlyError("429", "bedrock", "m"), /throttling/);
  assert.match(friendlyError("fetch failed", "someone-else", "m"), /Cannot reach the model provider/);
});

test("an unknown provider name gets wording that names no provider", () => {
  for (const raw of ["fetch failed", "401", "404", "429", "timed out"]) {
    assert.doesNotMatch(friendlyError(raw, "someone-else", "m"), /Anthropic|Ollama|Bedrock|ANTHROPIC/i, raw);
  }
});

test("Bedrock: a wrong model id (a 400 \"model identifier is invalid\") is reported as a model to check, with the model named", () => {
  const raw = '400: {"message":"The provided model identifier is invalid."}';
  assert.match(friendlyError(raw, "bedrock", "us.amazon.ergo-9"), /"us\.amazon\.ergo-9" was not found\. Check BEDROCK_MODEL and BEDROCK_REGION/);
});

test("an unknown error passes through, cleaned of terminal control characters", () => {
  assert.equal(friendlyError("odd \u001b[31mred\u001b[0m failure", "bedrock", "m").includes("\u001b"), false);
});
