#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# May the router-loop measurement start on this shared Mac? Exit 0 if so.
# First written 2026-12-22 20:20: no ci-local.mjs, no Playwright, at most 4 vitest
# processes, load at most 8 on 12 cores. Changed the same day at 21:35, BEFORE any
# result existed: the count of ci-local.mjs also matched other shells that wait
# for it, and other sessions keep idle vitest processes for hours. vitest is now
# printed and no longer decides: the load does, and the arm without HTTP around
# each pass is the real judge. Its thresholds and the verdict's did not change.
node='^([^ ]*/)?node ([^ ]*/)?'
count() { pgrep -f "$1" | wc -l | tr -d ' '; }
ci=$(count "${node}scripts/ci-local[.]mjs")
# The browser itself too: it is there whatever started it.
browser=$(($(count "${node}[^ ]*playwright[^ ]* test") + $(count "chrome-headless-shell .*--type=renderer")))
vitest=$(count "${node}[^ ]*vitest")
load=$(sysctl -n vm.loadavg | awk '{print $2}')
echo "$(date +%H:%M:%S) ci-local=$ci playwright=$browser vitest=$vitest load1=$load"
[ "$ci" -eq 0 ] && [ "$browser" -eq 0 ] && awk "BEGIN{exit !($load<=8)}"
