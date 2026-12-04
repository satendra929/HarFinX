// The single place where a model provider is chosen.
// To add a provider: add one case in createModelFor().
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import type { Config } from "./config.ts";

// Hard constraint: Claude is used ONLY through a Console API key, never a Pro/Max subscription.
// The variables are read in src/config.ts (environment and .env alike); nothing here reads the environment.
function assertNoSubscriptionAuth(cfg: Config): void {
  if (cfg.subscriptionTokenSet) {
    throw new Error(
      "ANTHROPIC_OAUTH_TOKEN / ANTHROPIC_AUTH_TOKEN is set. Subscription tokens are not allowed. " +
        "Unset them and use a Console API key in ANTHROPIC_API_KEY.",
    );
  }
  if (cfg.anthropicApiKey.includes("sk-ant-oat")) {
    throw new Error("ANTHROPIC_API_KEY looks like a subscription (OAuth) token. Use a Console API key instead.");
  }
  if (!cfg.anthropicApiKey) {
    throw new Error("PROVIDER=anthropic but ANTHROPIC_API_KEY is missing. Add a Console API key to .env.");
  }
}

/** What Amazon Ergo allows (AWS model card): the whole window is available to the harness. */
export const BEDROCK_CONTEXT_WINDOW = 1_048_568;
/** Reply cap per request. AWS asks for at least 8,192 because the model always reasons and reasoning shares the cap; not the 128K maximum, because each request reserves its full cap against the account's quota. */
export const BEDROCK_MAX_OUTPUT = 16_384;

/** The Bedrock settings that cannot work, named with the way out. Checked here, like the Anthropic key, so `configFrom` stays pure. */
function assertBedrockSettings(cfg: Config): void {
  if (!cfg.bedrockApiKey.trim()) {
    throw new Error("PROVIDER=bedrock but AWS_BEARER_TOKEN_BEDROCK is missing. Create a Bedrock API key in the AWS console and add it to .env.");
  }
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/.test(cfg.bedrockRegion)) {
    throw new Error(`BEDROCK_REGION "${cfg.bedrockRegion}" is not an AWS Region name (for example us-west-2).`);
  }
  if (/^amazon\./.test(cfg.bedrockModel)) {
    throw new Error(`BEDROCK_MODEL "${cfg.bedrockModel}" cannot be called directly. Use an inference profile: "us.${cfg.bedrockModel}" (US Regions) or "global.${cfg.bedrockModel}".`);
  }
  if (/^us\./.test(cfg.bedrockModel) && !cfg.bedrockRegion.startsWith("us-")) {
    throw new Error(`BEDROCK_MODEL "${cfg.bedrockModel}" is the US profile but BEDROCK_REGION is ${cfg.bedrockRegion}. Use a US Region, or the "global." profile.`);
  }
}

export function createModelFor(cfg: Config): { models: ReturnType<typeof createModels>; model: Model<any> } {
  // No attribution headers.
  const models = createModels({ identity: { attribution: null } });

  switch (cfg.provider) {
    case "ollama": {
      const ollamaModel: Model<"openai-completions"> = {
        id: cfg.ollamaModel,
        name: `${cfg.ollamaModel} (Ollama)`,
        api: "openai-completions",
        provider: "ollama",
        baseUrl: cfg.ollamaBaseUrl,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: cfg.ollamaContext, // read from OLLAMA_CONTEXT_LENGTH, the variable the Ollama server must also have
        maxTokens: 4096,
        // Do NOT add `maxTokensField: "max_tokens"` here without also fixing the numbers above. Ollama ignores the
        // `max_completion_tokens` Pi sends by default, which is why replies are not cut today: Pi reserves a fixed
        // 4,096-token margin, so in a small window (8k) it would ask for almost no output once the prompt grows
        // past about half the window. A looping reply is stopped by src/runaway.ts instead.
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        // Pi merges these into every request body; Ollama's OpenAI-compatible API reads `temperature`. Unset: nothing is
        // sent and Ollama uses the model's own default.
        ...(cfg.ollamaTemperature !== undefined ? { samplingParams: { temperature: cfg.ollamaTemperature } } : {}),
      };
      models.setProvider(
        createProvider({
          id: "ollama",
          name: "Ollama",
          baseUrl: cfg.ollamaBaseUrl,
          // Ollama needs no key, but Pi's OpenAI client refuses an empty one: send a placeholder.
          auth: { apiKey: { name: "Ollama", resolve: async () => ({ auth: { apiKey: "ollama" } }) } },
          models: [ollamaModel],
          api: openAICompletionsApi(),
        }),
      );
      return { models, model: getOrThrow(models, "ollama", cfg.ollamaModel) };
    }
    case "anthropic": {
      assertNoSubscriptionAuth(cfg);
      // Own API-key-only provider. Do NOT use Pi's anthropicProvider(): it supports subscription OAuth.
      models.setProvider(
        createProvider({
          id: "anthropic",
          auth: { apiKey: { name: "Anthropic API key", resolve: async () => ({ auth: { apiKey: cfg.anthropicApiKey } }) } }, // the key from the settings (environment or .env), checked above
          models: Object.values(ANTHROPIC_MODELS),
          api: anthropicMessagesApi(),
        }),
      );
      return { models, model: getOrThrow(models, "anthropic", cfg.anthropicModel) };
    }
    case "bedrock": {
      assertBedrockSettings(cfg);
      // Amazon Bedrock's OpenAI-compatible Chat Completions route, through the same adapter as Ollama, so the request hook
      // (src/payload.ts) and the retry logic work unchanged. Pi's defaults for an unknown server are wrong here
      // (`store: false` would be sent), hence the explicit compat.
      const baseUrl = `https://bedrock-runtime.${cfg.bedrockRegion}.amazonaws.com/openai/v1`;
      const bedrockModel: Model<"openai-completions"> = {
        id: cfg.bedrockModel,
        name: `${cfg.bedrockModel} (Amazon Bedrock)`,
        api: "openai-completions",
        provider: "bedrock",
        baseUrl,
        // false: Pi then sends no `reasoning_effort` at all. The model always reasons at Bedrock's default effort, and
        // `reasoning_effort: "none"` is a 400 error, so this must never be sent.
        reasoning: false,
        input: ["text"],
        // US profile prices per million tokens (the global profile is 10% cheaper); for the cost record only.
        cost: { input: 1.1, output: 3.3, cacheRead: 0.033, cacheWrite: 1.375 },
        contextWindow: BEDROCK_CONTEXT_WINDOW,
        maxTokens: BEDROCK_MAX_OUTPUT,
        compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: "max_completion_tokens" },
      };
      models.setProvider(
        createProvider({
          id: "bedrock",
          name: "Amazon Bedrock",
          baseUrl,
          auth: { apiKey: { name: "Bedrock API key", resolve: async () => ({ auth: { apiKey: cfg.bedrockApiKey.trim() } }) } }, // from the settings, never process.env
          models: [bedrockModel],
          api: openAICompletionsApi(),
        }),
      );
      return { models, model: getOrThrow(models, "bedrock", cfg.bedrockModel) };
    }
  }
}

function getOrThrow(models: ReturnType<typeof createModels>, provider: string, id: string): Model<any> {
  const model = models.getModel(provider, id);
  if (!model) throw new Error(`Model "${id}" not found for provider "${provider}".`);
  return model;
}
