#!/bin/zsh
set -eu

# Deprecated compatibility entrypoint.
# launchd now calls the home-volume Node runner directly.
exec /opt/homebrew/bin/node /Users/aimac/.local/bin/autolecture-launchd-runner.js "$@"
