#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Run a measurement and prove that the Mac stayed calm ALL ALONG.
#   sh qa/routerRest/measured.sh <output directory> <command...>
# `calm.sh` looked once, before the start: on 2026-12-23 it fell between two
# Playwright runs of another session, and the measure went on beside a browser.
# One sample every 5 s here, kept in host.txt. Exit 3: disturbed, no measure.
set -u
OUT=${1:?output directory}; shift
mkdir -p "$OUT"
here=$(dirname "$0")
: >"$OUT/host.txt"
sample() { if line=$(sh "$here/calm.sh"); then echo "ok $line"; else echo "BUSY $line"; fi >>"$OUT/host.txt"; }
sample
if grep -q '^BUSY' "$OUT/host.txt"; then cat "$OUT/host.txt"; exit 3; fi
while :; do sleep 5; sample; done &
sampler=$!
trap 'kill $sampler 2>/dev/null' EXIT INT TERM
status=0
"$@" || status=$?
sample
ok=$(grep -c '^ok' "$OUT/host.txt"); busy=$(grep -c '^BUSY' "$OUT/host.txt")
echo "host samples: $ok calm, $busy busy"
if [ "$busy" -gt 0 ]; then grep '^BUSY' "$OUT/host.txt" | head -5; exit 3; fi
exit "$status"
