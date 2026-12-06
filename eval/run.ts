// FinanceBench pilot, part 2 (run): run each selected question through the harness, one at a time, and write
// one result file per question plus a manifest. Results come from each run's audit log only (never from stdout
// or the exit code). Local Ollama models by default. A paid remote model (PROVIDER=bedrock) runs only with
// --remote and --budget-usd <dollars>: then every attempt's audit log is costed (eval/cost.ts), the run stops itself at the
// budget, waits and retries after a rate limit (429), keeps one audit folder per attempt, and can be resumed.
// Usage: npm run eval:run -- [--mode evidence|page|doc] [--set pilot|filings5|all] [--limit N] [--ids 03029,03030]
//          [--run-id name] [--trials N] [--timeout-min 10] [--download]
//          remote only: --remote --budget-usd 5 [--pause-s 10] [--max-hours 3] [--seed text] [--resume]
//          (a file named STOP in the run folder ends a remote run before its next question or retry)
// Each run gets its own staged workspace (eval/data/workspaces/<run-id>) holding only what the mode needs: the evidence
// files (evidence mode) or the filing PDFs (page mode). Filings are downloaded from the dataset repository at the
// pinned commit (npm run eval:filings); --download lets this runner fetch a missing one.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { configFrom, loadConfig, readDotenv, settingsForAudit } from "../src/config.ts";
import { DEFAULT_LIMITS } from "../src/guard.ts";
import { PROJECT_ROOT } from "../src/workspace.ts";
import { discoverSkills } from "../src/skills/catalog.ts";
import {
  BACKOFF_SECONDS,
  ERGO_US_RATES,
  EXPECTED_USD_PER_QUESTION,
  MAX_ATTEMPTS,
  REMOTE_QUESTION_TOKEN_CAP,
  REMOTE_TIMEOUT_MIN,
  backoffSeconds,
  crossedWarnings,
  decideStop,
  lockHeld,
  nextPacing,
  noTokens,
  scanSpend,
  seededOrder,
  spendOfLog,
  type Pacing,
} from "./cost.ts";
import { loadDataset } from "./prepare.ts";
import { ensurePdf, questionSet } from "./filings.ts";
import {
  DATASET_COMMIT,
  DATASET_SHA256,
  MODES,
  PROMPT_TEMPLATES,
  buildPrompt,
  evidenceFileText,
  evidencePath,
  goldPages,
  hashFiles,
  parseAuditLog,
  pdfPath,
  pdfUrl,
  replayProvenance,
  parseDataset,
  renderResult,
  selectPilot,
  sha256Hex,
  shortId,
  type FbRecord,
  type Mode,
} from "./lib.ts";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const rel = (...p: string[]) => p.join("/"); // repo-relative, forward slashes (no absolute paths in results)

function srcHash(): string {
  const entries: [string, Buffer][] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".ts")) entries.push([path.relative(PROJECT_ROOT, full).replace(/\\/g, "/"), fs.readFileSync(full)]);
    }
  };
  walk(path.join(PROJECT_ROOT, "src"));
  return hashFiles(entries);
}

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { cwd: PROJECT_ROOT, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function modelDigest(baseUrl: string, model: string): Promise<string> {
  try {
    const res = await fetch(new URL("/api/tags", baseUrl).href, { signal: AbortSignal.timeout(5000) });
    const tags = (await res.json()) as { models?: { name: string; digest: string }[] };
    return tags.models?.find((m) => m.name === model)?.digest ?? "not found";
  } catch {
    return "unknown (Ollama not reachable)";
  }
}

/**
 * The settings every question's process gets from this runner (one place: the child's environment and the manifest read the same object).
 * Saved facts are always off (an earlier question's facts would reach a later one). Token limits are off for a local run (a limit
 * would cut answers short); a remote run caps one question (REMOTE_QUESTION_TOKEN_CAP) so a runaway cannot spend freely. Skills are
 * off unless --skills <folder> is given (a skill would change every answer). A remote run also names its provider, so what was
 * confirmed with --remote is what runs. .env never overrides a set variable.
 */
function evalEnv(workspaceRel: string, provider: string, remote: boolean): Record<string, string> {
  return {
    WORKSPACE_DIR: workspaceRel,
    SKILLS_DIR: arg("skills") ?? "off",
    FACTS: "off",
    TOKEN_LIMIT_QUESTION: remote ? String(REMOTE_QUESTION_TOKEN_CAP) : "0",
    TOKEN_LIMIT_SESSION: "0",
    ...(remote ? { PROVIDER: provider } : {}),
  };
}

/** Spawn the CLI directly (no npm/cmd wrapper, no shell), so the question is one intact argument and a kill really stops it. */
function runOne(prompt: string, auditDirRel: string, env: Record<string, string>, timeoutMs: number): Promise<{ timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", prompt], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, AUDIT_DIR: auditDirRel, ...env }, // one audit folder per question (per attempt in a remote run), one staged workspace per run
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    child.stderr.resume(); // drain so the child cannot block; never stored (it can contain absolute paths)
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve({ timedOut });
    };
    child.on("close", done);
    child.on("error", done);
  });
}

/** A clean workspace for one run, holding only what the mode needs. Returns its repo-relative path and the PDF hashes. */
async function stageWorkspace(runId: string, mode: Mode, picked: FbRecord[], allowDownload: boolean): Promise<{ workspaceRel: string; pdfs: Record<string, string> }> {
  const workspaceRel = rel("eval", "data", "workspaces", runId);
  const dir = path.join(PROJECT_ROOT, workspaceRel);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const pdfs: Record<string, string> = {};
  if (mode === "evidence") {
    for (const rec of picked) {
      const target = path.join(dir, evidencePath(rec.financebench_id));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, evidenceFileText(rec), "utf8"); // written by this script; the agent only reads it through read_file
    }
  } else {
    for (const doc of [...new Set(picked.map((r) => r.doc_name))].sort()) {
      const source = await ensurePdf(doc, () => allowDownload);
      const target = path.join(dir, pdfPath({ doc_name: doc } as FbRecord));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
      pdfs[doc] = sha256Hex(fs.readFileSync(target));
    }
  }
  return { workspaceRel, pdfs };
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  // A paid remote model needs two explicit flags: --remote (questions and filing text leave this machine) and a budget.
  const remote = cfg.provider !== "ollama";
  if (remote && cfg.provider !== "bedrock") throw new Error("The eval runs local Ollama models, or Amazon Bedrock with --remote and --budget-usd.");
  const budget = Number(arg("budget-usd") ?? "0");
  if (remote) {
    if (!process.argv.includes("--remote")) throw new Error("PROVIDER=bedrock sends the questions and the filing text to a paid remote service. Add --remote and --budget-usd <dollars> to confirm.");
    if (!(budget > 0)) throw new Error("A remote run needs --budget-usd <dollars> (no default): the run stops itself when the spend reaches it.");
  } else if (process.argv.includes("--remote") || arg("budget-usd")) {
    throw new Error("--remote and --budget-usd are for a remote provider; PROVIDER is ollama.");
  }
  const resume = process.argv.includes("--resume");
  if (resume && !remote) throw new Error("--resume is for remote runs.");

  const mode = (arg("mode") ?? "evidence") as Mode;
  if (!MODES.includes(mode)) throw new Error("--mode must be evidence, page or doc");
  const set = arg("set") ?? "pilot";
  if (set !== "pilot" && set !== "filings5" && set !== "all") throw new Error("--set must be pilot, filings5 or all");
  const rows = parseDataset(await loadDataset());
  let picked = set === "pilot" ? selectPilot(rows) : questionSet(rows, set);
  const ids = arg("ids")?.split(",").map((s) => s.trim());
  if (ids) picked = picked.filter((r) => ids.includes(shortId(r.financebench_id)));
  // A remote run takes the questions in a fixed random order (a seed), so an early stop or a --limit smoke run is not an id-ordered slice.
  const seed = arg("seed") ?? "harfinx-ergo-115";
  if (remote) picked = seededOrder(picked, seed);
  const limit = Number(arg("limit") ?? picked.length);
  picked = picked.slice(0, limit);
  if (picked.length === 0) throw new Error("No questions selected.");

  // Optional experiment aid: text put before every question (to apply guidance to all questions without relying on the model to load a skill). Read first, so a wrong path fails before any run folder exists.
  const promptPrefix = arg("prompt-prefix") ? fs.readFileSync(path.resolve(PROJECT_ROOT, arg("prompt-prefix")!), "utf8").replace(/\r\n/g, "\n").trimEnd() + "\n\n" : "";

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const runId = arg("run-id") ?? `run-${stamp}`;
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) throw new Error("--run-id may contain only letters, digits, . _ -");
  const runDir = path.join(PROJECT_ROOT, "eval", "runs", runId);
  // Checked before any folder is made: the expected cost against the budget.
  const trials = Math.max(1, Number(arg("trials") ?? 1));
  const projection = picked.length * trials * EXPECTED_USD_PER_QUESTION;
  if (remote && !resume && projection > budget) throw new Error(`The projection ($${projection.toFixed(2)} for ${picked.length * trials} question runs at about $${EXPECTED_USD_PER_QUESTION} each) is over the budget ($${budget}).`);
  const lockPath = path.join(runDir, "run.lock");
  let oldManifest: any;
  if (resume) {
    if (!fs.existsSync(path.join(runDir, "manifest.json"))) throw new Error(`--resume needs the run folder ${rel("eval", "runs", runId)} with its manifest.json`);
    oldManifest = JSON.parse(fs.readFileSync(path.join(runDir, "manifest.json"), "utf8"));
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    if (lockHeld(fs.existsSync(lockPath) ? fs.readFileSync(lockPath, "utf8") : undefined, alive)) throw new Error("Another runner holds this run (run.lock names a live process).");
    picked = (oldManifest.questions as string[]).map((id) => rows.find((r) => r.financebench_id === id)).filter((r): r is FbRecord => r !== undefined);
  } else {
    if (fs.existsSync(runDir)) throw new Error(`Run folder already exists: ${rel("eval", "runs", runId)} (never overwritten)`);
    fs.mkdirSync(runDir, { recursive: true });
  }
  const startedAtIso = new Date().toISOString();
  const writeLock = (state: "running" | "finished") => fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: startedAtIso, state }) + "\n");
  if (remote) writeLock("running");
  const timeoutMs = Number(arg("timeout-min") ?? (remote ? REMOTE_TIMEOUT_MIN : 10)) * 60_000;
  let workspaceRel: string;
  let pdfs: Record<string, string>;
  if (resume) {
    workspaceRel = oldManifest.workspace;
    pdfs = oldManifest.pdfSha256;
    if (!fs.existsSync(path.join(PROJECT_ROOT, workspaceRel))) throw new Error(`The staged workspace ${workspaceRel} is missing; a resume needs it.`);
  } else {
    ({ workspaceRel, pdfs } = await stageWorkspace(runId, mode, picked, process.argv.includes("--download")));
  }
  const unpdfVersion = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")).dependencies?.unpdf ?? "none";
  const env = evalEnv(workspaceRel, cfg.provider, remote);

  const freshManifest = {
    runId,
    mode:
      mode === "evidence"
        ? "evidence-provided: gold evidence snippet given as a file; n=" + picked.length
        : mode === "page"
          ? "page: the whole filing as a PDF, the gold PDF page named in the question; n=" + picked.length
          : "doc: the whole filing as a PDF named in the question; the model has to find the page; n=" + picked.length,
    set,
    workspace: workspaceRel,
    pdfSha256: pdfs,
    pdfReader: mode === "evidence" ? "n/a" : `unpdf ${unpdfVersion}`,
    startedAt: new Date().toISOString(),
    git: { commit: git(["rev-parse", "HEAD"]), uncommittedChanges: git(["status", "--porcelain"]) !== "" },
    srcSha256: srcHash(),
    dataset: { upstreamCommit: DATASET_COMMIT, sha256: DATASET_SHA256 },
    promptTemplate: PROMPT_TEMPLATES[mode],
    model: remote
      ? { provider: cfg.provider, name: cfg.bedrockModel, region: cfg.bedrockRegion, digest: "none: the provider can change the model behind this id, so the run cannot be reproduced later" }
      : { provider: cfg.provider, name: cfg.ollamaModel, digest: await modelDigest(cfg.ollamaBaseUrl, cfg.ollamaModel) },
    sampling: remote ? "model defaults (the harness sets no temperature or seed; the model always reasons, hidden)" : "model/Ollama defaults (the harness sets no temperature or seed)",
    limits: DEFAULT_LIMITS,
    timeoutMinutes: timeoutMs / 60_000,
    node: process.version,
    note: remote ? "Paid remote run: see `remote`. Durations include network time, rate-limit waits are not in them." : "The first question also pays the model load time.",
    trials,
    // Only a remote run: what was confirmed and the protections that applied (eval/cost.ts).
    ...(remote
      ? {
          remote: {
            budgetUsd: budget,
            rates: ERGO_US_RATES,
            projectionUsd: Number(projection.toFixed(2)),
            tokenCapPerQuestion: REMOTE_QUESTION_TOKEN_CAP,
            maxAttempts: MAX_ATTEMPTS,
            backoffSeconds: BACKOFF_SECONDS,
            pauseS: Number(arg("pause-s") ?? "10"),
            maxHours: Number(arg("max-hours") ?? "0"),
            order: `seeded shuffle, seed "${seed}"`,
          },
        }
      : {}),
    // Every setting as each question's process reads it (its own AUDIT_DIR aside): value and where it came from.
    settings: settingsForAudit(configFrom({ ...process.env, ...env }, readDotenv()).settings),
    // Skills are off in an eval run unless --skills <folder> is given; then each skill's name and hash are recorded (the audit logs hold them too).
    skills: arg("skills") ? { dir: arg("skills"), loaded: discoverSkills({ dir: arg("skills")!, explicit: true }).skills.map((s) => ({ name: s.name, sha256: s.sha256 })) } : "off",
    promptPrefix: promptPrefix ? { file: arg("prompt-prefix"), sha256: sha256Hex(Buffer.from(promptPrefix, "utf8")) } : "none",
    questions: picked.map((r) => r.financebench_id),
  };
  const manifest = resume ? { ...oldManifest, resumes: [...(oldManifest.resumes ?? []), startedAtIso] } : freshManifest;
  fs.writeFileSync(path.join(runDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  const modelName = remote ? cfg.bedrockModel : cfg.ollamaModel;
  console.log(`Run ${runId}${resume ? " (resumed)" : ""}: ${picked.length} question(s) x ${trials} trial(s), model ${modelName}, timeout ${timeoutMs / 60_000} min each`);
  if (remote) console.log(`Remote run: budget $${budget.toFixed(2)}, projection about $${projection.toFixed(2)}, question cap ${REMOTE_QUESTION_TOKEN_CAP} tokens, Region ${cfg.bedrockRegion}. Create a file named STOP in ${rel("eval", "runs", runId)}/ to end it early.`);

  // ---- remote protections (see eval/cost.ts): the spend is read from every attempt's audit file, not kept as a running total.
  const attemptsRoot = path.join(runDir, "attempts");
  const ledgerPath = path.join(runDir, "cost.jsonl");
  const stopPath = path.join(runDir, "STOP");
  const startMs = Date.now();
  const maxMs = Number(arg("max-hours") ?? "0") * 3_600_000;
  const basePause = Number(arg("pause-s") ?? "10");
  const sleepS = async (seconds: number) => {
    for (let s = 0; s < seconds && !fs.existsSync(stopPath); s++) await new Promise((r) => setTimeout(r, 1000)); // a STOP file ends the wait at once
  };
  const phantomOf = (): number => (fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, "utf8").split("\n").reduce((n, l) => { try { return n + (JSON.parse(l).phantomUsd ?? 0); } catch { return n; } }, 0) : 0);
  let phantom = remote ? phantomOf() : 0; // a killed attempt that wrote no log at all: costed at the surcharge, kept in the ledger
  let spent = remote ? scanSpend(attemptsRoot, ERGO_US_RATES).costUsd + phantom : 0;
  let pacing: Pacing = { pauseS: basePause, clean: 0 };
  let failuresInARow = 0;
  let notRunInARow = 0;
  let authFailed = false;
  let rateLimitEvents = 0;
  const notRun: string[] = [];
  let stopped: string | undefined;

  const outcomes: Record<string, number> = {};
  const jobs = picked.flatMap((rec) => Array.from({ length: trials }, (_, k) => ({ rec, k })));
  const sidOf = (rec: FbRecord, k: number) => (trials === 1 ? shortId(rec.financebench_id) : `${shortId(rec.financebench_id)}-t${k + 1}`);
  let done = remote ? jobs.filter(({ rec, k }) => fs.existsSync(path.join(runDir, `${sidOf(rec, k)}.md`))).length : 0;
  for (const [i, { rec, k }] of jobs.entries()) {
    const sid = sidOf(rec, k);
    if (remote && fs.existsSync(path.join(runDir, `${sid}.md`))) continue; // finished in an earlier start of this run
    const prompt = promptPrefix + buildPrompt(rec, mode);
    const t0 = Date.now();
    let timedOut = false;
    let file: string | undefined;
    let auditDirRel = rel("eval", "runs", runId, "audit", sid);
    let notRunNote: string | undefined;

    if (!remote) {
      ({ timedOut } = await runOne(prompt, auditDirRel, env, timeoutMs));
      const auditDir = path.join(PROJECT_ROOT, auditDirRel);
      file = fs.existsSync(auditDir) ? fs.readdirSync(auditDir).find((f) => f.endsWith(".jsonl")) : undefined;
    } else {
      // One audit folder per attempt, so a retry never reads (or bills as the answer) an earlier failed attempt.
      const attemptsDir = path.join(attemptsRoot, sid);
      let attempt = fs.existsSync(attemptsDir) ? fs.readdirSync(attemptsDir).length : 0;
      let lastAttemptRel: string | undefined;
      let rateLimitedHere = false;
      for (let tries = 1; tries <= MAX_ATTEMPTS; tries++) {
        stopped = decideStop({ spent, budget, done, total: jobs.length, failuresInARow, notRunInARow, authFailed, stopFile: fs.existsSync(stopPath), elapsedMs: Date.now() - startMs, maxMs });
        if (stopped) break;
        attempt++;
        const attemptRel = rel("eval", "runs", runId, "attempts", sid, `a${attempt}`);
        lastAttemptRel = attemptRel;
        ({ timedOut } = await runOne(prompt, attemptRel, env, timeoutMs));
        const attemptDir = path.join(PROJECT_ROOT, attemptRel);
        file = fs.existsSync(attemptDir) ? fs.readdirSync(attemptDir).find((f) => f.endsWith(".jsonl")) : undefined;
        const s = file ? spendOfLog(fs.readFileSync(path.join(attemptDir, file), "utf8"), ERGO_US_RATES) : undefined;
        const phantomUsd = !file && timedOut ? 0.06 : 0; // killed before it wrote any log: unknown spend, costed at the surcharge
        phantom += phantomUsd;
        const before = spent;
        spent = scanSpend(attemptsRoot, ERGO_US_RATES).costUsd + phantom;
        // The ledger line: ids, token counts, cost and the error CLASS only (no answer text, no raw error text, no key).
        fs.appendFileSync(ledgerPath, JSON.stringify({ ts: new Date().toISOString(), id: sid, attempt, outcome: s?.outcome ?? (timedOut ? "timeout" : "no_audit_log"), errorClass: s?.errorClass, calls: s?.calls ?? 0, tokens: s?.tokens ?? noTokens(), costUsd: Number((s?.costUsd ?? phantomUsd).toFixed(5)), phantomUsd, totalUsd: Number(spent.toFixed(4)) }) + "\n");
        for (const m of crossedWarnings(before, spent, budget)) console.log(`WARNING: ${Math.round(m * 100)}% of the budget is spent ($${spent.toFixed(3)} of $${budget.toFixed(2)}).`);
        if (s?.errorClass === "auth" && s.outcome === "error") {
          authFailed = true;
          break;
        }
        if (s?.errorClass === "rate_limit" && s.outcome === "error") {
          rateLimitEvents++;
          rateLimitedHere = true;
          pacing = nextPacing(pacing, basePause, "rate_limited");
          if (tries < MAX_ATTEMPTS) {
            console.log(`  ${sid}: rate limited (attempt ${tries} of ${MAX_ATTEMPTS}); waiting ${backoffSeconds(tries)} s`);
            await sleepS(backoffSeconds(tries));
            continue;
          }
          notRunNote = `NOT RUN: rate limited on all ${MAX_ATTEMPTS} attempts (its tokens are in the ledger; leave it out of the accuracy denominator)`;
        }
        break;
      }
      if (stopped && (!lastAttemptRel || rateLimitedHere || !file)) {
        console.log(`STOPPED before ${sid}: ${stopped}`);
        break; // no result file for this question: a resume runs it again
      }
      if (authFailed && !notRunNote) {
        console.log("STOPPED: the key was refused (401 or 403): check AWS_BEARER_TOKEN_BEDROCK, it may have expired.");
        stopped = "the key was refused";
        break;
      }
      if (file && lastAttemptRel) {
        // The graded attempt's log is copied (never moved) to audit/<id>/, the layout the scoring tools read.
        auditDirRel = rel("eval", "runs", runId, "audit", sid);
        fs.mkdirSync(path.join(PROJECT_ROOT, auditDirRel), { recursive: true });
        fs.copyFileSync(path.join(PROJECT_ROOT, lastAttemptRel, file), path.join(PROJECT_ROOT, auditDirRel, file));
      }
      if (notRunNote) {
        notRun.push(sid);
        notRunInARow++;
      } else {
        notRunInARow = 0;
        pacing = rateLimitedHere ? pacing : nextPacing(pacing, basePause, "clean");
      }
    }

    const auditDir = path.join(PROJECT_ROOT, auditDirRel);
    const logText = file && fs.existsSync(path.join(auditDir, file)) ? fs.readFileSync(path.join(auditDir, file), "utf8") : undefined;
    const summary = logText ? parseAuditLog(logText) : undefined;
    const provenance = logText ? replayProvenance(logText) : undefined;
    const note = notRunNote ?? (timedOut ? `killed after ${timeoutMs / 60_000} min` : !file ? "no audit log produced (startup failure?)" : undefined);
    fs.writeFileSync(
      path.join(runDir, `${sid}.md`),
      renderResult({ rec, runId, summary, provenance, auditRelPath: file ? rel(auditDirRel, file) : undefined, note, mode }),
      "utf8",
    );
    done++;

    const outcome = notRunNote ? "not_run" : (summary?.outcome ?? "no_audit_log");
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    if (remote) {
      const failed = outcome === "error" || outcome === "timeout" || outcome === "no_audit_log";
      failuresInARow = failed ? failuresInARow + 1 : 0;
    }
    console.log(
      `[${i + 1}/${jobs.length}] ${sid}  ${outcome}  ${((Date.now() - t0) / 1000).toFixed(0)}s  tools=${summary?.toolCalls.length ?? 0} calc=${summary?.calcCalls ?? 0} X=${provenance?.counts.X ?? "?"}` +
        (mode !== "evidence" && summary ? `  gold-page ${goldPages(rec).some((g) => summary.pagesRead.some((r) => r.page === g)) ? "read" : "NOT read"}` : "") +
        (summary && !summary.hasAnswer ? "  NO ANSWER" : "") +
        (summary?.contextFlag ? "  CONTEXT?" : "") +
        (summary?.tokenLimit ? `  TOKEN-LIMIT(${summary.tokenLimit})` : "") +
        (remote ? `  spent $${spent.toFixed(3)} of $${budget.toFixed(2)}` : ""),
    );
    if (remote && i < jobs.length - 1) await sleepS(pacing.pauseS);
  }
  console.log(`Done. Outcomes: ${JSON.stringify(outcomes)}`);
  if (remote) {
    const total = scanSpend(attemptsRoot, ERGO_US_RATES);
    const prompt = total.tokens.input + total.tokens.cacheRead + total.tokens.cacheWrite;
    const summaryJson = {
      runId,
      finishedAt: new Date().toISOString(),
      stoppedEarly: stopped ?? null,
      questionsFinished: done,
      questionsTotal: jobs.length,
      notRun,
      rateLimitEvents,
      budgetUsd: budget,
      estimatedSpendUsd: Number(spent.toFixed(4)),
      ratesAsOf: ERGO_US_RATES.asOf,
      attemptLogs: total.files,
      logsWithoutRunEnd: total.unfinished,
      modelCalls: total.calls,
      tokens: total.tokens,
      cacheReadShareOfPrompt: prompt > 0 ? Number((total.tokens.cacheRead / prompt).toFixed(3)) : 0,
      note: "An estimate at the rates above, from the audit logs. The provider's own bill is the reference.",
    };
    fs.writeFileSync(path.join(runDir, "cost.json"), JSON.stringify(summaryJson, null, 2) + "\n");
    writeLock("finished");
    console.log(`Spend (estimate): $${spent.toFixed(3)} of $${budget.toFixed(2)}; ${rateLimitEvents} rate limit(s); ${notRun.length} question(s) not run.${stopped ? ` STOPPED EARLY: ${stopped}. Resume with --resume --run-id ${runId} after fixing the cause.` : ""}`);
  }
  console.log(`Results: ${rel("eval", "runs", runId)}/ (one .md per question + manifest.json${remote ? ", cost.jsonl, cost.json" : ""})`);
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
