#!/usr/bin/env bash
# The check of the app's Python files, the same in CI and locally: what publishes a Version (release/), the Installer's
# program (installer/) and the step lines' reader (tests/integration/parity). Compile, lint (ruff 0.6.9), tests
# (loopback fakes only, no Docker).
#   npm run check:release
# Uses `ruff` from PATH when it is 0.6.9, otherwise `pipx run ruff==0.6.9` (as CI does).
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -m py_compile release/*.py installer/*.py tests/integration/parity/*.py
if [ "$(ruff --version 2>/dev/null)" = "ruff 0.6.9" ]; then
  ruff check release installer tests/integration/parity
else
  pipx run ruff==0.6.9 check release installer tests/integration/parity
fi
python3 -I -m unittest discover -s release -p 'test_*.py'
python3 -I -m unittest discover -s installer -p 'test_*.py'
