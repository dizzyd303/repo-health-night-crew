# Repo Health Night Crew

A single-process night crew for repo health, built for the Night Shift hackathon. Three seats, one model, sequential handoffs, checkpointed so a crash at 3 AM does not redo finished work. Nothing merges until SonarQube passes, and a human does the merging in the morning.

SonarQube Cloud project: https://sonarqube.us/summary/overall?id=dizzyd303_repo-health-night-crew&branch=main

## The crew

- Scanner finds broken relative links and TODO or FIXME markers in the docs fixture and README, reads SonarQube open issues and quality gate status through the API, and makes one sparse Omega model call per cycle to classify the batch.
- Fixer hands one safe docs or link fix at a time to Tirion headless (`tirion --prompt`, build mode, workspace access), then verifies by rescanning. A content-hash snapshot allowlist rejects and reverts any fix that touches files outside `fixture/**/*.md` (including ignored files like `.env`; `node_modules`, `.git`, and the crew log/report/state folders are outside the snapshot), latches the violation across runs until a human clears it with `--clear-violation`, and it never pushes. It only runs when `ENABLE_TIRION_FIX=1`.
- Gatekeeper runs the test suite, reads the SonarQube gate again, and records merge allowed only when tests pass and the last SonarQube cloud analysis gate is green. Blocked is a normal, honest outcome with the reason logged.

Deterministic code does the work between model calls. The model is `nvidia/nemotron-3.5-lightning-30b-a3b` on NVIDIA's OpenAI-compatible endpoint for both Tirion (custom provider write-in) and Omega (library route, model string `nvidia:nvidia/nemotron-3.5-lightning-30b-a3b`).

## Checkpoint and resume

Every completed step writes `state/checkpoint.json` atomically (temp file, then rename). Restarting with the same `--run-id` keeps completed cycles and verified fixes, counts the restart, and continues; an interrupted cycle restarts from the scanner, and a verified fix is never repeated because the link already resolves. A corrupt checkpoint is backed up and logged, never silently reset. `scripts/pull-the-plug.sh` proves it: start a short run, `kill -9` mid-cycle, restart the same run id, read the resume line in the log.

## Run it

Requires Node.js 22.18 or later, Tirion CLI (override its path with `TIRION_BIN`), and keys in the environment. See `.env.example` for names only; real values never go in the repo.

```bash
npm install
npm test
npm run smoke
ENABLE_TIRION_FIX=1 npm run night
npm run report
```

`npm run night` defaults to 6 hours with a real cycle every 20 minutes. Each cycle scans, checks SonarQube, attempts at most one safe fix, runs tests, checkpoints, and appends timestamped lines to `runs/<run-id>.log`. Waiting between cycles is logged as waiting, not dressed up as work. Short test run:

```bash
node src/crew.mjs --duration-minutes 4 --cycle-minutes 1 --run-id test-run
```

The morning report lands in `reports/morning-report.md`: fixed, blocked, gate status, cycles, restarts, and what needs a human.

## Build story, honest version

Tirion built the first draft from `BUILD_PROMPT.md` in one session on Lightning. That draft had the right shape and a working scanner, but simulated the Sonar gate and tests, never installed Omega, and looped at the end. We kept the shape, rewrote the core with real Omega library calls, real Sonar API reads, real waits, and real checkpointing, and kept the prompt in the repo so the mandate is visible. The Fixer still calls Tirion for the actual docs fix at runtime, which is the integration that matters overnight.

Known limit: the Omega CLI chat backend returned 404 for this NVIDIA model on our account, while the direct NVIDIA endpoint and the Omega library route work. So the crew uses the library, not the chat CLI. If a model call fails, the cycle logs it and the deterministic checks still run.

## License

MIT. See `LICENSE`.
