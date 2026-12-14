// Pre-commit check: refuses a commit that stages a secrets file, a new file that git ignores (only `git add -f` can stage
// one: anything in .gitignore or the local .git/info/exclude stays out), or a line that looks like a credential or a
// personal home folder. The git hook .git/hooks/pre-commit runs it; by hand: node scripts/check-staged-secrets.ts
// (Node 22.18 or later runs TypeScript directly).
//
// It prints where a finding is and which rule matched, never the matched text. Length limits keep short test fakes such as
// "sk-ant-api03-secret" out of the findings; a line that must hold a longer fake can carry the marker "secret-scan: allow".
// Personal words (a name, an email address) are read from .git/info/secret-scan-words, one per line, which is never committed.
// A pattern cannot see everything: read the staged diff too before committing.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

export type Finding = { file: string; line?: number; rule: string };

export const ALLOW_MARKER = "secret-scan: allow";

const PATH_RULES: { rule: string; test: (p: string) => boolean }[] = [
  { rule: "environment file", test: (p) => /(^|\/)\.env(\.|$)/.test(p) && !/(^|\/)\.env\.example$/.test(p) },
  { rule: "key or certificate file", test: (p) => /\.(pem|key|p12|pfx)$/i.test(p) || /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/.test(p) },
  { rule: "credentials file", test: (p) => /(^|\/)(\.npmrc|\.netrc|credentials(\.json)?)$/.test(p) },
  { rule: "local settings file", test: (p) => /(^|\/)[^/]*\.local\.[^/]+$/.test(p) },
  { rule: "audit log", test: (p) => p.startsWith("audit/") },
  { rule: "workspace data", test: (p) => /^workspaces?\//.test(p) },
];

export const IGNORED_RULE = "ignored by git (staged with -f)";

const CONTENT_RULES: { rule: string; re: RegExp }[] = [
  { rule: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { rule: "AWS access key id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: "Bedrock API key", re: /\bABSK[A-Za-z0-9+/]{40,}/ },
  { rule: "Bedrock API key", re: /bedrock-api-key-[A-Za-z0-9+/=_-]{40,}/ },
  { rule: "Anthropic API key", re: /sk-ant-[a-z]{3}\d{2}-[A-Za-z0-9_-]{40,}/ },
  { rule: "API key (sk- form)", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}/ },
  { rule: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/ },
  { rule: "Hugging Face token", re: /\bhf_[A-Za-z0-9]{30,}/ },
  {
    rule: "secret variable with a value",
    re: /\b(?:AWS_BEARER_TOKEN_BEDROCK|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_OAUTH_TOKEN|OPENAI_API_KEY|HF_TOKEN|GITHUB_TOKEN)["']?\s*[:=]\s*["']?[A-Za-z0-9+/=_.-]{30,}/,
  },
  { rule: "personal home folder path", re: /\b[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._-]+|\/Users\/[A-Za-z0-9._-]+\/|\/home\/[A-Za-z0-9._-]+\// },
];

/** Staged paths (as git prints them, forward slashes) that must never be committed. */
export function checkPaths(paths: string[]): Finding[] {
  const out: Finding[] = [];
  for (const file of paths) {
    const hit = PATH_RULES.find((r) => r.test(file));
    if (hit) out.push({ file, rule: hit.rule });
  }
  return out;
}

/** New staged files that git ignores, as findings; a path the path rules already named is not repeated. */
export function ignoredFindings(ignored: string[], already: Finding[] = []): Finding[] {
  const named = new Set(already.map((f) => f.file));
  return ignored.filter((file) => !named.has(file)).map((file) => ({ file, rule: IGNORED_RULE }));
}

/** The personal words file: one term per line; blank lines, lines starting with # and terms under 3 characters are skipped. */
export function parseWords(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 3 && !l.startsWith("#"))
    .map((l) => l.toLowerCase());
}

/** Added lines of a `git diff --cached -U0` text that match a rule or a personal word; one finding per line at most. */
export function scanDiff(diff: string, words: string[] = []): Finding[] {
  const out: Finding[] = [];
  let file = "";
  let line = 0;
  let inHeader = false;
  for (const raw of diff.split("\n")) {
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (text.startsWith("diff --git ")) {
      inHeader = true;
      file = "";
      continue;
    }
    if (inHeader) {
      if (text.startsWith("+++ ")) file = text.slice(4).replace(/^b\//, "");
      if (!text.startsWith("@@")) continue;
      inHeader = false;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (text.startsWith("+")) {
      const added = text.slice(1);
      if (file && file !== "/dev/null" && !added.includes(ALLOW_MARKER)) {
        const hit = CONTENT_RULES.find((r) => r.re.test(added));
        const lower = added.toLowerCase();
        const rule = hit ? hit.rule : words.some((w) => lower.includes(w)) ? "personal word (from .git/info/secret-scan-words)" : undefined;
        if (rule) out.push({ file, line, rule });
      }
      line++;
    } else if (text.startsWith(" ")) {
      line++;
    }
  }
  return out;
}

/** The refusal text: places and rule names only, never the matched text. */
export function report(findings: Finding[]): string {
  const lines = [`secret check: commit refused, ${findings.length} finding${findings.length === 1 ? "" : "s"} (the matched text is not shown).`];
  for (const f of findings) lines.push(`  ${f.file}${f.line === undefined ? "" : `:${f.line}`}  ${f.rule}`);
  lines.push(
    "Fix: unstage the file (git restore --staged <file>) or remove the value. If a real key was ever written to a tracked",
    `file, revoke it first. A deliberate fake can carry "${ALLOW_MARKER}" on its line.`,
  );
  return lines.join("\n");
}

function git(args: string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
}

/** Which of these paths a pattern in .gitignore, .git/info/exclude or the global excludes matches, tracked or not. */
function ignoredByGit(paths: string[]): string[] {
  if (paths.length === 0) return [];
  try {
    return execFileSync("git", ["check-ignore", "--no-index", "-z", "--stdin"], { input: paths.join("\0"), encoding: "utf8" }).split("\0").filter(Boolean);
  } catch (e) {
    if ((e as { status?: number }).status === 1) return []; // exit 1: none of them is ignored
    throw e;
  }
}

function main(): void {
  const paths = git(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]).split("\0").filter(Boolean);
  if (paths.length === 0) return;
  // Only new files: a file that is already tracked may still change even when an ignore pattern also matches it.
  const added = git(["diff", "--cached", "--name-only", "-z", "--diff-filter=A"]).split("\0").filter(Boolean);
  const diff = git(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "--diff-filter=ACMR"]);
  let words: string[] = [];
  const wordsFile = git(["rev-parse", "--git-path", "info/secret-scan-words"]).trim();
  if (fs.existsSync(wordsFile)) words = parseWords(fs.readFileSync(wordsFile, "utf8"));
  const pathFindings = checkPaths(paths);
  const findings = [...pathFindings, ...ignoredFindings(ignoredByGit(added), pathFindings), ...scanDiff(diff, words)];
  if (findings.length > 0) {
    console.error(report(findings));
    process.exit(1);
  }
  console.log(`secret check: ${paths.length} staged file${paths.length === 1 ? "" : "s"} clean.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
