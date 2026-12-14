import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPaths, ignoredFindings, parseWords, report, scanDiff, ALLOW_MARKER, IGNORED_RULE } from "../scripts/check-staged-secrets.ts";

// Fakes are built from parts so this file passes the check it tests.
const longTail = "Ab1".repeat(20);
const fake = {
  aws: "AKIA" + "Q".repeat(16),
  bedrockLong: "ABSK" + longTail,
  bedrockShort: "bedrock-api-key-" + longTail,
  anthropic: "sk-ant-" + "api03-" + longTail,
  github: "ghp_" + "x".repeat(36),
  privateKey: "-----BEGIN RSA " + "PRIVATE KEY-----",
  homePath: "C:" + "\\Users\\" + "someone\\project",
};

/** A staged diff of one new file with the given lines, as `git diff --cached -U0` prints it. */
function diffOf(file: string, lines: string[], start = 1): string {
  return [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "index 0000000..1111111",
    "--- /dev/null",
    `+++ b/${file}`,
    `@@ -0,0 +${start},${lines.length} @@`,
    ...lines.map((l) => "+" + l),
  ].join("\n");
}

test("paths: environment, key and credential files are refused; .env.example and ordinary files pass", () => {
  const refused = [".env", "config/.env.local", ".env.production", "certs/server.pem", "id_ed25519", ".npmrc", "x.local.json", "audit/s.jsonl", "workspaces/default/notes.txt", "workspace/eval/fb-1.txt"];
  const allowed = [".env.example", "src/config.ts", "src/documents/store.ts", "README.md", "test/env.test.ts"];
  assert.deepEqual(checkPaths(refused).map((f) => f.file), refused);
  assert.deepEqual(checkPaths(allowed), []);
});

test("ignored files: each new ignored file is a finding, once, even when a path rule already named it", () => {
  const already = checkPaths([".env"]);
  assert.deepEqual(ignoredFindings(["notes/private.md", ".env"], already), [{ file: "notes/private.md", rule: IGNORED_RULE }]);
  assert.deepEqual(ignoredFindings([]), []);
});

test("content: each credential form is found with its file and line", () => {
  const lines = [`a = "${fake.aws}"`, `b = "${fake.bedrockLong}"`, `c = "${fake.bedrockShort}"`, `d = "${fake.anthropic}"`, `e = "${fake.github}"`, fake.privateKey, `log("${fake.homePath}")`];
  const found = scanDiff(diffOf("src/x.ts", lines, 10));
  assert.deepEqual(found.map((f) => f.line), [10, 11, 12, 13, 14, 15, 16]);
  assert.ok(found.every((f) => f.file === "src/x.ts"));
  assert.equal(found[6].rule, "personal home folder path");
});

test("content: a secret variable with a long value is found; an empty one or a short test fake is not", () => {
  const found = scanDiff(diffOf(".env.example", ["AWS_BEARER_TOKEN_BEDROCK=" + longTail, "ANTHROPIC_API_KEY=", "AWS_BEARER_TOKEN_BEDROCK: \"bedrock-api-key-TESTVALUE\""]));
  assert.deepEqual(found.map((f) => [f.line, f.rule]), [[1, "secret variable with a value"]]);
});

test("content: the short fakes the test suite already uses are not findings", () => {
  const lines = ['{ ANTHROPIC_API_KEY: "sk-ant-api03-secret" }', '"sk-ant-oat01-subscription"', '"Bearer bedrock-api-key-TESTVALUE"', 'if (key.includes("sk-ant-oat"))'];
  assert.deepEqual(scanDiff(diffOf("test/model.test.ts", lines)), []);
});

test("content: removed lines, header lines and lines with the allow marker are skipped; line numbers follow each hunk", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1..2 100644",
    `--- a/src/a.ts`,
    `+++ b/src/a.ts`,
    "@@ -3 +3 @@",
    `-old ${fake.aws}`,
    `+new line with ${fake.aws} // ${ALLOW_MARKER}`,
    "@@ -20,0 +21,2 @@",
    "+fine",
    `+bad ${fake.github}`,
  ].join("\n");
  assert.deepEqual(scanDiff(diff), [{ file: "src/a.ts", line: 22, rule: "GitHub token" }]);
});

test("content: findings name the right file when several files are staged", () => {
  const diff = diffOf("one.ts", ["clean"]) + "\n" + diffOf("two.ts", ["clean", `k = "${fake.aws}"`]);
  assert.deepEqual(scanDiff(diff), [{ file: "two.ts", line: 2, rule: "AWS access key id" }]);
});

test("personal words: matched without regard to case; comments, blanks and very short terms are ignored", () => {
  const words = parseWords("# my words\n\nJane Example\njane@example.org\nab\n");
  assert.deepEqual(words, ["jane example", "jane@example.org"]);
  const found = scanDiff(diffOf("README.md", ["Written by JANE EXAMPLE", "contact Jane@Example.org", "nothing here"]), words);
  assert.deepEqual(found.map((f) => f.line), [1, 2]);
});

test("report: names places and rules, never the matched text", () => {
  const findings = [...checkPaths([".env"]), ...scanDiff(diffOf("src/x.ts", [`k = "${fake.anthropic}"`]))];
  const text = report(findings);
  assert.match(text, /2 findings/);
  assert.match(text, /\.env {2}environment file/);
  assert.match(text, /src\/x\.ts:1 {2}Anthropic API key/);
  assert.ok(!text.includes(fake.anthropic) && !text.includes(longTail));
});
