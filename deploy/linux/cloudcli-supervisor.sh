#!/usr/bin/env bash
# Keeps the CloudCLI server running (Linux counterpart of start-cloudcli.ps1): restarts it whenever it exits,
# with backoff, and pauses while the fork updater holds ~/.cloudcli/update.lock (it is reinstalling dependencies).
# Run it from the systemd user unit in this folder, or directly: ./cloudcli-supervisor.sh
set -u

CLOUDCLI_BIN="${CLOUDCLI_BIN:-cloudcli}"
DATA_DIR="${HOME}/.cloudcli"
LOCK_FILE="${DATA_DIR}/update.lock"
LOG_DIR="${CLOUDCLI_LOG_DIR:-${DATA_DIR}/logs}"
MIN_DELAY=5        # wait before restarting after an exit
MAX_DELAY=120      # backoff cap when it keeps crashing
STABLE_RUN=300     # a run this long resets the backoff
STALE_LOCK_MIN=30  # a lock older than this is ignored

mkdir -p "$LOG_DIR"
log() { printf '%s  %s\n' "$(date '+%F %T')" "$*" >> "${LOG_DIR}/cloudcli-wrapper.log"; }

# Only one supervisor at a time.
if command -v flock >/dev/null 2>&1; then
  exec 9> "${DATA_DIR}/supervisor.lock"
  flock -n 9 || { log "Another supervisor is already running; exiting."; exit 0; }
fi

child=0
trap 'log "Supervisor stopping."; [ "$child" -gt 0 ] && kill "$child" 2>/dev/null; exit 0' TERM INT

delay=$MIN_DELAY
log "Supervisor started (PID $$, user $(id -un))."
while true; do
  if [ -e "$LOCK_FILE" ] && [ -n "$(find "$LOCK_FILE" -mmin "-${STALE_LOCK_MIN}" 2>/dev/null)" ]; then
    log "Update in progress (update.lock); waiting."
    while [ -n "$(find "$LOCK_FILE" -mmin "-${STALE_LOCK_MIN}" 2>/dev/null)" ]; do sleep 5; done
    log "Update lock released."
    delay=$MIN_DELAY
  fi

  # Rotate the output log at 10 MB.
  out="${LOG_DIR}/cloudcli-output.log"
  if [ -f "$out" ] && [ "$(stat -c %s "$out")" -gt 10485760 ]; then mv -f "$out" "${out}.old"; fi

  log "Starting cloudcli."
  printf '\n===== %s start =====\n' "$(date '+%F %T')" >> "$out"
  started=$(date +%s)
  "$CLOUDCLI_BIN" >> "$out" 2>&1 &
  child=$!
  wait "$child"; code=$?
  child=0
  ran=$(( $(date +%s) - started ))
  log "cloudcli exited with code ${code} after ${ran}s."

  [ "$ran" -ge "$STABLE_RUN" ] && delay=$MIN_DELAY
  log "Restarting in ${delay}s."
  sleep "$delay"
  delay=$(( delay * 2 > MAX_DELAY ? MAX_DELAY : delay * 2 ))
done
