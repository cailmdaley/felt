#!/usr/bin/env bash
# await-ci.sh <commit>: exit 0 once CI has passed on a commit pushed to main,
# and nonzero, saying why, when it failed or gave no answer in time.
#
# release.yml's first job. A release pushes main and its tag together, so CI is
# usually queued or running when this starts and it waits: up to
# AWAIT_CI_TIMEOUT seconds for the result, and AWAIT_CI_GRACE for the run to
# appear at all, since CI runs only on the last commit of each push to main.
# It reads the newest CI run each time, so re-running the release after CI was
# re-run sees the new result. Needs gh, with a token that can read Actions.
set -euo pipefail

commit=${1:?usage: $0 <commit>}
timeout=${AWAIT_CI_TIMEOUT:-5400}
grace=${AWAIT_CI_GRACE:-300}
stop() { echo "::error::Nothing was published: $*" >&2; exit 1; }

while :; do
  state=unreadable url=""
  if run=$(gh api --method GET 'repos/{owner}/{repo}/actions/workflows/ci.yml/runs' \
      -f "head_sha=$commit" -f branch=main -f event=push -f per_page=1 \
      --jq '.workflow_runs[0] // {} | "\(if .status == "completed" then .conclusion else .status // "missing" end) \(.html_url // "")"'); then
    read -r state url <<<"$run"
  fi
  case "$state" in
    success) echo "CI passed on $commit: $url"; exit 0 ;;
    failure|cancelled|timed_out|startup_failure|action_required|neutral|skipped|stale)
      stop "CI ended in '$state' on $commit: $url. Fix main and release again; if the code was not at fault, re-run CI's failed jobs, then this workflow." ;;
    missing) [ "$SECONDS" -lt "$grace" ] ||
      stop "CI never ran on $commit. It runs on the last commit of each push to main, so tag one of those." ;;
  esac
  [ "$SECONDS" -lt "$timeout" ] ||
    stop "no CI result on $commit after $((timeout / 60)) minutes (last seen: $state). Re-run this workflow once CI has finished. $url"
  echo "CI on $commit: $state; waiting"
  sleep "${AWAIT_CI_POLL:-30}"
done
