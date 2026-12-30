#!/bin/sh
# Point this clone at .githooks. No-op if this tree is not its own Git root
# (for example when the package is installed as a dependency).
set -eu

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
hooks="$root/.githooks"
[ -f "$hooks/pre-commit" ] || exit 0

script_dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)
hooks_dir=$(CDPATH= cd -- "$hooks" && pwd -P)
[ "$script_dir" = "$hooks_dir" ] || exit 0

git -C "$root" config core.hooksPath .githooks
