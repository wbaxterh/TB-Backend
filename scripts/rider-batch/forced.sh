#!/bin/bash
set -eu
umask 077
cd /home/ubuntu/.trickbook-rider/current
exec /usr/bin/env -i HOME=/home/ubuntu PATH=/home/ubuntu/.nvm/versions/node/v20.20.2/bin:/usr/bin:/bin \
  SSH_ORIGINAL_COMMAND="${SSH_ORIGINAL_COMMAND:-}" \
  /usr/bin/flock -n ../import.lock /usr/bin/timeout 530 node scripts/rider-batch/server.js "$1"
