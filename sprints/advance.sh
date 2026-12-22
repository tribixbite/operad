#!/usr/bin/env bash
# advance.sh — pop next sprint from queue and launch it via Claude Code
# Called by the Stop hook in .claude/settings.json
#
# DISABLED 2026-06-07: the Stop hook was removed from .claude/settings.json. This
# auto-runner expected each queue.txt line to be a sprint *filename*, but queue.txt
# became a free-form backlog, so every Stop destructively popped+lost a line and
# errored. It also lacked a stop_hook_active guard, so `claude --print` sub-sessions
# would re-trigger it recursively. Guarded here too in case a long-running session
# still has the old hook cached. To re-enable: delete the next two lines and rewrite
# the parser to skip blank/#/##/bullet lines and only act on real NN-*.md files.
echo "advance.sh: disabled (see header)" >&2
exit 0

QUEUE="$HOME/git/operad/sprints/queue.txt"

# Exit silently if queue is empty or missing
[ -f "$QUEUE" ] || exit 0
[ -s "$QUEUE" ] || exit 0

# Pop first line
PLAN=$(head -1 "$QUEUE")
tail -n +2 "$QUEUE" > "$QUEUE.tmp" && mv "$QUEUE.tmp" "$QUEUE"

PLAN_FILE="$HOME/git/operad/sprints/$PLAN"
[ -f "$PLAN_FILE" ] || { echo "advance.sh: plan file not found: $PLAN_FILE" >&2; exit 1; }

echo "advance.sh: launching sprint $PLAN"
cd "$HOME/git/operad" && claude --print < "$PLAN_FILE"
