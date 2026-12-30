#!/bin/bash
# An independent program that owns the terminal and the agent in it. It knows nothing about the
# library except the variables that `determinalism with` sets.
# Usage: tmux-owner.sh <text on the screen when ready> <text on the screen or in the events at the end>
set -eu
# Without these, the commands below would reach the tmux server of the user.
: "${TMUX_TMPDIR:?The session must provide a private directory for sockets}"
if [ -n "${TMUX:-}" ]; then echo "TMUX must not be set" >&2; exit 1; fi

# The session provides a private directory for sockets, so this is not the tmux server of the user.
terminal() { tmux -f /dev/null "$@"; }
finish() {
  terminal capture-pane -p -t agent > "$DETERMINALISM_ARTIFACTS/screen.txt" || true
  # kill-server does not wait for the agent, which exits slowly on a busy machine. So the agent gets
  # the signal of a closed terminal first. tmux ends when the agent has exited.
  agent=$(terminal display-message -p -t agent '#{pane_pid}') || true
  if [ -n "$agent" ]; then kill -HUP -- "-$agent" || true; fi
  # After a time limit, `determinalism with` stops this script 10 seconds after the first signal.
  deadline=$((SECONDS + 8))
  while [ "$SECONDS" -lt "$deadline" ] && terminal has-session 2>/dev/null; do sleep 0.1; done
  # Only an agent that ignored the signal is left now. The library reports it if it still runs.
  terminal kill-server 2>/dev/null || true
}
trap finish EXIT

screen() { terminal capture-pane -p -t agent; }
screen_and_events() { screen; cat "$DETERMINALISM_EVENTS" 2>/dev/null || true; }
wait_for() {
  for _ in $(seq 1 300); do
    if "$1" | grep -qF -- "$2"; then return; fi
    sleep 0.1
  done
  echo "Never found in $1: $2" >&2
  return 1
}

# tmux passes a single argument to a shell, so the path needs its own quotes there.
terminal new-session -d -s agent -x 150 -y 45 -c "$DETERMINALISM_WORKSPACE" 'exec "$DETERMINALISM_COMMAND"'
wait_for screen "$1"
terminal send-keys -t agent -l "$DETERMINALISM_PROMPT"
wait_for screen "$DETERMINALISM_PROMPT"
# Codex reads an Enter that directly follows other keys as a part of pasted text.
sleep 0.5
terminal send-keys -t agent Enter
wait_for screen_and_events "$2"
