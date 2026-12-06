import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ERGO_US_RATES,
  KILLED_SURCHARGE_USD,
  EARLY_STOP_AFTER,
  backoffSeconds,
  classifyError,
  costOf,
  crossedWarnings,
  decideStop,
  lockHeld,
  nextPacing,
  scanSpend,
  seededOrder,
  spendOfLog,
  type StopInput,
} from "../eval/cost.ts";
import { parseAuditLog } from "../eval/lib.ts";

const R = ERGO_US_RATES;
const reply = (usage: Record<string, number>, stopReason = "stop") => JSON.stringify({ v: 1, type: "message", message: { role: "assistant", stopReason, content: [{ type: "text", text: "x" }], usage } });
const runEnd = (extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, type: "run_end", outcome: "ok", ...extra });

test("costOf prices fresh input, output, cache reads and cache writes at their own rates (a worked example: $0.0057)", () => {
  const c = costOf({ input: 12, output: 440, cacheRead: 4896, cacheWrite: 2962 }, R);
  assert.ok(Math.abs(c - 0.0057) < 0.0001, String(c));
  assert.equal(costOf({ input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, R), 1.1);
  assert.equal(costOf({ input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }, R), 3.3);
});

test("classifyError keeps only a class: a 429 body is a rate limit, 401 and 403 are the key, anything else is other, no text is the absence of an error", () => {
  assert.equal(classifyError('429: {"message":"Too many requests, please wait before trying again."}'), "rate_limit");
  assert.equal(classifyError("ThrottlingException"), "rate_limit");
  assert.equal(classifyError("403 Forbidden"), "auth");
  assert.equal(classifyError("401 Unauthorized"), "auth");
  assert.equal(classifyError("400: The provided model identifier is invalid."), "other");
  assert.equal(classifyError(undefined), undefined);
});

test("spendOfLog sums every reply's tokens; a log that ends is costed as is; one that never ended carries the killed-attempt surcharge", () => {
  const body = [reply({ input: 10, output: 100, cacheRead: 0, cacheWrite: 1000 }, "toolUse"), reply({ input: 5, output: 300, cacheRead: 1000, cacheWrite: 200 })];
  const finished = spendOfLog([...body, runEnd()].join("\n"), R);
  assert.equal(finished.calls, 2);
  assert.equal(finished.tokens.output, 400);
  assert.equal(finished.ended, true);
  assert.equal(finished.costUsd, costOf(finished.tokens, R));
  const killed = spendOfLog(body.join("\n") + "\n{\"type\":\"mess", R); // a partial last line is ignored
  assert.equal(killed.ended, false);
  assert.equal(killed.costUsd, costOf(killed.tokens, R) + KILLED_SURCHARGE_USD);
});

test("spendOfLog reads the way a question ended: a 429 error end is a rate_limit, with its tokens still counted", () => {
  const log = [reply({ input: 8, output: 858, cacheRead: 2295, cacheWrite: 3080 }, "toolUse"), runEnd({ outcome: "error", error: '429: {"message":"Too many requests"}' })].join("\n");
  const s = spendOfLog(log, R);
  assert.equal(s.outcome, "error");
  assert.equal(s.errorClass, "rate_limit");
  assert.ok(s.costUsd > 0.006 && s.costUsd < 0.008, String(s.costUsd));
});

test("scanSpend adds every attempt file under the folder, however deep: a retry's first attempt is still paid for", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evalcost-")); // left to the system's temp cleaning
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const usage = { input: 100, output: 1000, cacheRead: 0, cacheWrite: 0 };
  put("q1/a1/s.jsonl", [reply(usage), runEnd({ outcome: "error", error: "429" })].join("\n"));
  put("q1/a2/s.jsonl", [reply(usage), runEnd()].join("\n"));
  put("q2/a1/s.jsonl", reply(usage)); // never ended
  const total = scanSpend(dir, R);
  assert.equal(total.files, 3);
  assert.equal(total.unfinished, 1);
  assert.equal(total.calls, 3);
  const want = 3 * costOf({ input: 100, output: 1000, cacheRead: 0, cacheWrite: 0 }, R) + KILLED_SURCHARGE_USD;
  assert.ok(Math.abs(total.costUsd - want) < 1e-9, `${total.costUsd} against ${want}`);
  assert.equal(scanSpend(path.join(dir, "missing"), R).costUsd, 0);
});

const base: StopInput = { spent: 1, budget: 5, done: 10, total: 115, failuresInARow: 0, notRunInARow: 0, authFailed: false, stopFile: false, elapsedMs: 0, maxMs: 0 };

test("decideStop: each reason stops the run, and an ordinary state does not", () => {
  assert.equal(decideStop(base), undefined);
  assert.match(decideStop({ ...base, stopFile: true })!, /STOP file/);
  assert.match(decideStop({ ...base, authFailed: true })!, /key was refused/);
  assert.match(decideStop({ ...base, spent: 5 })!, /budget is spent/);
  assert.match(decideStop({ ...base, spent: 5.2 })!, /budget is spent/);
  assert.match(decideStop({ ...base, failuresInARow: 3 })!, /in a row ended in an error/);
  assert.match(decideStop({ ...base, notRunInARow: 3 })!, /rate-limited/);
  assert.match(decideStop({ ...base, maxMs: 1000, elapsedMs: 1000 })!, /time limit/);
  assert.equal(decideStop({ ...base, maxMs: 0, elapsedMs: 1e12 }), undefined); // 0 is no limit
});

test("decideStop: the early projection waits for enough questions, then stops a run that would cost over 1.25 times the budget", () => {
  const fast = { ...base, spent: 3, done: EARLY_STOP_AFTER - 1, total: 115 }; // 3 / 19 * 115 = 18: over, but too early to trust
  assert.equal(decideStop(fast), undefined);
  assert.match(decideStop({ ...fast, done: EARLY_STOP_AFTER })!, /would cost about/);
  assert.equal(decideStop({ ...base, spent: 2.3, done: 115, total: 115 }), undefined); // a typical full run passes
  assert.equal(decideStop({ ...base, spent: 1.0, done: 20, total: 115 }), undefined); // projects $5.75: over the budget of 5, under 1.25 times it
  assert.match(decideStop({ ...base, spent: 1.1, done: 20, total: 115 })!, /would cost about \$6\.33/); // projects $6.33, over $6.25
});

test("crossedWarnings reports a threshold once, when the spend passes it", () => {
  assert.deepEqual(crossedWarnings(2.0, 2.6, 5), [0.5]);
  assert.deepEqual(crossedWarnings(2.6, 3.0, 5), []);
  assert.deepEqual(crossedWarnings(1, 4.5, 5), [0.5, 0.8]);
});

test("backoff waits 60, 120 and 240 seconds, then stays at the last", () => {
  assert.deepEqual([1, 2, 3, 4].map(backoffSeconds), [60, 120, 240, 240]);
});

test("pacing doubles after a rate limit up to a ceiling and returns to the base after five clean questions", () => {
  let p = { pauseS: 10, clean: 0 };
  p = nextPacing(p, 10, "rate_limited");
  assert.equal(p.pauseS, 20);
  for (let i = 0; i < 6; i++) p = nextPacing(p, 10, "rate_limited");
  assert.equal(p.pauseS, 120);
  for (let i = 0; i < 4; i++) p = nextPacing(p, 10, "clean");
  assert.equal(p.pauseS, 120);
  p = nextPacing(p, 10, "clean");
  assert.deepEqual(p, { pauseS: 10, clean: 0 });
  assert.equal(nextPacing({ pauseS: 10, clean: 3 }, 10, "rate_limited").clean, 0);
});

test("seededOrder is a fixed permutation for a seed, differs between seeds, and is not the id order", () => {
  const ids = Array.from({ length: 115 }, (_, i) => String(i).padStart(5, "0"));
  const a = seededOrder(ids, "s1");
  assert.deepEqual(a, seededOrder(ids, "s1"));
  assert.deepEqual([...a].sort(), ids);
  assert.notDeepEqual(a, seededOrder(ids, "s2"));
  assert.notDeepEqual(a.slice(0, 20), ids.slice(0, 20));
  assert.deepEqual(ids.slice(0, 3), ["00000", "00001", "00002"]); // the input is not changed
});

test("lockHeld: only a running state with a live process holds the run", () => {
  const live = () => true;
  const dead = () => false;
  const running = JSON.stringify({ pid: 4242, startedAt: "x", state: "running" });
  assert.equal(lockHeld(running, live), true);
  assert.equal(lockHeld(running, dead), false);
  assert.equal(lockHeld(JSON.stringify({ pid: 4242, startedAt: "x", state: "finished" }), live), false);
  assert.equal(lockHeld(undefined, live), false);
  assert.equal(lockHeld("not json", live), false);
});

test("parseAuditLog reads what a remote run needs: cache tokens, reasoning, replies cut at the reply cap and a token-limit stop", () => {
  const log = [
    JSON.stringify({ type: "session_start", provider: "bedrock", model: "m", contextWindow: 1048568 }),
    reply({ input: 10, output: 500, cacheRead: 100, cacheWrite: 300, reasoning: 400 }, "length"),
    reply({ input: 20, output: 200, cacheRead: 400, cacheWrite: 0, reasoning: 50 }),
    runEnd({ tokenLimit: "question" }),
  ].join("\n");
  const s = parseAuditLog(log);
  assert.equal(s.cacheReadSum, 500);
  assert.equal(s.cacheWriteSum, 300);
  assert.equal(s.reasoningSum, 450);
  assert.equal(s.lengthStops, 1);
  assert.equal(s.tokenLimit, "question");
  assert.equal(s.outcome, "ok"); // a soft token stop still ends "ok": the flag is what tells
  assert.equal(s.promptTokensSum, 10 + 100 + 300 + 20 + 400);
});
