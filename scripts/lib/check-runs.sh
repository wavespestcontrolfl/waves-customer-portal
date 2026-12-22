# shellcheck shell=bash
# Push-check log, sourced by scripts/hooks/pre-push (owner 2026-12-21).
#
# One line per check per pushed commit in ~/.claude/logs/check-runs.jsonl, read
# daily by the owner's Mac self-check, which speaks up when a check stops running:
#   {"epoch":1,"check":"related-tests","result":"ran","why":"passed","sha":"..."}
# ran      it checked and passed
# blocked  it checked and stopped the push
# skipped  it could not check (tool, base or database missing), also when the
#          hook stops the push for that reason
# bypassed a SKIP_* variable
# crashed  it ended without saying what it did, or with an unexpected exit code
# Nothing relevant changed = no line.
#
# Nothing is written without ~/.claude/logs (other machines, CI), for a run with
# no ref on stdin (nothing is pushed), or when the hook runs on a repo other than
# its own (the hook tests' throwaway repos). Recording never prints and never
# changes an exit code. Results are held in memory, so a commit pushed to two
# branches is one line with its worst result, and written by flush_check_runs.
CHECK_RUNS_MAX_BYTES=4000000   # the reader looks at the last 4 MB
CHECK_RUNS_KEEP_LINES=10000
CR_KEYS=()
CR_RESULTS=()
CR_WHYS=()
CR_EPOCHS=()

check_run_rank() {
  case "$1" in crashed) echo 5 ;; blocked) echo 4 ;; skipped) echo 3 ;; bypassed) echo 2 ;; *) echo 1 ;; esac
}

# record_check <check> <sha> <result> [why]
record_check() {
  local key="$1 $2" result="$3" why="${4:-}" i at
  [ "$result" = "none" ] && return 0
  at="${#CR_KEYS[@]}"
  for i in "${!CR_KEYS[@]}"; do
    [ "${CR_KEYS[$i]}" = "$key" ] || continue
    [ "$(check_run_rank "$result")" -gt "$(check_run_rank "${CR_RESULTS[$i]}")" ] || return 0
    at="$i"
  done
  CR_KEYS[$at]="$key"
  CR_RESULTS[$at]="$result"
  # Plain ASCII without quotes or backslashes: the line needs no JSON escaping.
  CR_WHYS[$at]="$(printf '%s' "$why" | LC_ALL=C tr -cd ' -~' | tr -d '"\\' | cut -c1-160)"
  CR_EPOCHS[$at]="$(date +%s)"
  return 0
}

# The files each check looks at.
check_run_files() {
  case "$1" in
    migration-guard) echo '^server/models/migrations/' ;;
    static-ratchets) echo '^(server|client/src)/.*\.(js|jsx|cjs|mjs)$' ;;
    changed-complexity) echo '\.(js|jsx|cjs|mjs)$' ;;
    related-tests) echo '^(server|scripts|client/src)/.*\.(js|jsx|cjs|mjs)$' ;;
    public-contract|sql-identifiers) echo '^server/.*\.(js|cjs|mjs)$' ;;
    ai-fences) echo '^(server|client|shared|packages)/.*\.([cm]?[jt]sx?|json)$' ;;
    *) echo '.' ;;
  esac
}

# Did this commit change a file the check looks at? Unknown (no base) = yes.
check_run_relevant() {
  local files
  files="$(git diff --name-only "$BASE...$2" 2>/dev/null)" || return 0
  [ "$1" = "sql-identifiers" ] \
    && files="$(printf '%s\n' "$files" | grep -Ev '^server/(tests|__tests__|models/migrations|models/seeds)/')"
  printf '%s\n' "$files" | grep -Eq "$(check_run_files "$1")"
}

# record_all <check> <result> <why>: for every pushed commit that changed
# something the check looks at.
record_all() {
  local sha
  for sha in "${REF_SHAS[@]}"; do
    if check_run_relevant "$1" "$sha"; then record_check "$1" "$sha" "$2" "$3"; fi
  done
  return 0
}

# Why a check that needs node, its script and the base did not start.
unrun_why() {
  if ! command -v node >/dev/null 2>&1; then echo "node is missing"
  elif [ ! -f "$1" ]; then echo "$(basename "$1") is missing"
  else echo "${2:-$BASE} is not in this clone"; fi
}

# run_check <check> <sha> <command...>: runs it as before (output to stderr) and
# returns its exit code. The check says what it did on descriptor 3
# (scripts/lib/check-outcome.js); a check that says nothing broke.
run_check() {
  local check="$1" sha="$2" note rc result why
  shift 2
  note="$(WAVES_CHECK_OUTCOME_FD=3 "$@" 3>&1 >&2)"
  rc=$?
  note="${note##*$'\n'}"
  result="${note%%$'\t'*}"
  why="${note#*$'\t'}"
  case "$result:$rc" in
    ran:0|none:0|blocked:1) ;;
    skipped:*|crashed:*) ;;
    *) result=crashed; why="ended with exit code $rc and no matching result" ;;
  esac
  if [ "$result" != "ran" ] || check_run_relevant "$check" "$sha"; then
    record_check "$check" "$sha" "$result" "$why"
  fi
  return "$rc"
}

flush_check_runs() {
  local dir="${HOME:-}/.claude/logs" file tmp i own
  [ "${#CR_KEYS[@]}" -gt 0 ] && [ "${ANY_REFS:-0}" = "1" ] && [ -d "$dir" ] || return 0
  own="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)" || return 0
  [ "$own" = "$(cd "$REPO_ROOT" && pwd -P)" ] || return 0
  file="$dir/check-runs.jsonl"
  # Append to a plain file, or make one: a pipe could hold the push for ever.
  if [ -e "$file" ] || [ -L "$file" ]; then
    [ -f "$file" ] && [ ! -L "$file" ] || return 0
    # Keep the newest lines, about once a week. A push that appends during the
    # rename can lose its lines; the reader looks at a day of them.
    if [ "$(wc -c < "$file")" -gt "$CHECK_RUNS_MAX_BYTES" ]; then
      tmp="$file.tmp.$$"
      if tail -n "$CHECK_RUNS_KEEP_LINES" "$file" > "$tmp"; then mv -f "$tmp" "$file"; else rm -f "$tmp"; fi
    fi
  fi
  for i in "${!CR_KEYS[@]}"; do
    printf '{"epoch": %s, "check": "%s", "result": "%s", "why": "%s", "sha": "%s"}\n' "${CR_EPOCHS[$i]}" \
      "${CR_KEYS[$i]% *}" "${CR_RESULTS[$i]}" "${CR_WHYS[$i]}" "${CR_KEYS[$i]##* }" >> "$file" || break
  done
  CR_KEYS=()
  return 0
}
