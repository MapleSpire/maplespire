#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Olivier Albertini
#
# Compiles the official parser to JavaScript and compares it with the JVM on the
# corpus. Usage, from the repository root:
#   bash tools/structurizr-dsl-teavm/run.sh <clone of structurizr/java at v5.0.3>
# TARGET=WEBASSEMBLY_GC builds WebAssembly instead, for its size only.
set -euo pipefail
export MSYS_NO_PATHCONV=1
here=tools/structurizr-dsl-teavm
root=$(pwd -W 2>/dev/null || pwd)
image=maven:3.9-eclipse-temurin-21@sha256:99e61abcff91a9b1333463bd8451fb18495d6eba9250ac66a338b518f8278320
node $here/patch.mjs "$1"
docker run --rm -e TARGET -v maplespire-git-sync-m2:/root/.m2 -v "$root/$here:/src" -w /src $image bash /src/build.sh
if [ "${TARGET:-JAVASCRIPT}" != JAVASCRIPT ]; then ls -l $here/link/target/js; exit; fi
mkdir -p $here/target/jvm
# The official jars come first, so the reference runs none of the patches.
docker run --rm --network none -e LANG=C.UTF-8 -v "$root/$here/target:/app" \
  -v "$root/src/lib/structurizr/fixtures:/corpus:ro" $image \
  java -Dsun.jnu.encoding=UTF-8 -cp '/app/lib/*:/app/classes' proof.Jvm /corpus /app/jvm
cp $here/link/target/js/proof.js $here/target/proof.mjs
node $here/compare.mjs src/lib/structurizr/fixtures $here/target/jvm $here/target/proof.mjs
