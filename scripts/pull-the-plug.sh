#!/usr/bin/env bash
# Pull-the-plug proof: start a short run, kill it mid-cycle, restart the same
# run id, and show the checkpoint resume in the log. Finished steps are kept.
set -u
cd "$(dirname "$0")/.."
export PATH="$HOME/tools/node-22.24.0/bin:$HOME/.local/bin:$PATH"
set -a
[[ -f "$HOME/.config/repo-health-night-crew/env" ]] && . "$HOME/.config/repo-health-night-crew/env"
set +a
RUN_ID="pullplug-$(date +%Y%m%d-%H%M%S)"
echo "== start run $RUN_ID =="
node src/crew.mjs --duration-minutes 4 --cycle-minutes 1 --run-id "$RUN_ID" &
PID=$!
sleep 8
echo "== pull the plug: kill -9 $PID =="
kill -9 "$PID" 2>/dev/null
wait "$PID" 2>/dev/null
echo "== checkpoint after kill =="
cat state/checkpoint.json
echo "== restart same run id =="
node src/crew.mjs --duration-minutes 2 --cycle-minutes 1 --run-id "$RUN_ID"
grep -q "resume: run $RUN_ID" "runs/$RUN_ID.log" && echo "== resume verified in log ==" || { echo "RESUME LINE MISSING"; exit 1; }
echo "== log =="
cat "runs/$RUN_ID.log"
echo "== morning report =="
cat reports/morning-report.md
