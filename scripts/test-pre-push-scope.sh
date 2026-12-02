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

if [ "$FAILURES" -gt 0 ]; then
  echo "$FAILURES test(s) FAILED." >&2
  exit 1
fi
echo "All diff_has_high_risk_paths checks passed."
