// The page scorer (PAGE_RERANK=on): one small request per page to the local Ollama server's native chat route, asking the chat
// model itself for a one-word answer and reading P(yes) from the first token's log-probabilities. The only I/O of the re-rank.
//
// - Local only: the server must be on this machine (same test as for the file tools). No redirects.
// - No `num_ctx` is sent: the server uses the window it loaded, so a scoring call never forces a model reload (the main model
//   talks over the OpenAI-compatible route and never sends one either).
// - Thinking is switched off with the family's own field from src/reasoning.ts (`scoringOff`); a model family without it is not
//   scored (one note in the result), because that switch was only validated for the families listed there.
// - Fail open: any failure (timeout, HTTP error, no yes/no token, user abort) is a result, never a throw; the search then keeps
//   BM25's order. After `maxFailedSearches` failed searches in a row the scorer switches itself off for the session (one note in
//   the result). Notes travel in results so that the engine prints them: nothing here writes to the terminal.
import { isLoopbackUrl } from "./config.ts";
import { scoringPrompt, yesProbability, type PageScoring, type ScoreResult, type ScoreTokens } from "./documents/rerank.ts";

export interface PageScorerOptions {
  /** The OpenAI-compatible base URL of the Ollama server (`.../v1`); the native route is derived from it. Must be on this machine. */
  baseUrl: string;
  /** The model in use now (read on every call, so /model is followed). */
  modelId: () => string;
  /** The request fields that switch thinking off for a one-token scoring call; undefined for a family that was not validated. */
  scoringOff: (modelId: string) => Record<string, unknown> | undefined;
  fetchFn?: typeof fetch;
  callTimeoutMs?: number;
  searchBudgetMs?: number;
  maxFailedSearches?: number;
  cacheEntries?: number;
}

export function createPageScorer(o: PageScorerOptions): PageScoring {
  if (!isLoopbackUrl(o.baseUrl)) throw new Error("PAGE_RERANK needs a model server on this machine.");
  const url = new URL(o.baseUrl).origin + "/api/chat";
  const doFetch = o.fetchFn ?? fetch;
  const callTimeout = o.callTimeoutMs ?? 8_000;
  const budget = o.searchBudgetMs ?? 20_000;
  const maxFailed = o.maxFailedSearches ?? 2;
  const maxCache = o.cacheEntries ?? 400;
  const cache = new Map<string, number>(); // (model, question, extract) -> P(yes): a repeated or overlapping search costs nothing
  const noted = new Set<string>();
  let failedInARow = 0;
  let disabled = false;

  async function one(id: string, off: Record<string, unknown>, question: string, extract: string, signal: AbortSignal, spent: ScoreTokens): Promise<number> {
    const res = await doFetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: id,
        stream: false,
        ...off,
        logprobs: true,
        top_logprobs: 8,
        options: { temperature: 0, seed: 7, num_predict: 3 },
        messages: [{ role: "user", content: scoringPrompt(question, extract) }],
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(callTimeout)]),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j: any = await res.json();
    // What the call used, as Ollama's native route reports it (prompt and generated tokens); counted before the reply is judged.
    spent.calls++;
    spent.input += Number.isFinite(j?.prompt_eval_count) ? j.prompt_eval_count : 0;
    spent.output += Number.isFinite(j?.eval_count) ? j.eval_count : 0;
    const p = yesProbability(j?.logprobs?.[0]?.top_logprobs ?? []);
    if (p === undefined) throw new Error("no yes/no token in the reply");
    return p;
  }

  return {
    async score(question, extracts, signal): Promise<ScoreResult> {
      const t = Date.now();
      const id = o.modelId();
      const off = o.scoringOff(id);
      if (!off) {
        const first = !noted.has(id);
        noted.add(id);
        return { ok: false, error: `not validated for ${id}`, ms: 0, ...(first ? { note: `Page ranking is off for ${id}: it has only been validated for some model families.` } : {}) };
      }
      if (disabled) return { ok: false, error: "switched off for this session after repeated failures", ms: 0 };
      const scores: number[] = [];
      let cached = 0;
      const tokens: ScoreTokens = { calls: 0, input: 0, output: 0 };
      try {
        const all = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(budget)]);
        for (const extract of extracts) {
          const key = `${id}\0${question}\0${extract}`;
          const hit = cache.get(key);
          if (hit !== undefined) {
            scores.push(hit);
            cached++;
            continue;
          }
          const p = await one(id, off, question, extract, all, tokens);
          if (cache.size >= maxCache) cache.clear();
          cache.set(key, p);
          scores.push(p);
        }
        failedInARow = 0;
        return { ok: true, scores, ms: Date.now() - t, cached, tokens };
      } catch (err) {
        if (signal?.aborted) return { ok: false, error: "aborted", ms: Date.now() - t, tokens }; // the user stopped the question: not a failure of the scorer
        const message = err instanceof Error ? err.message : String(err);
        let note: string | undefined;
        if (++failedInARow >= maxFailed && !disabled) {
          disabled = true;
          note = "Page ranking is switched off for this session: it failed repeatedly. Searches use the plain order.";
        }
        return { ok: false, error: message.slice(0, 160), ms: Date.now() - t, tokens, ...(note ? { note } : {}) };
      }
    },
  };
}
