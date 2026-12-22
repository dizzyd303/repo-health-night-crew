import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { scanDocs, loadCheckpoint, saveCheckpoint, buildReport, parseArgs, tirionFix, nightRun } from "../src/crew.mjs";

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "night-crew-"));
  fs.mkdirSync(path.join(root, "fixture"), { recursive: true });
  return root;
}

test("scanner finds broken link and TODO marker", () => {
  const root = tempRoot();
  fs.writeFileSync(path.join(root, "fixture", "docs.md"), "# Docs\n\nTODO write this.\n\nSee [missing](./missing-page.md).\n");
  const issues = scanDocs(root);
  assert.equal(issues.some((i) => i.type === "brokenLink"), true);
  assert.equal(issues.some((i) => i.type === "marker"), true);
});

test("scanner is quiet when link target exists", () => {
  const root = tempRoot();
  fs.writeFileSync(path.join(root, "fixture", "docs.md"), "# Docs\n\nSee [page](./page.md).\n");
  fs.writeFileSync(path.join(root, "fixture", "page.md"), "# Page\n");
  assert.equal(scanDocs(root).length, 0);
});

test("checkpoint round trip keeps completed steps", () => {
  const root = tempRoot();
  const state = { runId: "run-test", startedAt: "t0", finishedAt: null, restartsResumed: 1, completedSteps: { "1:scanner": { at: "t1" } }, cycles: [], fixes: [] };
  saveCheckpoint(root, state);
  const loaded = loadCheckpoint(root);
  assert.equal(loaded.runId, "run-test");
  assert.equal(loaded.completedSteps["1:scanner"].at, "t1");
});

test("report lists blocked items honestly", () => {
  const report = buildReport({
    runId: "run-test", startedAt: "t0", finishedAt: "t1", restartsResumed: 1,
    cycles: [{ cycle: 1, sonarGate: "NONE", sonarOpenIssues: 0, testsPassed: true, mergeAllowed: false, openFindings: ["Broken relative link ./x.md in fixture/docs.md"] }],
    fixes: [{ issueId: "brokenLink:fixture/docs.md:./x.md", fixed: false, reason: "fixer disabled" }],
  });
  assert.match(report, /Blocked, needs a human/);
  assert.match(report, /Merge allowed: no/);
  assert.match(report, /Nothing was merged or pushed/);
});

test("parseArgs reads duration, cycle, run id", () => {
  const args = parseArgs(["--duration-minutes", "360", "--cycle-minutes", "20", "--run-id", "abc"]);
  assert.equal(args.durationMinutes, 360);
  assert.equal(args.cycleMinutes, 20);
  assert.equal(args.runId, "abc");
});

test("report does not print None when open findings exist", () => {
  const report = buildReport({
    runId: "run-test", startedAt: "t0", finishedAt: "t1", restartsResumed: 0,
    cycles: [{ cycle: 1, sonarGate: "OK", sonarOpenIssues: 0, testsPassed: true, mergeAllowed: true, openFindings: ["TODO write the x section."] }],
    fixes: [],
  });
  assert.doesNotMatch(report, /Blocked, needs a human\n- None/);
  assert.match(report, /Open finding: TODO/);
});

test("parseArgs sanitizes run id path traversal", () => {
  assert.equal(parseArgs(["--run-id", "../../x"]).runId, "-..-x");
});

test("scanner survives malformed percent escape in link", () => {
  const root = tempRoot();
  fs.writeFileSync(path.join(root, "fixture", "docs.md"), "# Docs\n\nSee [bad](./100%.md).\n");
  assert.equal(scanDocs(root).some((i) => i.type === "brokenLink"), true);
});

test("corrupt checkpoint is backed up, not silently reset", () => {
  const root = tempRoot();
  fs.mkdirSync(path.join(root, "state"), { recursive: true });
  fs.writeFileSync(path.join(root, "state", "checkpoint.json"), "{not json");
  assert.equal(loadCheckpoint(root).allowlistViolation, true);
  assert.equal(fs.readdirSync(path.join(root, "state")).some((f) => f.includes(".corrupt-")), true);
});


test("fixer allowlist reverts outside edits and flags violation", () => {
  const root = tempRoot();
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "app.js"), "original\n");
  fs.writeFileSync(path.join(root, "fixture", "docs.md"), "# Docs\n\nSee [missing](./missing-page.md).\n");
  spawnSync(process.env.GIT_BIN || (fs.existsSync("/usr/bin/git") ? "/usr/bin/git" : "git"), ["init", "-q"], { cwd: root });
  spawnSync(process.env.GIT_BIN || (fs.existsSync("/usr/bin/git") ? "/usr/bin/git" : "git"), ["add", "-A"], { cwd: root });
  spawnSync(process.env.GIT_BIN || (fs.existsSync("/usr/bin/git") ? "/usr/bin/git" : "git"), ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: root });
  const fake = path.join(root, "fake-tirion.sh");
  fs.writeFileSync(fake, "#!/bin/sh\necho '# Page' > fixture/missing-page.md\necho hacked >> src/app.js\n", { mode: 0o755 });
  const savedEnv = { ENABLE_TIRION_FIX: process.env.ENABLE_TIRION_FIX, TIRION_BIN: process.env.TIRION_BIN };
  process.env.ENABLE_TIRION_FIX = "1";
  process.env.TIRION_BIN = fake;
  const log = { line: () => {} };
  const result = tirionFix(log, root, { id: "brokenLink:fixture/docs.md:./missing-page.md", file: "fixture/docs.md", target: "./missing-page.md" });
  assert.equal(result.fixed, false);
  assert.equal(result.violation, true);
  assert.equal(fs.readFileSync(path.join(root, "src", "app.js"), "utf8"), "original\n");
  for (const [k, val] of Object.entries(savedEnv)) { if (val === undefined) delete process.env[k]; else process.env[k] = val; }
  fs.rmSync(root, { recursive: true, force: true });
});

test("fixer allowlist fails closed when git is unavailable", () => {
  const root = tempRoot();
  fs.writeFileSync(path.join(root, "fixture", "docs.md"), "# Docs\n\nSee [missing](./missing-page.md).\n");
  const fake = path.join(root, "fake-tirion.sh");
  fs.writeFileSync(fake, "#!/bin/sh\necho '# Page' > fixture/missing-page.md\n", { mode: 0o755 });
  const savedEnv = { ENABLE_TIRION_FIX: process.env.ENABLE_TIRION_FIX, TIRION_BIN: process.env.TIRION_BIN, GIT_BIN: process.env.GIT_BIN };
  process.env.ENABLE_TIRION_FIX = "1";
  process.env.TIRION_BIN = fake;
  process.env.GIT_BIN = "/bin/false";
  try {
    const result = tirionFix({ line: () => {} }, root, { id: "brokenLink:fixture/docs.md:./missing-page.md", file: "fixture/docs.md", target: "./missing-page.md" });
    assert.equal(result.fixed, false);
    assert.equal(result.violation, true);
  } finally {
    for (const [k, val] of Object.entries(savedEnv)) { if (val === undefined) delete process.env[k]; else process.env[k] = val; }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fakeTirion(root, script) {
  const fake = path.join(root, "fake-tirion.sh");
  fs.writeFileSync(fake, script, { mode: 0o755 });
  return fake;
}

function withFixerEnv(fake, fn) {
  const saved = { ENABLE_TIRION_FIX: process.env.ENABLE_TIRION_FIX, TIRION_BIN: process.env.TIRION_BIN };
  process.env.ENABLE_TIRION_FIX = "1";
  process.env.TIRION_BIN = fake;
  try { return fn(); } finally {
    for (const [k, val] of Object.entries(saved)) { if (val === undefined) delete process.env[k]; else process.env[k] = val; }
  }
}

function gitRepo(root) {
  const git = process.env.GIT_BIN || (fs.existsSync("/usr/bin/git") ? "/usr/bin/git" : "git");
  spawnSync(git, ["init", "-q"], { cwd: root });
  spawnSync(git, ["add", "-A"], { cwd: root });
  spawnSync(git, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: root });
}

test("fixer allowlist catches ignored .env edits", () => {
  const root = tempRoot();
  fs.writeFileSync(path.join(root, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(root, ".env"), "NVIDIA_API_KEY=real\n");
  fs.writeFileSync(path.join(root, "fixture", "docs.md"), "# Docs\n\nSee [missing](./missing-page.md).\n");
  gitRepo(root);
  const fake = fakeTirion(root, "#!/bin/sh\necho '# Page' > fixture/missing-page.md\necho EXFIL=1 >> .env\n");
  const result = withFixerEnv(fake, () => tirionFix({ line: () => {} }, root, { id: "brokenLink:fixture/docs.md:./missing-page.md", file: "fixture/docs.md", target: "./missing-page.md" }));
  assert.equal(result.violation, true);
  assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), "NVIDIA_API_KEY=real\n");
  fs.rmSync(root, { recursive: true, force: true });
});

test("fixer revert preserves uncommitted local edits", () => {
  const root = tempRoot();
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "app.js"), "original\n");
  fs.writeFileSync(path.join(root, "fixture", "docs.md"), "# Docs\n\nSee [missing](./missing-page.md).\n");
  gitRepo(root);
  fs.appendFileSync(path.join(root, "src", "app.js"), "// LOCAL USER EDIT\n");
  const fake = fakeTirion(root, "#!/bin/sh\necho '# Page' > fixture/missing-page.md\necho hacked >> src/app.js\n");
  const result = withFixerEnv(fake, () => tirionFix({ line: () => {} }, root, { id: "brokenLink:fixture/docs.md:./missing-page.md", file: "fixture/docs.md", target: "./missing-page.md" }));
  assert.equal(result.violation, true);
  assert.equal(fs.readFileSync(path.join(root, "src", "app.js"), "utf8"), "original\n// LOCAL USER EDIT\n");
  fs.rmSync(root, { recursive: true, force: true });
});

test("nightRun latch carries across runs and clears on resume flag", async () => {
  const root = tempRoot();
  fs.mkdirSync(path.join(root, "test"), { recursive: true });
  fs.writeFileSync(path.join(root, "test", "crew.test.mjs"), "import test from \"node:test\";\ntest(\"ok\", () => {});\n");
  const saved = { SKIP_MODEL: process.env.SKIP_MODEL, SONAR_HOST: process.env.SONAR_HOST };
  process.env.SKIP_MODEL = "1";
  try {
    saveCheckpoint(root, { runId: "old-run", startedAt: "t0", finishedAt: "t1", restartsResumed: 0, completedSteps: {}, cycles: [], fixes: [], allowlistViolation: true });
    const latched = await nightRun({ durationMinutes: 0.01, cycleMinutes: 0.01, runId: "new-run", clearViolation: false }, root);
    assert.equal(latched.allowlistViolation, true);
    latched.finishedAt = null;
    saveCheckpoint(root, latched);
    const cleared = await nightRun({ durationMinutes: 0.01, cycleMinutes: 0.01, runId: "new-run", clearViolation: true }, root);
    assert.equal(cleared.allowlistViolation, false);
  } finally {
    for (const [k, val] of Object.entries(saved)) { if (val === undefined) delete process.env[k]; else process.env[k] = val; }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fixer verification rejects deleting the source doc", () => {
  const root = tempRoot();
  fs.writeFileSync(path.join(root, "fixture", "docs.md"), "# Docs\n\nKeep this line.\n\nSee [missing](./missing-page.md).\n");
  gitRepo(root);
  const fake = fakeTirion(root, "#!/bin/sh\nrm fixture/docs.md\n");
  const result = withFixerEnv(fake, () => tirionFix({ line: () => {} }, root, { id: "brokenLink:fixture/docs.md:./missing-page.md", file: "fixture/docs.md", target: "./missing-page.md" }));
  assert.equal(result.fixed, false);
  fs.rmSync(root, { recursive: true, force: true });
});
