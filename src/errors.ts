// Turns provider/transport error text into a message a person can act on. Unknown errors pass through, cleaned
// of terminal control characters (error text can contain server-controlled content).
import { cleanForTerminal } from "./guard.ts";
import type { Provider } from "./config.ts";

/** The wording that differs between providers (a new provider is a compile error until it has its words). */
const WORDS: Record<Provider, { timeout: string; connect: string; notFound: (model: string) => string; auth: string; throttled: string }> = {
  ollama: {
    timeout: "The model stopped responding (no data for several minutes). Ollama may be overloaded or the model got stuck. Try the question again; if it keeps happening, restart Ollama.",
    connect: "Cannot reach Ollama. Is it running? (start the Ollama app, then try again)",
    notFound: (model) => `Model not found. Run: ollama pull ${model}`,
    auth: "Authentication failed.",
    throttled: "The model server is busy. Try again in a moment.",
  },
  anthropic: {
    timeout: "The request to the model provider timed out. Try again in a moment.",
    connect: "Cannot reach the Anthropic API. Check your network connection.",
    notFound: (model) => `Model "${model}" was not found. Check ANTHROPIC_MODEL.`,
    auth: "Authentication failed. Check ANTHROPIC_API_KEY.",
    throttled: "The Anthropic API is rate limiting this key. Try again in a moment.",
  },
  bedrock: {
    timeout: "The request to Amazon Bedrock timed out. Try again in a moment.",
    connect: "Cannot reach Amazon Bedrock. Check your network connection and BEDROCK_REGION.",
    notFound: (model) => `Model "${model}" was not found. Check BEDROCK_MODEL and BEDROCK_REGION (an inference profile such as us.amazon.ergo-1.0 is needed, and it must be available in that Region).`,
    auth: "Authentication failed. Check AWS_BEARER_TOKEN_BEDROCK, and that the key may invoke the model.",
    throttled: "Amazon Bedrock is throttling the requests (quota). Try again in a moment.",
  },
};

/** For a provider name the type does not know (an old audit record): wording that names no provider. */
const GENERIC: (typeof WORDS)[Provider] = {
  timeout: "The request to the model provider timed out. Try again in a moment.",
  connect: "Cannot reach the model provider. Check your network connection.",
  notFound: (model) => `Model "${model}" was not found. Check the model setting.`,
  auth: "Authentication failed. Check the provider's API key setting.",
  throttled: "The model provider is rate limiting the requests. Try again in a moment.",
};

export function friendlyError(raw: string, provider: string, model: string): string {
  const m = raw.toLowerCase();
  const w = WORDS[provider as Provider] ?? GENERIC;
  if (/body timeout|headers timeout|und_err_|timed out|timeout/.test(m)) return w.timeout;
  if (m.includes("econnrefused") || m.includes("fetch failed") || m.includes("connection")) return w.connect;
  // Status codes match as whole numbers only, so a token count such as 40312 is not taken for an HTTP status.
  // Bedrock answers a wrong model id with a 400 "The provided model identifier is invalid."
  if (m.includes("not found") || /\b404\b/.test(m) || m.includes("model identifier is invalid")) return w.notFound(model);
  if (/\b(?:401|403)\b/.test(m) || m.includes("unauthorized") || m.includes("forbidden") || m.includes("api key")) return w.auth;
  if (/\b429\b/.test(m) || m.includes("too many requests") || m.includes("throttl")) return w.throttled;
  return cleanForTerminal(raw);
}
