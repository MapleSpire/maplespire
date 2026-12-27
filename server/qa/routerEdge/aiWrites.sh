#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Olivier Albertini
#
# This file is part of MapleSpire.
# MapleSpire is free software: you can redistribute it and/or modify
# it under the terms of the GNU Affero General Public License as published
# by the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# MapleSpire is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
# GNU Affero General Public License for more details.

# An AI tool answers "done" once its write is stored. The shipped stack, its
# shipped settings (documents saved 100 ms after a change), 80 AI writes a second,
# on the current code (control) and on the corrected one (fixed), one after the other.
#
#   sh qa/routerEdge/aiWrites.sh <empty directory>                    (from server/)
#
#   CONTROL_IMAGE FIXED_IMAGE   server images of the two arms (Dockerfile, target runtime)
#   WEB_IMAGE                   one web image for both
#   KILLS=20 FREEZES=20 STUCK=3 MOVES=12 OVERLOAD=5 STOPS=5 LATENCY=200   0 leaves one out
#   MAPLESPIRE_WEB_PORT=18432
#
# kill      the owner dies while it writes; the other cell takes over
# freeze    the owner is blocked for 30 s, loses its lease, and wakes: the change of
#           cell in which the old one still has what it did not store
# stuck     trial: 80 writes a second without a pause, two freezes in a row, so
#           that a cell takes back a workspace it held, the second with the projection
#           lock held. Each pass on an empty database
# overload  80 writes a second without a pause, through OVERLOAD kills in a row
# move      two slots: the workspace goes from one live cell to the other, and back
# stop      80 writes a second without a pause, through STOPS ordinary stops of the owner: how
#           long each takes (its marks). The current code may lose nothing: only the fixed arm is judged
# Each has its own account and workspace; `move` and each `stuck` have their own stack. A stack is
# removed with its volumes when its arm ends. The verdict is aiWritesVerdict.mjs's.
set -eu
cd "$(dirname "$0")/../.."
[ -n "${1:-}" ] || { echo "usage: $0 <empty directory>" >&2; exit 2; }
mkdir -p "$1"
[ -z "$(ls -A "$1")" ] || { echo "$1 is not empty" >&2; exit 2; }
OUT=$(cd "$1" && pwd)
: "${CONTROL_IMAGE:?}" "${FIXED_IMAGE:?}" "${WEB_IMAGE:?}"
KILLS=${KILLS:-20} FREEZES=${FREEZES:-20} STUCK=${STUCK:-3} MOVES=${MOVES:-12} OVERLOAD=${OVERLOAD:-5} STOPS=${STOPS:-5} LATENCY=${LATENCY:-200}
export MAPLESPIRE_WEB_PORT="${MAPLESPIRE_WEB_PORT:-18432}"
export TWO_CELLS_URL="http://localhost:$MAPLESPIRE_WEB_PORT"
root=$(cd .. && pwd)
shipped=$root/compose.maplespire.yml

# Throwaway secrets, never printed; the rest is asked for by services not started here.
for name in $(grep -o '\${[A-Z0-9_]*:?' "$shipped" | tr -d '${:?' | sort -u); do
  eval "export $name=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
done

PROJECT=
down() { [ -z "$PROJECT" ] || docker compose -p "$PROJECT" -f "$shipped" -f "$root/e2e/two-cells/compose.override.yml" down -v --remove-orphans >/dev/null 2>&1 || true; }
trap down EXIT
trap 'exit 130' INT TERM

repeated() { i=0; text=; while [ "$i" -lt "$2" ]; do text="$text${text:++}$1"; i=$((i + 1)); done; echo "$text"; }

# up <arm> <image> <one|two>
up() {
  PROJECT=rc32$1$3
  images=$OUT/$1-images.yml
  {
    echo 'services:'
    for service in technology-assets-init api api-b sync-ws-router sync-ws-router-b; do printf '  %s:\n    image: %s\n    pull_policy: never\n' "$service" "$2"; done
    printf '  web:\n    image: %s\n    pull_policy: never\n' "$WEB_IMAGE"
  } >"$images"
  files=$shipped,$root/e2e/two-cells/compose.override.yml,$images
  if [ "$3" = two ]; then
    # Cells and routers must agree on all three values. Written here, not committed: a
    # committed deployment never asks for `placed` (scripts/deployment-placement.mjs, T-10h1).
    slots=$OUT/$1-two-slots.yml
    {
      echo 'services:'
      for service in api api-b sync-ws-router sync-ws-router-b; do
        printf '  %s:\n    environment:\n      SYNC_CELL_PARTITION_COUNT: "2"\n      SYNC_CELL_MULTI_PARTITION: "on"\n      SYNC_CELL_PLACEMENT_MODE: placed\n' "$service"
      done
    } >"$slots"
    files=$files,$slots
  fi
  export EDGE_PROJECT="$PROJECT" EDGE_OLD_FILES="$files" EDGE_NEW_FILES="$files"
  # shellcheck disable=SC2046
  docker compose -p "$PROJECT" $(echo "$files" | tr , '\n' | sed 's/^/-f /') up -d --no-build --wait --wait-timeout 240 \
    postgres redis render-cache api api-b sync-ws-router sync-ws-router-b web >"$OUT/$1-$3-up.log" 2>&1
}

# trial <arm> <kind> <step>...: the driver exits 1 on a loss; the verdict decides.
trial() {
  arm=$1 kind=$2; shift 2
  mkdir -p "$OUT/$arm/$kind"
  echo "$(date +%H:%M:%S) $arm $kind" >&2
  node qa/routerEdge/stack.mjs "$OUT/$arm/$kind" signup "$@" >"$OUT/$arm/$kind/out.jsonl" 2>"$OUT/$arm/$kind/progress.log" || echo "  exit $?, see $arm/$kind" >&2
}
logs() { for cell in api api-b; do docker logs "$PROJECT-$cell-1" >"$OUT/$1-$2-$cell.log" 2>&1 || true; done; }

for arm in control fixed; do
  case $arm in control) image=$CONTROL_IMAGE ;; *) image=$FIXED_IMAGE ;; esac
  if [ $((KILLS + FREEZES + OVERLOAD + STOPS + LATENCY)) -gt 0 ]; then
    up "$arm" "$image" one
    [ "$LATENCY" = 0 ] || trial "$arm" latency "latency:$LATENCY" calm=wait:20 ai-busy=wait:20 "latency:$LATENCY"
    [ "$KILLS" = 0 ] || trial "$arm" kill "ai-kill=$(repeated pulse:7+wait:4+kill:owner+wait:20+start:lastOwner+wait:3 "$KILLS")" verify
    [ "$FREEZES" = 0 ] || trial "$arm" freeze "ai-freeze=$(repeated pulse:7+wait:4+freeze:owner+wait:3 "$FREEZES")" verify
    [ "$OVERLOAD" = 0 ] || trial "$arm" overload "ai-overload=$(repeated kill:owner+wait:5+start:lastOwner+wait:5 "$OVERLOAD")" verify
    [ "$STOPS" = 0 ] || trial "$arm" stop "ai-stop=$(repeated stop:owner+wait:5+start:lastOwner+wait:5 "$STOPS")" verify
    logs "$arm" one
    down
  fi
  pass=1
  while [ "$pass" -le "$STUCK" ]; do
    up "$arm" "$image" one
    trial "$arm" "stuck$pass" ai-stuck=clearfreeze:owner+lockfreeze:owner verify
    logs "$arm" "stuck$pass"
    down
    pass=$((pass + 1))
  done
  if [ "$MOVES" -gt 0 ]; then
    up "$arm" "$image" two
    trial "$arm" move "ai-move=$(repeated pulse:7+wait:4+move+wait:5 "$MOVES")" verify
    logs "$arm" two
    down
  fi
done
PROJECT=
kinds=
for one in "kill:$KILLS" "freeze:$FREEZES" "overload:$OVERLOAD" "stop:$STOPS" "move:$MOVES"; do [ "${one#*:}" = 0 ] || kinds="$kinds $one"; done
pass=1
while [ "$pass" -le "$STUCK" ]; do kinds="$kinds stuck$pass:2"; pass=$((pass + 1)); done
# shellcheck disable=SC2086
node qa/routerEdge/aiWritesVerdict.mjs "$OUT" $kinds | tee "$OUT/verdict.txt"
grep -q '^verdict: proven$' "$OUT/verdict.txt"
