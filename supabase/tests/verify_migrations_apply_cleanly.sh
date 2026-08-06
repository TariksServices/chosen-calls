#!/usr/bin/env bash
# Applies every migration in supabase/migrations/ sequentially, in the same
# lexicographic-by-filename order the Supabase CLI (`db push`/`db reset`)
# and any other migration runner would use — which is exactly why every
# migration in this project is timestamp-prefixed.
#
# Exists because a single-file read cannot catch "migration N+1 fails to
# apply after migration N" — that class of bug (see
# 20260805177000_purge_dry_run_preview_values.sql's header comment: an
# early version used CREATE OR REPLACE to change a function's return
# columns, which Postgres rejects outright) is only observable by actually
# running the whole chain in order against a real database, scratch or
# not.
#
# Not yet executed here: this project has no supabase CLI, psql, or docker
# available in the environment these migrations were authored in — same
# standing limitation as every other *.sql file in this directory, see
# README.md. Authored and ready to run, not run-and-passing.
#
# Usage:
#   DATABASE_URL="postgres://..." ./supabase/tests/verify_migrations_apply_cleanly.sh
#
# DATABASE_URL must point at a scratch/throwaway database — this script
# applies real DDL and is not wrapped in a transaction (some statements,
# like CREATE EXTENSION and pg_cron.schedule, are not safely
# transaction-wrappable across files anyway). Do not point this at
# anything you care about.

set -euo pipefail

: "${DATABASE_URL:?Set DATABASE_URL to a scratch Postgres database. This script applies real, non-reversible DDL there.}"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
migrations_dir="$script_dir/../migrations"

if [ ! -d "$migrations_dir" ]; then
  echo "No migrations directory found at $migrations_dir" >&2
  exit 1
fi

shopt -s nullglob
migrations=("$migrations_dir"/*.sql)
shopt -u nullglob

if [ ${#migrations[@]} -eq 0 ]; then
  echo "No .sql migrations found in $migrations_dir" >&2
  exit 1
fi

# Sort lexicographically by basename — matches how every migration runner
# orders timestamp-prefixed files.
IFS=$'\n' sorted=($(printf '%s\n' "${migrations[@]}" | xargs -n1 basename | sort))
unset IFS

for f in "${sorted[@]}"; do
  echo "Applying $f..."
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$migrations_dir/$f"
done

echo ""
echo "All ${#sorted[@]} migrations applied successfully, in order."
