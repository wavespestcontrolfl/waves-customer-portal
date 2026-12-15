'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  DIRECT_MOVE_BASELINE_REL,
  checkDirectVisitMovesInSource,
  reportDirectVisitMoveViolations,
  reportStaleDirectVisitMoveBaseline,
  checkDirectVisitMoveBaselineGrowth,
} = require('../../scripts/lib/direct-visit-move-guards');
const { runAiFenceChecks } = require('../../scripts/check-ai-fences');

const kinds = (src, rel = 'server/services/example.js') => checkDirectVisitMovesInSource(rel, src).map((h) => h.kind);

describe('scripts/lib/direct-visit-move-guards (Rule 21: no-direct-visit-move)', () => {
  test.each([
    ['direct scheduled_date literal update', `await db('scheduled_services').where({ id }).update({ scheduled_date: '2026-12-20' });`, ['direct-slot-update']],
    ['direct window_start update on trx', `await trx('scheduled_services').where({ id }).update({ window_start: '09:00', updated_at: new Date() });`, ['direct-slot-update']],
    ['direct estimated_arrival update', `await db('scheduled_services').where({ id }).update({ estimated_arrival: '10:00' });`, ['direct-slot-update']],
    ['direct update via const table name', `const T = 'scheduled_services'; await db(T).where({ id }).update({ window_end: '11:00' });`, ['direct-slot-update']],
    ['two-arg knex column update', `await db('scheduled_services').where({ id }).update('scheduled_date', '2026-12-20');`, ['direct-slot-update']],
    ['two-arg unresolved template column flagged as dynamic', 'const col = getCol(); await db(\'scheduled_services\').where({ id }).update(`${col}`, \'x\');', ['dynamic-slot-payload']],
    ['onConflict().merge() with slot column', `await db('scheduled_services').insert(row).onConflict('id').merge({ window_start: '09:00' });`, ['direct-slot-update']],
    ['argumentless onConflict().merge() inspects insert payload', `await db('scheduled_services').insert({ id, scheduled_date: '2026-12-20' }).onConflict('id').merge();`, ['direct-slot-update']],
    ['argumentless onConflict().merge() array insert inspects rows', `await db('scheduled_services').insert([{ id: 1, status: 'confirmed' }, { id: 2, window_start: '09:00' }]).onConflict('id').merge();`, ['direct-slot-update']],
    ['query-preserving helper wrapper followed to scheduled_services', `await applyTrackLifecycleCas(trx('scheduled_services').where({ id }), row).update(patch);`, ['dynamic-slot-payload']],
    ['local query-builder variable followed to scheduled_services', `const q = db('scheduled_services').where({ id }); await q.update({ scheduled_date: '2026-12-20' });`, ['direct-slot-update']],
    ['dynamic variable payload flagged', `await db('scheduled_services').where({ id }).update(patch);`, ['dynamic-slot-payload']],
    ['spread payload flagged', `await db('scheduled_services').where({ id }).update({ status: 'confirmed', ...extra });`, ['dynamic-slot-payload']],
    ['computed key payload flagged', `await db('scheduled_services').where({ id }).update({ [col]: val });`, ['dynamic-slot-payload']],
    ['raw SQL UPDATE scheduled_services SET scheduled_date', `await db.raw("UPDATE scheduled_services SET scheduled_date = ? WHERE id = ?", [d, id]);`, ['raw-sql-slot-update']],
    ['aliased raw SQL UPDATE scheduled_services AS s SET scheduled_date', `await db.raw("UPDATE scheduled_services AS s SET scheduled_date = ? WHERE s.id = ?", [d, id]);`, ['raw-sql-slot-update']],
    ['aliased raw SQL UPDATE scheduled_services s SET window_start', `await db.raw("UPDATE scheduled_services s SET window_start = ? WHERE s.id = ?", [w, id]);`, ['raw-sql-slot-update']],
    ['template SQL UPDATE scheduled_services SET window_start', 'await db.raw(`UPDATE public.scheduled_services SET window_start = ${x} WHERE id = 1`);', ['raw-sql-slot-update']],
    ['two updates on same line counted separately', `await db('scheduled_services').update({ scheduled_date: a }); await db('scheduled_services').update({ window_start: b });`, ['direct-slot-update', 'direct-slot-update']],
    ['canonical writer rebooker.js is NOT file-exempt', `await trx('scheduled_services').where({ id }).update({ scheduled_date: d });`, ['direct-slot-update']],
    ['unparseable syntax fails closed', `await db('scheduled_services').update({ scheduled_date: ;`, ['parse-error']],
  ])('flags %s', (_name, src, expected) => {
    expect(kinds(src, _name.includes('rebooker') ? 'server/services/rebooker.js' : 'server/services/example.js')).toEqual(expected);
  });

  test.each([
    ['literal non-slot update (status + route_order)', `await db('scheduled_services').where({ id }).update({ status: 'completed', route_order: 2, updated_at: new Date() });`, 'server/services/example.js'],
    ['literal non-slot update (notes + tech)', `await trx('scheduled_services').where({ id }).update({ technician_id: t, internal_notes: 'ok' });`, 'server/services/example.js'],
    ['argumentless merge() with literal non-slot insert allowed', `await db('scheduled_services').insert({ id, status: 'confirmed', internal_notes: 'ok' }).onConflict('id').merge();`, 'server/services/example.js'],
    ['different table with scheduled_date allowed', `await db('other_table').where({ id }).update({ scheduled_date: '2026-12-20' });`, 'server/services/example.js'],
    ['raw SQL UPDATE with slot column only in WHERE predicate allowed', `await db.raw("UPDATE scheduled_services SET status = ? WHERE scheduled_date = ? AND window_start = ?", ['confirmed', d, w]);`, 'server/services/example.js'],
    ['comment mentioning SQL ignored', `// UPDATE scheduled_services SET scheduled_date = '2026-12-20'\nconst ok = 1;`, 'server/services/example.js'],
    ['tests/scripts/migrations exempt', `await db('scheduled_services').update({ scheduled_date: '2026-12-20' });`, 'server/tests/foo.test.js'],
  ])('allows %s', (_name, src, rel) => {
    expect(kinds(src, rel)).toEqual([]);
  });

  test('enforces shrink-only baseline, rejects stale/invalid caps, and blocks git diff growth', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const baseline = {
        files: {
          'server/services/a.js': { 'direct-slot-update': 1 },
          'server/services/bad.js': { 'dynamic-slot-payload': 0 },
        },
      };
      const scanned = {};
      expect(reportDirectVisitMoveViolations('server/services/a.js', `await db('scheduled_services').update({ scheduled_date: d });`, baseline, scanned)).toBe(0);
      expect(reportDirectVisitMoveViolations('server/services/a.js', `await db('scheduled_services').update({ scheduled_date: d }); await db('scheduled_services').update({ window_start: w });`, baseline)).toBe(1);
      expect(reportDirectVisitMoveViolations('server/services/a.js', `await db('scheduled_services').update({ ;`, baseline)).toBe(1);
      expect(reportStaleDirectVisitMoveBaseline(baseline, {})).toBe(2);
    } finally {
      spy.mockRestore();
    }

    const growth = checkDirectVisitMoveBaselineGrowth(
      { files: { 'server/services/a.js': { 'direct-slot-update': 1 } } },
      { files: { 'server/services/a.js': { 'direct-slot-update': 2 }, 'server/services/b.js': { 'raw-sql-slot-update': 1 } } },
    );
    expect(growth).toHaveLength(2);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-move-fence-'));
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    const git = (...args) => execFileSync('git', args, { cwd: tmp, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      git('init', '-b', 'main');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      const basePath = path.join(tmp, DIRECT_MOVE_BASELINE_REL);
      fs.mkdirSync(path.dirname(basePath), { recursive: true });
      fs.writeFileSync(basePath, JSON.stringify({ files: { 'server/services/a.js': { 'direct-slot-update': 1 } } }) + '\n');
      git('add', '.');
      git('commit', '-m', 'base');
      git('checkout', '-b', 'feat/bump-direct-move');
      fs.writeFileSync(basePath, JSON.stringify({ files: { 'server/services/a.js': { 'direct-slot-update': 2 } } }) + '\n');
      git('add', '.');
      git('commit', '-m', 'bump');

      const res = runAiFenceChecks({ cwd: tmp, baseRef: 'main', headRef: 'HEAD', env: cleanEnv });
      expect(res.ok).toBe(false);
      expect(res.baselineErrors.some((e) => e.includes('directVisitMove[server/services/a.js.direct-slot-update]'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
