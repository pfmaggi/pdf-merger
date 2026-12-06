#!/usr/bin/env bash
# Run a command in CI. On failure, also post the last lines of its output as a
# GitHub Actions error annotation: annotations are readable through the public
# API, while raw job logs require admin rights.
set -uo pipefail

log=$(mktemp)
"$@" 2>&1 | tee "$log"
status=${PIPESTATUS[0]}

if [ "$status" -ne 0 ]; then
  tail -n 40 "$log" | python3 -c '
import sys
body = sys.stdin.read()
for old, new in (("%", "%25"), ("\r", "%0D"), ("\n", "%0A")):
    body = body.replace(old, new)
print(f"::error title=Failed: {sys.argv[1]}::{body}")
' "$*"
fi

rm -f "$log"
exit "$status"
