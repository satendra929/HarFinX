// The models a session can start on, whatever runs them: the models installed in Ollama, the Bedrock model the settings name when
// a Bedrock key is set, and Pi's Anthropic models when a Console API key is set. A provider with no key, or with a server that does
// not answer, adds nothing. Nothing is called that costs money: the list comes from the local Ollama server and from the settings.
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { isLoopbackUrl, modelOf, withoutCredentials, type Config, type ModelChoice, type Provider } from "./config.ts";
import { aliasOf, listInstalledModels, resolveModel } from "./modelChoice.ts";

export interface ModelOption extends ModelChoice {
  /** What the person reads in a list: the id, with its short name when it has one (`gemma4:12b (gemma)`), or the vendor's name. */
  label: string;
  /** Where it runs, in words. */
  where: string;
  /** Runs on this machine (Ollama on a loopback address). Anything else sends prompts and the files it reads to a provider. */
  local: boolean;
}

export interface ModelCatalog {
  models: ModelOption[];
  /** The model a session starts on unless the person picks another: the one the settings name when it is listed, else the first. Null when nothing is available. */
  default: ModelChoice | null;
  /** Why a provider has no models in the list (the server does not answer, a token that is not allowed); for the person to read. */
  notes: string[];
}

export interface CatalogDeps {
  /** The tags installed in Ollama; throws when the server cannot be reached. Tests pass a fake. */
  installed?: (baseUrl: string) => Promise<string[]>;
}

const PROVIDER_NAME: Record<Provider, string> = { ollama: "Ollama", bedrock: "Amazon Bedrock", anthropic: "Anthropic" };

/** How a model is written in a message or on the command line: `provider/model`. */
export const modelRef = (m: ModelChoice): string => `${m.provider}/${m.model}`;

export const sameModel = (a: ModelChoice, b: ModelChoice): boolean => a.provider === b.provider && a.model === b.model;

/** A tag from a server is text we did not write: at most 200 plain characters, at most 200 of them listed. */
const usableTag = (t: unknown): t is string => typeof t === "string" && t.length > 0 && t.length <= 200 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200b-\u200f\u2060\u061c\ufeff]/.test(t);
const MAX_LISTED = 200;

/** Builds the list. Order: Ollama, Bedrock, Anthropic. Never throws: a provider that cannot be listed becomes a note. */
export async function availableModels(cfg: Config, deps: CatalogDeps = {}): Promise<ModelCatalog> {
  const models: ModelOption[] = [];
  const notes: string[] = [];

  const local = isLoopbackUrl(cfg.ollamaBaseUrl);
  try {
    for (const tag of (await (deps.installed ?? listInstalledModels)(cfg.ollamaBaseUrl)).filter(usableTag).slice(0, MAX_LISTED)) {
      const short = aliasOf(tag);
      models.push({ provider: "ollama", model: tag, label: short ? `${tag} (${short})` : tag, where: local ? "this machine" : "a remote Ollama server", local });
    }
  } catch {
    notes.push(`No Ollama models are listed: the server at ${withoutCredentials(cfg.ollamaBaseUrl)} does not answer. Start Ollama to use a local model.`);
  }

  if (cfg.bedrockApiKey.trim()) {
    models.push({ provider: "bedrock", model: cfg.bedrockModel, label: cfg.bedrockModel, where: `${PROVIDER_NAME.bedrock} (${cfg.bedrockRegion})`, local: false });
  }

  if (cfg.subscriptionTokenSet || cfg.anthropicApiKey.includes("sk-ant-oat")) {
    // Said only when Anthropic was wanted (a key or PROVIDER=anthropic): a token for another tool in the environment is not our business.
    if (cfg.anthropicApiKey || cfg.provider === "anthropic") notes.push("No Anthropic models are listed: a subscription token is set, and only a Console API key (ANTHROPIC_API_KEY) is allowed.");
  } else if (cfg.anthropicApiKey) {
    for (const m of Object.values(ANTHROPIC_MODELS)) {
      models.push({ provider: "anthropic", model: m.id, label: m.name, where: PROVIDER_NAME.anthropic, local: false });
    }
  }

  const wanted: ModelChoice = { provider: cfg.provider, model: modelOf(cfg) };
  const first = models[0];
  const chosen = models.find((m) => sameModel(m, wanted)) ?? first;
  return { models, default: chosen ? { provider: chosen.provider, model: chosen.model } : null, notes };
}

const PROVIDERS: readonly string[] = ["ollama", "bedrock", "anthropic"];
/** Whether a typed name is this model: its id, or for an Ollama model also its short name and the tag the server lists with ":latest". */
const named = (m: ModelOption, name: string): boolean => m.model === name || (m.provider === "ollama" && (m.model === resolveModel(name) || m.model === `${resolveModel(name)}:latest`));

/**
 * Finds what a person typed among the models available: `provider/model`, an id, or an Ollama short name (`gemma`); with
 * `number: true` also a number from the list (1-based, for a person who has just seen it; never on the command line, where the
 * order of the list is not fixed). Throws an Error that says what to type instead, and why a provider has no models; the terminal prints it as it is.
 */
export function chooseModel(arg: string, catalog: ModelCatalog, opts: { number?: boolean } = {}): ModelOption {
  const a = arg.trim();
  const { models } = catalog;
  if (models.length === 0) throw new Error(`No model is available. ${[...catalog.notes, "Install a model with ollama pull, or add a key for a remote model to .env."].join(" ")}`);
  let hits: ModelOption[];
  if (opts.number && /^[0-9]+$/.test(a)) {
    const n = Number(a);
    if (n < 1 || n > models.length) throw new Error(`There is no model number ${a}: the list has ${models.length}.`);
    hits = [models[n - 1]];
  } else {
    const slash = a.indexOf("/");
    const provider = slash > 0 ? a.slice(0, slash).toLowerCase() : "";
    const byRef = PROVIDERS.includes(provider) ? models.filter((m) => m.provider === provider && named(m, a.slice(slash + 1).trim())) : [];
    hits = byRef.length ? byRef : models.filter((m) => named(m, a));
  }
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`"${a}" is more than one model (${hits.map(modelRef).join(", ")}). Write it as provider/model.`);
  const shown = models.slice(0, 8).map(modelRef).join(", ");
  const tag = resolveModel(a);
  const install = tag !== a ? ` "${a}" is ${tag}; install it with: ollama pull ${tag}.` : "";
  const why = catalog.notes.length ? ` ${catalog.notes.join(" ")}` : "";
  throw new Error(`"${a}" is not one of the models you can use: ${shown}${models.length > 8 ? `, and ${models.length - 8} more` : ""}.${install}${why}`);
}
