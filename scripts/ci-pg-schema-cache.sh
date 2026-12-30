#!/usr/bin/env bash
# Migrates CI Postgres 18 test servers using a cached dump when valid, falling
# back cleanly to `knex migrate:latest` on any cache miss, runtime dependency
# change, checksum failure, or restore error. Uses already-pulled PG18 image.
set -euo pipefail

[ "${GITHUB_ACTIONS:-}" = "true" ] || { echo "::error::scripts/ci-pg-schema-cache.sh requires GITHUB_ACTIONS=true." >&2; exit 1; }

PG_PORTS="${PG_PORTS:?PG_PORTS must be set (e.g. '5432 5433 5434')}"
PG_IMAGE="${PG_IMAGE:-pgvector/pgvector:pg18}"
CACHE_DIR="${CACHE_DIR:?CACHE_DIR must be set}"
CACHE_ALLOWED="${CACHE_ALLOWED:-false}"
CACHE_BASE_KEY="${CACHE_BASE_KEY:-}"
CACHE_MATCHED_KEY="${CACHE_MATCHED_KEY:-}"
FROM_EMPTY="${FROM_EMPTY:-false}"
KNEX_BIN="./node_modules/knex/bin/cli.js"

read -r -a PORTS <<< "$PG_PORTS"
[ "${#PORTS[@]}" -gt 0 ] || { echo "::error::PG_PORTS is empty" >&2; exit 1; }
for p in "${PORTS[@]}"; do
  [[ "$p" =~ ^[0-9]+$ ]] || { echo "::error::Invalid port in PG_PORTS: $p" >&2; exit 1; }
done

PRIMARY_PORT="${PORTS[0]}"
SIBLING_PORTS=("${PORTS[@]:1}")
START_SEC=$SECONDS

write_output() { [ -n "${GITHUB_OUTPUT:-}" ] && printf '%s=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT" || true; }

# Runs one SQL text on every server, in turn: sql_on_ports <database> <sql>.
sql_on_ports() {
  node -e '
    const { Client } = require("pg");
    const [database, sql, ...ports] = process.argv.slice(1);
    (async () => {
      for (const port of ports) {
        const c = new Client({ connectionString: `postgresql://waves:waves@127.0.0.1:${port}/${database}` });
        await c.connect();
        try { for (const statement of sql.split(";")) await c.query(statement); } finally { await c.end(); }
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$1" "$2" "${PORTS[@]}"
}

finish() {
  local mode="$1" should_save="$2" save_key="${3:-}"
  sql_on_ports waves_test "ANALYZE"
  echo "pg-schema-cache: mode=${mode} save_key=${save_key:-none} should_save=${should_save} ports=${PG_PORTS} elapsed=$((SECONDS - START_SEC))s"
  write_output "mode" "$mode"
  write_output "should_save" "$should_save"
  [ -n "$save_key" ] && write_output "save_key" "$save_key"
  exit 0
}

migrate_ports_parallel() {
  local pids=() port fail=0 pid
  for port in "$@"; do
    DATABASE_URL="postgresql://waves:waves@localhost:${port}/waves_test" \
      node "$KNEX_BIN" migrate:latest --knexfile server/knexfile.js &
    pids+=($!)
  done
  for pid in "${pids[@]}"; do wait "$pid" || fail=1; done
  return "$fail"
}

migrate_primary_with_deps() {
  mkdir -p "$CACHE_DIR"
  rm -f "$CACHE_DIR/deps-sha256.txt" "$CACHE_DIR/absent-files.txt" "$CACHE_DIR/resolutions.json"
  DATABASE_URL="postgresql://waves:waves@localhost:${PRIMARY_PORT}/waves_test" \
    PG_DEPS_MANIFEST="$CACHE_DIR/deps-sha256.txt" \
    node -r ./scripts/ci-pg-record-migration-deps.js "$KNEX_BIN" migrate:latest --knexfile server/knexfile.js
}

reset_databases() {
  # Only resets the CI test database and the single migration-created NOLOGIN role.
  node -e '
    const { Client } = require("pg");
    (async () => {
      for (const port of process.argv.slice(1)) {
        const c = new Client({ connectionString: `postgresql://waves:waves@127.0.0.1:${port}/postgres` });
        await c.connect();
        try {
          await c.query("DROP DATABASE IF EXISTS waves_test WITH (FORCE)");
          await c.query("DROP ROLE IF EXISTS aichart_readonly");
          await c.query("CREATE DATABASE waves_test OWNER waves");
        } finally { await c.end(); }
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$@"
}

dump_primary() {
  mkdir -p "$CACHE_DIR" || return 1
  rm -f "$CACHE_DIR/globals.sql" "$CACHE_DIR/waves_test.dump" "$CACHE_DIR/sha256.txt" \
        "$CACHE_DIR/globals.sql.tmp" "$CACHE_DIR/waves_test.dump.tmp" || return 1
  if [ ! -s "$CACHE_DIR/deps-sha256.txt" ] || [ ! -f "$CACHE_DIR/absent-files.txt" ] || [ ! -s "$CACHE_DIR/resolutions.json" ] || ! grep -q '  server/knexfile\.js$' "$CACHE_DIR/deps-sha256.txt"; then
    echo "::warning::Runtime migration dependency manifest missing or incomplete; skipping cache dump."
    return 1
  fi
  if ! docker run --rm --network host --entrypoint bash \
    -u "$(id -u):$(id -g)" -e HOME=/tmp -e PGHOST=127.0.0.1 -e PGUSER=waves -e PGPASSWORD=waves \
    -v "$CACHE_DIR:/cache" "$PG_IMAGE" -euo pipefail -c '
      port="$1"
      pg_dumpall --port="$port" --database=postgres --globals-only --no-role-passwords > /cache/globals.sql.tmp
      pg_dump --port="$port" --dbname=waves_test --format=custom --compress=1 --no-owner --file=/cache/waves_test.dump.tmp
      mv /cache/globals.sql.tmp /cache/globals.sql
      mv /cache/waves_test.dump.tmp /cache/waves_test.dump
    ' _ "$PRIMARY_PORT"; then
    rm -rf "$CACHE_DIR"; return 1
  fi
  [ -s "$CACHE_DIR/globals.sql" ] && [ -s "$CACHE_DIR/waves_test.dump" ] \
    && (cd "$CACHE_DIR" && sha256sum globals.sql waves_test.dump deps-sha256.txt absent-files.txt resolutions.json > sha256.txt) \
    || { rm -rf "$CACHE_DIR"; return 1; }
}

verify_cache_archive() {
  [ -s "$CACHE_DIR/globals.sql" ] && [ -s "$CACHE_DIR/waves_test.dump" ] \
    && [ -s "$CACHE_DIR/deps-sha256.txt" ] && [ -f "$CACHE_DIR/absent-files.txt" ] \
    && [ -s "$CACHE_DIR/resolutions.json" ] && [ -s "$CACHE_DIR/sha256.txt" ] \
    && grep -q '  server/knexfile\.js$' "$CACHE_DIR/deps-sha256.txt" \
    && (cd "$CACHE_DIR" && sha256sum -c --status sha256.txt)
}

verify_runtime_deps() {
  node scripts/ci-pg-record-migration-deps.js --verify "$CACHE_DIR"
}

restore_ports() {
  docker run --rm --network host --entrypoint bash \
    -u "$(id -u):$(id -g)" -e HOME=/tmp -e PGHOST=127.0.0.1 -e PGUSER=waves -e PGPASSWORD=waves \
    -v "$CACHE_DIR:/cache:ro" "$PG_IMAGE" -euo pipefail -c '
      restore_one() {
        local port="$1" err_file="/tmp/globals-${1}.err" psql_rc=0 errs
        sed -E "s/ GRANTED BY \"?[A-Za-z0-9_]+\"?;/;/" /cache/globals.sql \
          | psql --port="$port" --dbname=postgres -f - >/dev/null 2>"$err_file" || psql_rc=$?
        [ "$psql_rc" -eq 0 ] || { cat "$err_file" >&2; return "$psql_rc"; }
        errs=$(grep -Ei "error|fatal" "$err_file" | grep -v "already exists" || true)
        [ -z "$errs" ] || { echo "globals.sql failed on port $port: $errs" >&2; return 1; }
        pg_restore --port="$port" --dbname=waves_test --no-owner --jobs=2 --exit-on-error /cache/waves_test.dump
      }
      pids=()
      for port in "$@"; do restore_one "$port" & pids+=($!); done
      fail=0
      for pid in "${pids[@]}"; do wait "$pid" || fail=1; done
      exit "$fail"
    ' _ "$@"
}

# PostgreSQL's own cleaner (autovacuum) locks a table at a moment nobody picks. A test whose code takes a lock without
# waiting is refused then, and fails with nothing wrong. So it stays off, and `finish` gathers the planner's facts once.
sql_on_ports postgres "ALTER SYSTEM SET autovacuum = off; SELECT pg_reload_conf()"

if [ "$FROM_EMPTY" != "true" ] && [ "$CACHE_ALLOWED" = "true" ] && [ -n "$CACHE_MATCHED_KEY" ]; then
  if verify_cache_archive; then
    if verify_runtime_deps; then
      if restore_ports "${PORTS[@]}" && migrate_ports_parallel "${PORTS[@]}"; then
        finish "cache-hit" "false" "$CACHE_MATCHED_KEY"
      fi
      echo "::warning::Cached Postgres 18 schema restore failed; resetting databases and falling back to knex migrate:latest."
      reset_databases "${PORTS[@]}"
      migrate_ports_parallel "${PORTS[@]}"
      finish "fallback-after-bad-cache" "false"
    fi
    echo "pg-schema-cache: runtime migration dependency changed since ${CACHE_MATCHED_KEY}; migrating fresh."
    rm -rf "$CACHE_DIR"
  else
    echo "::warning::Cached Postgres 18 archive failed integrity check; migrating fresh."
    rm -rf "$CACHE_DIR"
  fi
fi

migrate_primary_with_deps

if dump_primary; then
  DEPS_HASH=$(cat "$CACHE_DIR/deps-sha256.txt" "$CACHE_DIR/absent-files.txt" "$CACHE_DIR/resolutions.json" | sha256sum | cut -c1-16)
  SAVE_KEY="${CACHE_BASE_KEY}-${DEPS_HASH}"
  SHOULD_SAVE="false"
  if [ "$CACHE_ALLOWED" = "true" ] && [ -n "$CACHE_BASE_KEY" ] && [ "$SAVE_KEY" != "$CACHE_MATCHED_KEY" ]; then
    SHOULD_SAVE="true"
  fi
  mode="cache-miss-dumped"
  [ "$FROM_EMPTY" = "true" ] && mode="from-empty-dumped"
  if [ "${#SIBLING_PORTS[@]}" -eq 0 ] || { restore_ports "${SIBLING_PORTS[@]}" && migrate_ports_parallel "${SIBLING_PORTS[@]}"; }; then
    finish "$mode" "$SHOULD_SAVE" "$SAVE_KEY"
  fi
  echo "::warning::Sibling restore from fresh dump failed; resetting sibling databases and migrating directly."
  reset_databases "${SIBLING_PORTS[@]}"
  migrate_ports_parallel "${SIBLING_PORTS[@]}"
  finish "fallback-sibling-migrate" "false"
fi

[ "${#SIBLING_PORTS[@]}" -eq 0 ] || migrate_ports_parallel "${SIBLING_PORTS[@]}"
finish "direct-migrate" "false"
