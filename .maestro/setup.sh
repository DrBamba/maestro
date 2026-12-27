#!/usr/bin/env bash
# Runs in every new worktree of this repo, before Claude's first turn.
# Commit it: a fresh clone of the repo then sets itself up with no instructions.
#
# Claude waits for this to finish. Add a line reading "# maestro: background" to let
# it start while this runs instead.

set -euo pipefail

# Install dependencies, copy .env, warm caches — whatever a fresh worktree needs.
