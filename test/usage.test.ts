import { test } from "node:test";
import assert from "node:assert/strict";
import { addReply, addScoring, emptyTally, footerLine, limitReached, limitReason, usageReport, used } from "../src/usage.ts";

test("a reply adds every prompt token (cached ones too) as input, its output, reasoning and cost", () => {
  const t = emptyTally();
  addReply(t, { usage: { input: 100, cacheRead: 900, cacheWrite: 50, output: 40, reasoning: 30, cost: { total: 0.002 } }, stopReason: "toolUse" });
  addReply(t, { usage: { input: 200, output: 10 }, stopReason: "stop" });
  assert.equal(t.calls, 2);
  assert.equal(t.input, 1250);
  assert.equal(t.cached, 900);
  assert.equal(t.output, 50);
  assert.equal(t.reasoning, 30);
  assert.ok(Math.abs(t.cost - 0.002) < 1e-12);
  assert.equal(used(t), 1300);
});

test("a reply with no usage: Pi's stand-in for a failed request is not a call; one cut off while streaming is a call with unknown tokens", () => {
  const t = emptyTally();
  addReply(t, { usage: { input: 0, output: 0 }, stopReason: "error" });
  addReply(t, { stopReason: "error" });
  assert.equal(t.calls, 0);
  addReply(t, { usage: { input: 0, output: 0 }, stopReason: "aborted" });
  assert.equal(t.calls, 1);
  assert.equal(t.cutOff, 1);
  assert.equal(used(t), 0);
  addReply(t, { usage: { input: 500, output: 3 }, stopReason: "aborted" }); // a provider that reports input at the start (Anthropic)
  assert.equal(t.cutOff, 1);
  assert.equal(t.input, 500);
});

test("page scoring counts toward what the limits see", () => {
  const t = emptyTally();
  addScoring(t, { calls: 3, input: 2000, output: 3 });
  addScoring(t, { calls: 1, input: 600, output: 1 });
  assert.deepEqual(t.scoring, { calls: 4, input: 2600, output: 4 });
  assert.equal(used(t), 2604);
});

test("limitReached: off at 0; reached when what is used plus the next prompt meets the limit; the question limit is named first", () => {
  const q = emptyTally();
  const s = emptyTally();
  addReply(q, { usage: { input: 900, output: 50 } });
  addReply(s, { usage: { input: 5000, output: 50 } });
  assert.equal(limitReached(q, s, 900, { question: 0, session: 0 }), undefined);
  assert.equal(limitReached(q, s, 0, { question: 951, session: 0 }), undefined);
  assert.equal(limitReached(q, s, 0, { question: 950, session: 0 }), "question");
  assert.equal(limitReached(q, s, 900, { question: 1900, session: 0 }), undefined); // 950 + 900 < 1900
  assert.equal(limitReached(q, s, 950, { question: 1900, session: 0 }), "question");
  assert.equal(limitReached(q, s, 900, { question: 0, session: 5950 }), "session");
  assert.equal(limitReached(q, s, 900, { question: 1000, session: 5950 }), "question");
  assert.equal(limitReason("question", { question: 60000, session: 0 }), "token limit reached (60,000 per question)");
  assert.equal(limitReason("session", { question: 0, session: 500000 }), "token limit reached (500,000 per session)");
});

test("footerLine: the question's tokens, the session's in chat, and the meter; the cached part only when there is one", () => {
  const q = emptyTally();
  addReply(q, { usage: { input: 3240, cacheRead: 28000, output: 1210 } });
  const s = emptyTally();
  addReply(s, { usage: { input: 98400, output: 3520 } });
  assert.equal(footerLine(q, s, "context 45% (7.4k of 16.4k)"), "tokens 31.2k in (28.0k cached) · 1.2k out | session 98.4k in · 3.5k out | context 45% (7.4k of 16.4k)");
  assert.equal(footerLine(s, undefined, undefined), "tokens 98.4k in · 3.5k out");
});

test("usageReport: totals with input and output apart, the last question, the context, and the limits", () => {
  const s = emptyTally();
  s.questions = 2;
  addReply(s, { usage: { input: 1000, cacheRead: 96000, output: 4210, reasoning: 1900, cost: { total: 0.21 } } });
  addReply(s, { usage: { input: 0, output: 0 }, stopReason: "aborted" });
  addScoring(s, { calls: 9, input: 12000, output: 27 });
  const q = emptyTally();
  addReply(q, { usage: { input: 31240, output: 1210 } });
  const lines = usageReport(s, q, { used: 7412, window: 16384 }, { question: 60000, session: 500000 });
  assert.deepEqual(lines, [
    "Session: 2 questions, 2 model calls",
    "  input   97,000 tokens (96,000 cached)",
    "  output  4,210 tokens (1,900 reasoning)",
    "  page scoring: 9 calls, 12,000 in, 27 out",
    "  estimated cost: $0.21 (from the model's price table, not a bill)",
    "  1 reply was cut off while streaming: its tokens are not fully counted",
    "Last question: 31,240 in · 1,210 out, 1 model call",
    "Context at the last call: 7,412 of 16,384 tokens (45%)",
    "Limits: question 60,000 · session 500,000 (386,763 left)",
  ]);
  const none = usageReport(emptyTally(), undefined, undefined, { question: 0, session: 0 });
  assert.deepEqual(none, ["Session: 0 questions, 0 model calls", "  input   0 tokens", "  output  0 tokens", "Limits: none (TOKEN_LIMIT_QUESTION, TOKEN_LIMIT_SESSION)"]);
});
