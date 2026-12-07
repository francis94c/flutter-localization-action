#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
local_dir="$repo_dir/local"

if [[ ! -f "$local_dir/.env" ]]; then
  printf 'Missing %s/.env. From the repository root, run: mkdir -p local && cp .env.example local/.env\n' "$local_dir" >&2
  exit 1
fi

cd -- "$local_dir"
exec node --env-file=.env "$repo_dir/dist/index.js"
