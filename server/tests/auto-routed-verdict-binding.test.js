// Every route_decisions writer takes the call row lock first (codex #5446 r2 P1), so a review-card verdict and a
// reprocess never cross. (The auto-routed review and its verdicts were removed 2026-12-28.)
const fs = require('fs');
const path = require('path');

describe('route_decisions writers', () => {
  const root = path.join(__dirname, '..');
  const walk = (dir, out = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'tests', 'models', '__tests__'].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, out); else if (e.name.endsWith('.js')) out.push(full);
    }
    return out;
  };

  test('the ONLY code that inserts into route_decisions is call-routing-gates (upsertRouteDecision, insertRouteDecisionLocked)', () => {
    const inserters = walk(root)
      .filter((f) => /route_decisions'\)\s*\.insert\(|into\s+route_decisions/i.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(root, f));
    expect(inserters).toEqual(['services/call-routing-gates.js']);
    const gates = fs.readFileSync(path.join(root, 'services/call-routing-gates.js'), 'utf8');
    // each of the gate's writers locks the call row first
    expect(gates).toMatch(/async function insertRouteDecisionLocked[\s\S]*?await lockCallRow\(trx, payload\.call_log_id\);[\s\S]*?\.insert\(payload\)/);
    expect(gates).toMatch(/const write = async \(c\) => \{[\s\S]*?await lockCallRow\(c, decision\.call_log_id\);[\s\S]*?c\('route_decisions'\)\.insert\(decision\)/);
    expect(gates).toMatch(/async function updateUnreviewedRouteDecisions\(trx, scope, patch\) \{[\s\S]*?await lockCallRow\(trx, scope\.call_log_id\)/);
    expect(gates).toMatch(/async function withLockedRouteDecisions[\s\S]*?await lockCallRow\(trx, callLogId\);/);
  });

  test('the legacy shadow decision writer (processor x2 + the backfill) goes through the shared locked insert', () => {
    const src = fs.readFileSync(path.join(root, 'services/call-route-decisions.js'), 'utf8');
    expect(src).toMatch(/insertRouteDecisionLocked\(db, payload, \{ returning: \['id'\] \}\)/);
    expect(src).not.toMatch(/db\('route_decisions'\)/);
  });
});
