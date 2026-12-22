import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanDocs, loadCheckpoint, saveCheckpoint, buildReport, parseArgs } from "../src/crew.mjs";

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
  assert.equal(loadCheckpoint(root), null);
  assert.equal(fs.readdirSync(path.join(root, "state")).some((f) => f.includes(".corrupt-")), true);
});
