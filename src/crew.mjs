#!/usr/bin/env node
// Repo Health Night Crew, by Daniel Young (spyda573), D. Young & Co.
// Scanner finds work, Fixer hands safe fixes to
// Tirion, Gatekeeper checks tests and the Sonar gate before merge.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import crypto from "node:crypto";

export const MODEL_ID = "nvidia/nemotron-3.5-lightning-30b-a3b";
export const OMEGA_MODEL = `nvidia:${MODEL_ID}`;
export const SONAR_HOST = process.env.SONAR_HOST || "https://sonarqube.us";
export const SONAR_PROJECT = process.env.SONAR_PROJECT || "dizzyd303_repo-health-night-crew";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function parseArgs(argv) {
  const args = { durationMinutes: 360, cycleMinutes: 20, runId: null, reportOnly: false, clearViolation: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--duration-minutes") args.durationMinutes = Number(argv[++i]);
    else if (a === "--cycle-minutes") args.cycleMinutes = Number(argv[++i]);
    else if (a === "--run-id") args.runId = String(argv[++i] || "").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "") || null;
    else if (a === "--report-only") args.reportOnly = true;
    else if (a === "--clear-violation") args.clearViolation = true;
  }
  if (!Number.isFinite(args.durationMinutes) || args.durationMinutes <= 0) args.durationMinutes = 360;
  if (!Number.isFinite(args.cycleMinutes) || args.cycleMinutes <= 0) args.cycleMinutes = 20;
  return args;
}

function stamp() { return new Date().toISOString(); }

export class RunLog {
  constructor(root, runId) {
    this.file = path.join(root, "runs", `${runId}.log`);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }
  line(msg) {
    const text = `${stamp()} ${msg}`;
    console.log(text);
    fs.appendFileSync(this.file, text + "\n");
  }
}

export function checkpointPath(root) { return path.join(root, "state", "checkpoint.json"); }

export function loadCheckpoint(root, log = null) {
  const file = checkpointPath(root);
  if (!fs.existsSync(file)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!state || typeof state.runId !== "string" || !Array.isArray(state.cycles) || !Array.isArray(state.fixes) || typeof state.completedSteps !== "object") throw new Error("checkpoint schema invalid");
    return state;
  } catch (err) {
    const backup = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, backup); } catch { /* keep original if rename fails */ }
    const msg = `checkpoint: corrupt checkpoint backed up to ${path.basename(backup)} (${err.message})`;
    if (log) log.line(msg); else console.error(msg);
    return { runId: "corrupt-checkpoint", startedAt: stamp(), finishedAt: stamp(), restartsResumed: 0, completedSteps: {}, cycles: [], fixes: [], allowlistViolation: true };
  }
}

export function saveCheckpoint(root, state) {
  const file = checkpointPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(tmp, file); // atomic on the same filesystem
}

function walkMarkdown(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMarkdown(full));
    else if (entry.name.endsWith(".md")) out.push(full);
  }
  return out;
}

// Broken relative links and TODO/FIXME markers.
export function scanDocs(root) {
  const issues = [];
  const targets = [path.join(root, "fixture"), path.join(root, "README.md")];
  const files = targets.flatMap((t) => (fs.existsSync(t) && fs.statSync(t).isDirectory() ? walkMarkdown(t) : fs.existsSync(t) ? [t] : []));
  for (const file of files) {
    const rel = path.relative(root, file);
    const content = fs.readFileSync(file, "utf8");
    content.split("\n").forEach((lineText, idx) => {
      if (/\b(TODO|FIXME)\b/.test(lineText)) {
        issues.push({ id: `marker:${rel}:${idx + 1}`, type: "marker", file: rel, line: idx + 1, message: lineText.trim().slice(0, 120) });
      }
    });
    for (const match of content.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = match[1];
      if (/^(https?:|mailto:|tel:|#)/.test(target)) continue;
      let clean; try { clean = decodeURIComponent(target.split("#")[0]); } catch { clean = target.split("#")[0]; }
      if (!clean) continue;
      const resolved = path.resolve(path.dirname(file), clean);
      if (!fs.existsSync(resolved)) {
        issues.push({ id: `brokenLink:${rel}:${target}`, type: "brokenLink", file: rel, target, message: `Broken relative link ${target} in ${rel}` });
      }
    }
  }
  return issues;
}

async function sonarFetch(pathname) {
  // Analysis-only tokens 401 on read endpoints, so try public first.
  const token = process.env.SONAR_TOKEN;
  const attempts = [null, token].filter((t, i) => i === 0 || t);
  let lastError = "Sonar fetch failed";
  for (const attemptToken of attempts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const headers = attemptToken ? { Authorization: `Basic ${Buffer.from(`${attemptToken}:`).toString("base64")}` } : {};
      const res = await fetch(`${SONAR_HOST}${pathname}`, { headers, signal: controller.signal });
      const body = await res.json().catch(() => ({}));
      if (res.ok) return { ok: true, body };
      lastError = `Sonar HTTP ${res.status}`;
    } catch (err) {
      lastError = `Sonar fetch failed: ${err.message}`;
    } finally { clearTimeout(timer); }
  }
  return { ok: false, error: lastError };
}

export async function sonarStatus() {
  const gate = await sonarFetch(`/api/qualitygates/project_status?projectKey=${encodeURIComponent(SONAR_PROJECT)}`);
  const issues = await sonarFetch(`/api/issues/search?componentKeys=${encodeURIComponent(SONAR_PROJECT)}&resolved=false&ps=20`);
  return {
    gate: gate.ok ? gate.body.projectStatus?.status || "UNKNOWN" : "UNAVAILABLE",
    gateError: gate.ok ? null : gate.error,
    openIssues: issues.ok ? issues.body.total ?? null : null,
    issuesError: issues.ok ? null : issues.error,
  };
}

// One Omega call per cycle. Failure never blocks the checks.
async function omegaClassify(log, issues, sonar) {
  if (process.env.SKIP_MODEL === "1") { log.line("scanner-model: skipped by SKIP_MODEL=1"); return null; }
  if (!process.env.NVIDIA_API_KEY) { log.line("scanner-model: NVIDIA_API_KEY not set, skipping model call"); return null; }
  try {
    const { runAgent } = await import("@future-agi/omega-core");
    const prompt = `Classify these repo health findings in one short sentence. Findings: ${JSON.stringify(issues.map((i) => i.message))}. Sonar gate: ${sonar.gate}, open Sonar issues: ${sonar.openIssues}.`;
    let timer;
    const result = await Promise.race([
      runAgent({ name: "Scanner", instructions: "You are the Scanner seat of a repo health night crew. Answer in one short sentence, plain words.", model: OMEGA_MODEL }, prompt),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("model timeout 60s")), 60000); }),
    ]).finally(() => clearTimeout(timer));
    const text = String(result.content || "").trim().slice(0, 300);
    log.line(`scanner-model: ${text || "(empty reply)"}`);
    return text;
  } catch (err) {
    log.line(`scanner-model: FAILED ${err.message}`);
    return null;
  }
}

// Hand one docs fix to Tirion, verify by rescanning, revert anything else.
export function tirionFix(log, root, issue) {
  if (process.env.ENABLE_TIRION_FIX !== "1") {
    log.line("fixer: ENABLE_TIRION_FIX not set to 1, fix held for human");
    return { attempted: false, fixed: false, reason: "fixer disabled" };
  }
  const gitBin = process.env.GIT_BIN || (fs.existsSync("/usr/bin/git") ? "/usr/bin/git" : "git");
  const git = (argv) => spawnSync(gitBin, argv, { cwd: root, encoding: "utf8", timeout: 30000 });
  const snapshot = () => {
    const probe = git(["rev-parse", "--git-dir"]);
    if (probe.error || probe.status !== 0) return null;
    const skipTop = new Set(["node_modules", "state", "runs", "reports", ".git"]);
    const map = new Map();
    const walk = (dir, rel) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const r = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { if (!(rel === "" && skipTop.has(entry.name))) walk(full, r); continue; }
        if (r.startsWith("fixture/") && r.endsWith(".md")) continue;
        try {
          const bytes = fs.readFileSync(full);
          map.set(r, { hash: crypto.createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length <= 5_000_000 ? bytes : null });
        } catch { map.set(r, { hash: null, bytes: null }); }
      }
    };
    try { walk(root, ""); } catch { return null; }
    for (const f of [".git/config", ...fs.existsSync(path.join(root, ".git", "hooks")) ? fs.readdirSync(path.join(root, ".git", "hooks")).map((h) => `.git/hooks/${h}`) : []]) {
      try { const bytes = fs.readFileSync(path.join(root, f)); map.set(f, { hash: crypto.createHash("sha256").update(bytes).digest("hex"), bytes }); } catch { /* absent */ }
    }
    return map;
  };
  const before = snapshot();
  const headBefore = git(["rev-parse", "HEAD"]).stdout?.trim();
  const fixtureBefore = new Map(walkMarkdown(path.join(root, "fixture")).map((f) => [path.relative(root, f), fs.readFileSync(f, "utf8")]));
  const prompt = `Fix only this broken relative link: ${issue.target} in ${issue.file}. Either correct the link to an existing file or create the missing target page with a one-line heading. Do not edit any other file. Reply with a one-sentence summary.`;
  log.line(`fixer: handing ${issue.id} to Tirion`);
  const tirionBin = process.env.TIRION_BIN || path.join(os.homedir(), ".local", "bin", "tirion");
  const run = spawnSync(tirionBin, [
    "--build-provider-profile", "openai_compatible",
    "--build-base-model", MODEL_ID,
    "--mode", "build", "--access", "workspace",
    "--allow-network=integrate.api.nvidia.com",
    "--prompt", prompt,
  ], {
    cwd: root, encoding: "utf8", timeout: 240000,
    env: { PATH: process.env.PATH, HOME: os.homedir(), NVIDIA_API_KEY: process.env.NVIDIA_API_KEY, OPENAI_COMPATIBLE_BASE_URL: "https://integrate.api.nvidia.com/v1" },
  });
  const tail = `${run.stdout || ""}\n${run.stderr || ""}`.trim().split("\n").slice(-3).join(" | ");
  log.line(`fixer: tirion exit ${run.status} ${tail.slice(0, 300)}`);
  const after = snapshot();
  if (!before || !after) {
    log.line("fixer: allowlist check failed, git unavailable, fix rejected fail-closed");
    return { attempted: true, fixed: false, violation: true, reason: "allowlist check failed, git unavailable" };
  }
  const outside = [...new Set([...before.keys(), ...after.keys()])].filter((f) => before.get(f)?.hash !== after.get(f)?.hash);
  if (outside.length) {
    log.line(`fixer: Tirion touched files outside fixture allowlist, reverting: ${outside.join(", ")}`);
    for (const f of outside) {
      git(["reset", "-q", "HEAD", "--", f]);
      const orig = before.get(f);
      const full = path.join(root, f);
      try { if (fs.lstatSync(full).isSymbolicLink() || fs.lstatSync(full).isDirectory()) fs.rmSync(full, { recursive: true, force: true }); } catch { /* absent */ }
      if (orig && orig.bytes) { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, orig.bytes); }
      else if (orig) git(["checkout", "--", f]);
      else fs.rmSync(full, { force: true });
    }
  }
  const headAfter = git(["rev-parse", "HEAD"]).stdout?.trim();
  let violation = outside.length > 0;
  if (headBefore && headAfter && headBefore !== headAfter) {
    log.line("fixer: Tirion moved HEAD, restoring prior commit");
    git(["update-ref", "HEAD", headBefore]);
    git(["reset", "-q", "--mixed", "HEAD"]);
    violation = true;
  }
  // Verification contract: source doc survives with its non-link lines,
  // target is a regular file inside fixture/, no other fixture file changed.
  const targetRel = path.relative(root, path.resolve(path.dirname(path.join(root, issue.file)), issue.target.split("#")[0]));
  const fixtureAfter = new Map(walkMarkdown(path.join(root, "fixture")).map((f) => [path.relative(root, f), f]));
  const allowedChanged = new Set([issue.file, targetRel]);
  const fixtureBad = [...fixtureBefore.keys()].filter((f) => !fixtureAfter.has(f))
    .concat([...fixtureAfter.keys()].filter((f) => !allowedChanged.has(f) && fixtureBefore.get(f) !== fs.readFileSync(fixtureAfter.get(f), "utf8")));
  let targetOk = false;
  try {
    const st = fs.lstatSync(path.join(root, targetRel));
    targetOk = st.isFile() && !st.isSymbolicLink() && targetRel.startsWith("fixture/");
  } catch { targetOk = false; }
  const sourceBefore = fixtureBefore.get(issue.file) || "";
  const sourceAfter = fixtureAfter.has(issue.file) ? fs.readFileSync(fixtureAfter.get(issue.file), "utf8") : "";
  const keptLines = sourceBefore.split("\n").filter((l) => l.trim() && !l.includes(issue.target));
  const sourceOk = keptLines.every((l) => sourceAfter.includes(l));
  const stillBroken = scanDocs(root).some((i) => i.id === issue.id);
  const verified = !stillBroken && targetOk && sourceOk && fixtureBad.length === 0;
  if (!verified && !stillBroken) log.line(`fixer: verification contract failed (targetOk=${targetOk} sourceOk=${sourceOk} fixtureChanged=${fixtureBad.join(",") || "none"})`);
  const fixed = verified && !violation;
  return { attempted: true, fixed, violation, reason: violation ? "touched outside fixture allowlist or moved HEAD, reverted" : verified ? "link resolved after Tirion, verification contract passed" : "fix did not pass verification contract" };
}

function runTests(log, root) {
  const run = spawnSync(process.execPath, ["--test", "test/crew.test.mjs"], { cwd: root, encoding: "utf8", timeout: 120000 });
  const passed = run.status === 0;
  log.line(`gatekeeper: tests ${passed ? "passed" : `FAILED exit ${run.status}`}`);
  if (!passed) log.line(`gatekeeper: test output tail ${`${run.stdout || ""} ${run.stderr || ""}`.trim().split("\n").slice(-5).join(" | ").slice(0, 400)}`);
  return passed;
}

export function buildReport(state) {
  const cycles = state.cycles || [];
  const fixed = state.fixes.filter((f) => f.fixed);
  const blocked = state.fixes.filter((f) => !f.fixed);
  const last = cycles[cycles.length - 1] || {};
  return [
    "# Morning Report",
    "",
    `Run: ${state.runId}`,
    `Started: ${state.startedAt}`,
    `Finished: ${state.finishedAt || "still running or interrupted"}`,
    `Restarts resumed: ${state.restartsResumed || 0}`,
    "",
    "## Summary",
    `- Cycles completed: ${cycles.length}`,
    `- Fixes verified: ${fixed.length}`,
    `- Fixes blocked or held: ${blocked.length}`,
    `- SonarQube gate (last cycle): ${last.sonarGate || "unknown"}`,
    `- Open Sonar issues (last cycle): ${last.sonarOpenIssues ?? "unknown"}`,
    `- Tests (last cycle): ${last.testsPassed === undefined ? "unknown" : last.testsPassed ? "passed" : "failed"}`,
    `- Merge allowed: ${last.mergeAllowed ? "yes, human merges" : "no"}`,
    `- Allowlist violation this run: ${state.allowlistViolation ? "yes, merge stays blocked until a human clears it" : "no"}`,
    "",
    "## Fixed",
    ...(fixed.length ? fixed.map((f) => `- ${f.issueId}: ${f.reason}`) : ["- None"]),
    "",
    "## Blocked, needs a human",
    ...(blocked.length || last.openFindings?.length ? [] : ["- None"]),
    ...blocked.map((f) => `- ${f.issueId}: ${f.reason}`),
    ...(last.openFindings?.length ? last.openFindings.map((m) => `- Open finding: ${m}`) : []),
    "",
    "Nothing was merged or pushed by the crew. A human reviews and merges.",
    "",
  ].join("\n");
}

function writeReport(root, state) {
  const file = path.join(root, "reports", "morning-report.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buildReport(state));
  return file;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function nightRun(args, root = ROOT) {
  const runId = args.runId || `run-${stamp().replace(/[:.]/g, "-")}`;
  const log = new RunLog(root, runId);
  let state = loadCheckpoint(root, log);
  if (state && state.runId === runId && !state.finishedAt) {
    if (state.fixInProgress) {
      state.allowlistViolation = true;
      log.line(`resume: fix was in progress at crash (${state.fixInProgress}), violation latched`);
      state.fixInProgress = null;
    }
    if (args.clearViolation && state.allowlistViolation) {
      state.allowlistViolation = false;
      log.line("resume: allowlist violation cleared by human");
    }
    state.restartsResumed = (state.restartsResumed || 0) + 1;
    log.line(`resume: run ${runId} restart ${state.restartsResumed}, completed steps kept: ${Object.keys(state.completedSteps).length}`);
  } else {
    const priorViolation = Boolean(state?.allowlistViolation) && !args.clearViolation;
    state = { runId, startedAt: stamp(), finishedAt: null, restartsResumed: 0, completedSteps: {}, cycles: [], fixes: [], allowlistViolation: priorViolation };
    if (priorViolation) log.line("resume: allowlist violation latched from a prior run, merge stays blocked until a human clears it with --clear-violation");
    log.line(`start: run ${runId} duration ${args.durationMinutes}min cycle ${args.cycleMinutes}min model ${MODEL_ID}`);
  }
  saveCheckpoint(root, state);
  const deadline = Date.now() + args.durationMinutes * 60000;
  let cycle = state.cycles.length + 1;

  while (Date.now() < deadline) {
    const cycleStart = Date.now();
    log.line(`cycle ${cycle}: scanner starting`);
    const issues = scanDocs(root);
    const sonar = await sonarStatus();
    log.line(`cycle ${cycle}: scanner found ${issues.length} doc findings; sonar gate ${sonar.gate}${sonar.gateError ? ` (${sonar.gateError})` : ""}; open sonar issues ${sonar.openIssues ?? "unknown"}`);
    for (const issue of issues) log.line(`cycle ${cycle}: finding ${issue.id} ${issue.message}`);
    state.completedSteps[`${cycle}:scanner`] = { at: stamp(), findings: issues.length, sonarGate: sonar.gate };
    saveCheckpoint(root, state);

    await omegaClassify(log, issues, sonar);
    state.completedSteps[`${cycle}:scanner-model`] = { at: stamp() };
    saveCheckpoint(root, state);

    const attempts = (id) => state.fixes.filter((f) => f.issueId === id && f.attempted).length;
    let allowlistViolation = false;
    const fixable = issues.find((i) => i.type === "brokenLink" && i.file.startsWith("fixture/") && attempts(i.id) < 2);
    if (fixable) {
      state.fixInProgress = fixable.id;
      saveCheckpoint(root, state);
      const result = tirionFix(log, root, fixable);
      state.fixInProgress = null;
      allowlistViolation = Boolean(result.violation);
      if (allowlistViolation) state.allowlistViolation = true;
      if (result.attempted) state.fixes.push({ issueId: fixable.id, at: stamp(), ...result });
      log.line(`cycle ${cycle}: fixer ${result.fixed ? "verified fix" : "no verified fix"} for ${fixable.id} (${result.reason})`);
    } else {
      log.line(`cycle ${cycle}: fixer no new safe fix to attempt`);
    }
    state.completedSteps[`${cycle}:fixer`] = { at: stamp() };
    saveCheckpoint(root, state);

    const testsPassed = runTests(log, root);
    const sonarAfter = await sonarStatus();
    const mergeAllowed = testsPassed && sonarAfter.gate === "OK" && !allowlistViolation && !state.allowlistViolation;
    log.line(`cycle ${cycle}: gatekeeper merge ${mergeAllowed ? "ALLOWED, human merges" : "BLOCKED"} (tests ${testsPassed ? "pass" : "fail"}, sonar gate ${sonarAfter.gate}${allowlistViolation || state.allowlistViolation ? ", allowlist violation" : ""})`);
    const remaining = scanDocs(root);
    state.cycles.push({
      cycle, at: stamp(), findings: issues.length,
      openFindings: remaining.map((i) => i.message),
      sonarGate: sonarAfter.gate, sonarOpenIssues: sonarAfter.openIssues,
      testsPassed, mergeAllowed,
    });
    state.completedSteps[`${cycle}:gatekeeper`] = { at: stamp(), mergeAllowed };
    saveCheckpoint(root, state);
    writeReport(root, state);

    cycle++;
    const waitMs = Math.min(args.cycleMinutes * 60000 - (Date.now() - cycleStart), deadline - Date.now());
    if (waitMs > 0 && Date.now() < deadline) {
      log.line(`wait: ${Math.round(waitMs / 1000)}s until next cycle (waiting, not work)`);
      await sleep(waitMs);
    }
  }

  state.finishedAt = stamp();
  saveCheckpoint(root, state);
  const report = writeReport(root, state);
  log.line(`finish: run ${runId} cycles ${state.cycles.length} report ${path.relative(root, report)}`);
  return state;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.reportOnly) {
    const state = loadCheckpoint(ROOT);
    if (!state) { console.error("No checkpoint found. Run npm run night first."); process.exit(1); }
    if (args.clearViolation) {
      if (state.allowlistViolation) {
        state.allowlistViolation = false;
        saveCheckpoint(ROOT, state);
        console.log("Allowlist violation cleared by human.");
      } else {
        console.log("No allowlist violation latched, nothing to clear.");
      }
    }
    console.log(buildReport(state));
    writeReport(ROOT, state);
  } else {
    nightRun(args).catch((err) => { console.error(`night run failed: ${err.stack || err.message}`); process.exit(1); });
  }
}
