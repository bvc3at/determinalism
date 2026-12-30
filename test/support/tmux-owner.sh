#!/bin/bash
# An independent program that owns the terminal and the agent in it. It knows nothing about the
# library except the variables that `determinalism with` sets.
# Usage: tmux-owner.sh <text on the screen when ready> <text on the screen or in the events at the end>
set -eu
: "${TMUX_TMPDIR:?The session must provide a private directory for sockets}"
if [ -n "${TMUX:-}" ]; then echo "TMUX must not be set" >&2; exit 1; fi

# A private directory exists, is not a link, belongs to this user and is closed to all others.
is_private() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ -O "$1" ] || return 1
  case "$(ls -ld -- "$1")" in d???------*) return 0 ;; *) return 1 ;; esac
}
case "$TMUX_TMPDIR" in
  /*[!/]) ;;
  *) echo "TMUX_TMPDIR must be an absolute path without a slash at the end" >&2; exit 1 ;;
esac
if ! is_private "$TMUX_TMPDIR"; then echo "TMUX_TMPDIR is missing or not private" >&2; exit 1; fi
socket=$(mktemp -d "$TMUX_TMPDIR/t-XXXXXX")/s || exit 1

# Every command names its socket. tmux can choose the server of the user when it has to find a socket
# itself, for example after the private directory was removed.
terminal() {
  is_private "$TMUX_TMPDIR" && is_private "${socket%/*}" || return 1
  tmux -f /dev/null -S "$socket" "$@"
}
finish() {
  terminal capture-pane -p -t =agent: > "$DETERMINALISM_ARTIFACTS/screen.txt" || true
  # kill-session does not wait for the agent, which exits slowly on a busy machine. So the agent gets
  # the signal of a closed terminal first. tmux ends when the agent has exited.
  agent=$(terminal display-message -p -t =agent: '#{pane_pid}' 2>/dev/null) || agent=
  # Only a normal process ID is safe here, because 0 and 1 would reach other processes.
  case "$agent" in
    '' | 0* | 1 | *[!0-9]* | ??????????*) ;;
    *) kill -HUP -- "-$agent" 2>/dev/null || true ;;
  esac
  # After a time limit, `determinalism with` stops this script 10 seconds after the first signal.
  deadline=$((SECONDS + 8))
  while terminal has-session -t =agent 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      # Only an agent that ignored the signal is left now. The library reports it if it still runs.
      terminal kill-session -t =agent 2>/dev/null || true
      break
    fi
    sleep 0.1
  done
}

screen() { terminal capture-pane -p -t =agent:; }
screen_and_events() { screen; cat "$DETERMINALISM_EVENTS" 2>/dev/null || true; }
wait_for() {
  for _ in $(seq 1 300); do
    if "$1" | grep -qF -- "$2"; then return; fi
    sleep 0.1
  done
  echo "Never found in $1: $2" >&2
  return 1
}

# The trap comes first, so a signal during the start also closes the terminal. After a failed start,
# there is nothing to close.
trap finish EXIT
# tmux passes a single argument to a shell, so the path needs its own quotes there.
terminal new-session -d -s agent -x 150 -y 45 -c "$DETERMINALISM_WORKSPACE" \
  'exec "$DETERMINALISM_COMMAND"' || { trap - EXIT; echo "tmux did not start" >&2; exit 1; }
wait_for screen "$1"
terminal send-keys -t =agent: -l "$DETERMINALISM_PROMPT"
wait_for screen "$DETERMINALISM_PROMPT"
# Codex reads an Enter that directly follows other keys as a part of pasted text.
sleep 0.5
terminal send-keys -t =agent: Enter
wait_for screen_and_events "$2"
