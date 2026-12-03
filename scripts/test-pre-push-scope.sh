#!/usr/bin/env bash
# Regression tests for diff_has_high_risk_paths in scripts/hooks/pre-push.
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOOK="$SCRIPT_DIR/hooks/pre-push"

[ -f "$HOOK" ] || { echo "FAIL: missing $HOOK" >&2; exit 1; }

# Extract only diff_has_high_risk_paths so we can unit-test it without running git push.
FUNC_DEF="$(sed -n '/^diff_has_high_risk_paths()/,/^}/p' "$HOOK")"
[ -n "$FUNC_DEF" ] || { echo "FAIL: could not extract diff_has_high_risk_paths from $HOOK" >&2; exit 1; }
eval "$FUNC_DEF"

FAILURES=0
expect_high() {
  local label="$1" files="$2"
  if diff_has_high_risk_paths "$files"; then
    echo "  PASS  high-risk: $label"
  else
    echo "  FAIL  expected high-risk for: $label" >&2
    FAILURES=$((FAILURES + 1))
  fi
}

expect_low() {
  local label="$1" files="$2"
  if diff_has_high_risk_paths "$files"; then
    echo "  FAIL  expected low-risk for: $label" >&2
    FAILURES=$((FAILURES + 1))
  else
    echo "  PASS  low-risk: $label"
  fi
}

expect_low "admin UI + Vitest + docs only" $'client/src/components/admin/FillOpenHoursPanel.jsx\nclient/src/components/admin/FillOpenHoursPanel.test.jsx\ndocs/public-route-contracts.md'
expect_low "test files naming payment or auth" $'server/tests/stripe-webhook.test.js\nclient/src/pages/BillingPage.test.jsx'
expect_high "DB migration" $'server/models/migrations/20261201000001_add_col.js\nclient/src/App.jsx'
expect_high "auth / middleware" 'server/middleware/technician-scope.js'
expect_high "money / billing / stripe" 'server/services/stripe.js'
expect_high "customer comms / SMS" 'server/services/sms-reply-alert-delivery.js'
expect_high "public route" 'server/routes/appointment-public.js'
expect_high "closeout / scheduler" 'server/services/complete-scheduled-service.js'
expect_high "pre-push hook itself" 'scripts/hooks/pre-push'
expect_high "GitHub workflow" '.github/workflows/tests.yml'

# Also extract count_split_code_lines and evaluate_split_cap to verify split-cap logic.
COUNT_DEF="$(sed -n '/^count_split_code_lines()/,/^}/p' "$HOOK")"
[ -n "$COUNT_DEF" ] || { echo "FAIL: could not extract count_split_code_lines from $HOOK" >&2; exit 1; }
eval "$COUNT_DEF"
SPLIT_DEF="$(sed -n '/^evaluate_split_cap()/,/^}/p' "$HOOK")"
[ -n "$SPLIT_DEF" ] || { echo "FAIL: could not extract evaluate_split_cap from $HOOK" >&2; exit 1; }
eval "$SPLIT_DEF"

GOT_LINES="$(printf '20\t5\tserver/services/foo.js\n700\t0\tclient/src/fixtures/big.json\n650\t0\tshared/types.generated.js\n500\t10\tpackage-lock.json\n300\t0\tdocs/gate-index.md\n650\t0\tdocs/runbook.md\n400\t0\tserver/tests/foo.test.js\n' | count_split_code_lines)"
if [ "$GOT_LINES" -eq 25 ]; then
  echo "  PASS  split-cap: excludes tests, docs, fixtures, generated files, lockfile ($GOT_LINES)"
else
  echo "  FAIL  split-cap: expected 25 counted lines, got $GOT_LINES" >&2
  FAILURES=$((FAILURES + 1))
fi

expect_split_rc() {
  local label="$1" want="$2" lines="$3" is_main="$4" limit="$5" accepted="$6"
  evaluate_split_cap "$lines" "$is_main" "$limit" "$accepted"
  local got=$?
  if [ "$got" -eq "$want" ]; then
    echo "  PASS  split-cap: $label (rc=$got)"
  else
    echo "  FAIL  split-cap: $label (expected $want, got $got)" >&2
    FAILURES=$((FAILURES + 1))
  fi
}

expect_split_rc "under 600 on branch passes" 0 400 0 600 ""
expect_split_rc "exactly 600 on branch passes" 0 600 0 600 ""
expect_split_rc "over 600 on branch blocks" 1 601 0 600 ""
expect_split_rc "over 600 with SPLIT_ACCEPTED passes with notice" 2 601 0 600 "indivisible migration"
expect_split_rc "over 600 on main never blocks" 0 1200 1 600 ""
expect_split_rc "disabled cap (0) passes" 0 1200 0 0 ""

if [ "$FAILURES" -gt 0 ]; then
  echo "$FAILURES test(s) FAILED." >&2
  exit 1
fi
echo "All diff_has_high_risk_paths and split-cap checks passed."
