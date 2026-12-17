#!/usr/bin/env bash
set -euo pipefail
umask 077
trap 'rm -f "$RUNNER_TEMP/rider-key" "$RUNNER_TEMP/rider-host"' EXIT
printf '%s\n' "${RIDER_KEY:?missing environment key}" > "$RUNNER_TEMP/rider-key"
unset RIDER_KEY
echo 'api.thetrickbook.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH4h0guleGNVoUg3+9VTe6vGKnZuYdg8y2YWnn7C3Td+' > "$RUNNER_TEMP/rider-host"
node scripts/rider-batch/dispatch.js "$1"
