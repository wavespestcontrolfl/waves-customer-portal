/**
 * Past-dated open visits: the follow-ups list's deep links (admin-command-center getStaleVisits). Rows must open the
 * dispatch SCHEDULE tab, since the default Board tab ignores ?date=. Who counts as past-dated: sched-audit-b3-alerts-onsite.
 */
describe('dashboard stale-card deep links (admin-command-center source contract)', () => {
  const source = require('fs').readFileSync(
    require('path').join(__dirname, '../routes/admin-command-center.js'),
    'utf8',
  );

  test('day links open the Schedule tab — a bare /admin/dispatch?date= lands on Board, which drops the date (Codex P2)', () => {
    // AdminDispatchPage defaults an absent ?tab= to the Board tab and only
    // mounts DispatchPageV2 — the surface whose initializers read ?date= and
    // open Day view on it — for tab=schedule. Without the tab param the
    // operator lands on the map board and the deep-linked day is ignored.
    expect(source).toMatch(/function dispatchDayHref\(date\) \{[\s\S]{0,500}return `\/admin\/dispatch\?tab=schedule&date=\$\{encodeURIComponent\(date\)\}`;\s*\n\}/);
    // A row names one visit, so its link also opens that visit's sheet (?appointment=), newest first.
    expect(source).toMatch(/function dispatchVisitHref\(date, visitId\) \{\s*return `\$\{dispatchDayHref\(date\)\}&appointment=\$\{encodeURIComponent\(visitId\)\}`;\s*\}/);
    expect(source).toMatch(/href: dispatchVisitHref\(scheduledDate, row\.id\),/);
    expect(source).toMatch(/\.orderBy\('s\.scheduled_date', 'desc'\)/);
  });
});
