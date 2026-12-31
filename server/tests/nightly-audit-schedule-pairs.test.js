'use strict';

/** The nightly audit lists shared hours and homes split over two days (owner 2026-12-30, ask 153). Synthetic names only. */
const { _private } = require('../services/auto-dispatch/nightly-audit-email');
const { loadSharedHours, loadSplitDays, findSplitDays } = require('../services/auto-dispatch/schedule-pairs-audit');

const TODAY = '2026-12-30';
const compose = (over = {}) => _private.composeNightlyAuditEmail({
  todayEt: TODAY, run: { status: 'completed', total_evaluated: 50, total_skipped: 0, total_failed: 0 },
  moves: [], repackMoves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [], ...over,
});

// A conn whose reads return the given table's rows, newest or oldest first as asked.
const connOf = (tables) => Object.assign((table) => {
  let rows = tables[table.split(' ')[0]] || [];
  const q = { select: async () => { if (rows instanceof Error) throw rows; return rows; } };
  for (const m of ['where', 'whereIn', 'whereNotNull', 'joinRaw']) q[m] = () => q;
  q.orderBy = (col, dir) => { if (Array.isArray(rows)) rows = [...rows].sort((a, b) => (new Date(a[col]) - new Date(b[col])) * (dir === 'desc' ? -1 : 1)); return q; };
  return q;
}, { raw: (sql) => sql });

describe('two or more customers in one hour', () => {
  const visit = (id, over = {}) => ({
    id, customer_id: `c-${id}`, customer_name: `Sample ${id}`, service_type: 'Quarterly Pest Control Service', technician_id: 't1', tech: 'Sam',
    scheduled_date: '2027-01-12', window_start: '13:00:00', created_at: '2026-07-09T12:00:00Z', ...over,
  });
  const move = (id, by, at, over = {}) => ({
    scheduled_service_id: id, initiated_by: by, reason_code: by, created_at: at,
    original_date: '2027-01-10', new_date: '2027-01-12', original_window: '09:00-10:00', new_window: '13:00-14:00', ...over,
  });
  const emailFor = async (visits, tables = {}) => compose({ sharedHours: await loadSharedHours(connOf(tables), visits, TODAY) });
  const HEADING = 'Two or More Customers in One Hour, Next 30 Days';
  const pair = [visit('A'), visit('B')];
  const after = '2026-12-28T09:10:00Z';

  test('an office pair is one information line that says who placed each visit', async () => {
    const email = await emailFor(pair, { reschedule_log: [move('B', 'admin', after)] });
    expect(email.text).toContain(`${HEADING} (1):\n- Tue Jan 12, 1 PM (Sam): Sample A, Quarterly Pest Control Service (no record); `
      + 'Sample B, Quarterly Pest Control Service (office, Mon Dec 28).');
    expect(email.html).toContain(`<h3>${HEADING} (1)</h3>`);
    expect(email.issues).toEqual([]);
  });

  test('a night tool that put a visit into a taken hour after the rule is a high issue', async () => {
    for (const by of ['auto_dispatch', 'day_replan']) {
      const email = await emailFor(pair, { reschedule_log: [move('B', by, after)] });
      expect(email.issues).toEqual([expect.objectContaining({ type: 'night_shared_hour', severity: 'high', date: '2027-01-12' })]);
      expect(email.issues[0].text).toContain('A night tool put Sample B into an hour that already had another customer');
      expect(email.text).toContain('(night tool, Mon Dec 28)');
    }
  });

  test('a night move before the rule, or one the office joined later, is only information', async () => {
    const before = await emailFor(pair, { reschedule_log: [move('B', 'auto_dispatch', '2026-12-24T13:25:59Z')] });
    const joined = await emailFor(pair, { reschedule_log: [move('B', 'auto_dispatch', after), move('A', 'admin', '2026-12-29T15:00:00Z')] });
    for (const email of [before, joined]) {
      expect(email.issues).toEqual([]);
      expect(email.text).toContain(`${HEADING} (1)`);
    }
  });

  test('the newest placement counts: a technician pick, an unlogged edit and a customer or technician move, and a longer visit', async () => {
    const night = move('B', 'auto_dispatch', after);
    const later = '2026-12-29T15:00:00Z';
    const says = async (tables) => (await emailFor(pair, tables)).text;
    expect(await says({ reschedule_log: [night], audit_log: [{ resource_id: 'B', created_at: later }] })).toContain('(office, Tue Dec 29)');
    expect(await says({ reschedule_log: [{ ...night, new_window: '10:00-11:00' }] })).toContain('Service (office).');
    expect(await says({ reschedule_log: [night], auto_dispatch_audit_logs: [{ scheduled_service_id: 'B', new_technician_id: 't2', created_at: after }] })).toContain('Service (office).');
    expect(await says({ reschedule_log: [move('B', 'customer_self_serve', later), night] })).toContain('(customer, Tue Dec 29)');
    expect(await says({ reschedule_log: [night], scheduled_services: [{ id: 'B', date_exception: true, date_exception_at: later, date_exception_source: 'customer' }] }))
      .toContain('(customer, Tue Dec 29)');
    const longer = move('B', 'admin', later, { original_date: '2027-01-12', original_window: '13:00-14:00', new_window: '13:00-14:30' });
    expect(await says({ reschedule_log: [night, longer] })).toContain('(saved by a person, Tue Dec 29)');
    expect(await says({ reschedule_log: [move('B', 'tech', later)] })).toContain('(technician, Tue Dec 29)');
    expect(await says({ reschedule_log: [move('B', 'system', later)] })).toContain('(another change, Tue Dec 29)');
  });

  test('an office edit with no log row after the night move is not the night tool\'s fault', async () => {
    const night = move('B', 'auto_dispatch', after);
    const edited = await emailFor(pair, { reschedule_log: [night], scheduled_services: [{ id: 'A', customer_asked_time_at: '2026-12-29T15:00:00Z' }] });
    expect(edited.text).toContain('Sample A, Quarterly Pest Control Service (saved by a person, Tue Dec 29)');
    // A left the slot of its last logged move at an unknown time: an older technician pick does not date it.
    const moved = await emailFor(pair, {
      reschedule_log: [night, move('A', 'admin', '2026-12-01T15:00:00Z', { new_window: '10:00-11:00' })], audit_log: [{ resource_id: 'A', created_at: '2026-12-02T15:00:00Z' }],
    });
    expect(moved.text).toContain('Sample A, Quarterly Pest Control Service (office);');
    for (const email of [edited, moved]) expect(email.issues).toEqual([]);
    // The night move's own visit, saved again by a person since.
    const away = await emailFor(pair, { reschedule_log: [night], scheduled_services: [{ id: 'B', customer_asked_time_at: '2026-12-29T15:00:00Z' }] });
    expect(away.text).toContain('Sample B, Quarterly Pest Control Service (saved by a person, Tue Dec 29)');
    expect(away.issues).toEqual([]);
    // The same edit, then a longer visit.
    const longer = move('A', 'admin', '2026-12-29T18:00:00Z', { original_date: '2027-01-12', original_window: '13:00-14:00', new_window: '13:00-14:30' });
    expect((await emailFor(pair, { reschedule_log: [night, longer], scheduled_services: [{ id: 'A', customer_asked_time_at: '2026-12-29T15:00:00Z' }] })).issues).toEqual([]);
    // The office edit came first: the night tool put B into a taken hour.
    const first = await emailFor(pair, {
      reschedule_log: [night, move('A', 'admin', '2026-12-01T15:00:00Z', { new_window: '10:00-11:00' })],
      scheduled_services: [{ id: 'A', customer_asked_time_at: '2026-12-27T15:00:00Z' }],
    });
    expect(first.issues).toEqual([expect.objectContaining({ type: 'night_shared_hour' })]);
  });

  test('a later visit of a plan the office moved is dated by that plan move', async () => {
    const slot = (date, hour) => ({ scheduled_date: date, window_start: `${hour}:00:00`, window_end: `${Number(hour) + 1}:00:00` });
    const series = (at) => [{ created_at: at, initiated_by: 'admin', reason_code: 'admin', visit: { id: 'A', before: slot('2027-01-05', '10'), after: slot('2027-01-12', '13') } }];
    const night = move('B', 'auto_dispatch', after);
    const joined = await emailFor(pair, { reschedule_log: [night], series_moves: series('2026-12-29T15:00:00Z') });
    expect(joined.text).toContain('Sample A, Quarterly Pest Control Service (office, Tue Dec 29)');
    expect(joined.issues).toEqual([]);
    expect((await emailFor(pair, { reschedule_log: [night], series_moves: series('2026-12-27T15:00:00Z') })).issues).toHaveLength(1);
    // A plan move that left the visit where it was placed nothing.
    const [kept] = series('2026-12-29T15:00:00Z');
    kept.visit.before = kept.visit.after;
    expect((await emailFor(pair, { reschedule_log: [night], series_moves: [kept] })).issues).toHaveLength(1);
  });

  test('one customer, two technicians, two hours or a past day is not a pair', async () => {
    const others = [{ customer_id: 'c-A' }, { technician_id: 't2' }, { technician_id: null }, { window_start: '14:00' }, { scheduled_date: '2027-01-13' }];
    for (const over of others) expect((await emailFor([visit('A'), visit('B', over)])).text).not.toContain(HEADING);
    const past = pair.map((v) => ({ ...v, scheduled_date: '2026-12-29' }));
    expect((await emailFor(past)).text).not.toContain(HEADING);
  });

  test('a history that cannot be read says so and never fails the audit', async () => {
    const email = await emailFor(pair, { reschedule_log: new Error('down') });
    expect(email.text).toContain('Sample A, Quarterly Pest Control Service (who placed it could not be read)');
    expect(email.issues).toEqual([]);
  });
});

describe('one home on two days', () => {
  const visit = (id, date, over = {}) => ({
    id, customer_id: 'c1', property_id: 'p1', customer_name: 'Sample Theta', customer_city: 'Parrish', scheduled_date: date,
    service_type: 'Quarterly Pest Control Service', recurring_parent_id: `plan-${id}`, ...over,
  });
  const lawn = (id, date, over = {}) => visit(id, date, { service_type: 'Monthly Lawn Care Service', ...over });
  const pest = visit('a', '2027-01-03');
  const HEADING = 'Same Home on Two Days, Next 45 Days';

  test('names, services, dates and days apart, closest first', () => {
    const splitDays = findSplitDays([pest, lawn('b', '2027-01-14'), visit('x', '2027-01-20', { customer_id: 'c2', property_id: 'p2', customer_name: 'Sample Iota' }),
      lawn('y', '2027-01-21', { customer_id: 'c2', property_id: 'p2', customer_name: 'Sample Iota' })]);
    const email = compose({ splitDays });
    expect(email.text).toContain(`${HEADING} (2):\n`
      + '- Sample Iota (Parrish): Quarterly Pest Control Service on Wed Jan 20 and Monthly Lawn Care Service on Thu Jan 21, 1 day apart.\n'
      + '- Sample Theta (Parrish): Quarterly Pest Control Service on Sun Jan 3 and Monthly Lawn Care Service on Thu Jan 14, 11 days apart.');
    expect(email.html).toContain(`<h3>${HEADING} (2)</h3>`);
    expect(email.issues).toEqual([]);
  });

  test('1 to 14 days apart, at one home', () => {
    expect(findSplitDays([pest, lawn('b', '2027-01-17')])).toHaveLength(1);
    for (const other of [lawn('b', '2027-01-03'), lawn('b', '2027-01-18'), lawn('b', '2027-01-05', { property_id: 'p2' }), lawn('b', '2027-01-05', { customer_id: 'c2' })]) {
      expect(findSplitDays([pest, other])).toEqual([]);
    }
  });

  test('a partial address that fits two homes is paired with neither, in any order', () => {
    const at = (id, date, unit, zip, over) => visit(id, date, { property_id: null, service_address_line1: '100 Sample Way', service_address_line2: unit, service_address_city: 'Parrish', service_address_zip: zip, ...over });
    const [north, south] = [at('a', '2027-01-03', '', '34219'), at('b', '2027-01-05', '', '34202')];
    const partial = at('c', '2027-01-10', '', null, { service_type: 'Monthly Lawn Care Service' });
    expect(findSplitDays([north, partial])).toHaveLength(1);
    for (const order of [[north, south, partial], [south, partial, north], [partial, north, south]]) expect(findSplitDays(order)).toEqual([]);
  });

  test('visits that must be apart are left out', () => {
    const apart = [
      { source_action: 'package_followup_auto' }, { followup_source_service_id: 'zz', service_key_snapshot: 'flea_tick' }, { followup_included: true },
      { followup_source_service_id: 'a' }, { is_callback: true }, { service_type: 'Pest Control Re-Service' }, { recurring_parent_id: 'plan-a' },
    ];
    for (const over of apart) expect(findSplitDays([pest, lawn('b', '2027-01-10', over)])).toEqual([]);
    const mosquito = { service_type: 'Monthly Mosquito Control' };
    expect(findSplitDays([visit('a', '2027-01-03', mosquito), visit('b', '2027-01-10', mosquito)])).toEqual([]);
    expect(findSplitDays([pest, visit('b', '2027-01-10', mosquito)])).toHaveLength(1);
  });

  test('services of one day share a line, and a follow-up beside them is left out of it', () => {
    const [split, ...rest] = findSplitDays([pest, lawn('b', '2027-01-10'), visit('c', '2027-01-10', { service_type: 'Tree & Shrub Care' }), lawn('d', '2027-01-10', { is_callback: true })]);
    expect(rest).toEqual([]);
    expect(split.second.map((v) => v.id)).toEqual(['b', 'c']);
  });

  test('a long list is cut at 15 lines and still says the full count', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ customer_id: `c${i}`, property_id: `p${i}` }))
      .flatMap((o, i) => [visit(`a${i}`, '2027-01-03', o), lawn(`b${i}`, '2027-01-05', o)]);
    const { text } = compose({ splitDays: findSplitDays(many) });
    expect(text).toContain(`${HEADING} (20, closest 15 shown):`);
    expect(text.match(/2 days apart\./g)).toHaveLength(15);
  });

  test('a failed read says so; empty lists add nothing', async () => {
    const failed = await loadSplitDays({ raw: async () => { throw new Error('down'); } }, new Date('2026-12-30T10:00:00Z'));
    expect(failed).toBeNull();
    expect(compose({ splitDays: failed }).text).toContain(`${HEADING}:\n- The schedule could not be read.`);
    expect(compose({ sharedHours: [], splitDays: [] })).toMatchObject({ text: compose().text, html: compose().html });
    expect(compose().text).not.toMatch(/One Hour|Two Days/);
  });
});

describe('the move check says why it was unsure', () => {
  const hold = (proofreader) => ({
    scheduled_service_id: 's1', customer_id: 'c1', first_name: 'Sample', last_name: 'Kappa', reason_code: 'PROOFREADER_UNSURE',
    old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-14', constraints_checked: { proofreader },
  });
  const textOf = (proofreader) => compose({ proofreaderHolds: [hold(proofreader)] }).issues[0].text;

  test('the saved reason follows the entry; an older row without one reads as before', () => {
    expect(textOf({ why: 'model_unsure', entry_id: 'E27', reason: 'The customer may be away that week.' }))
      .toBe('Proofreader held (unsure) Sample Kappa (2027-01-12): model_unsure (entry E27). The customer may be away that week.');
    expect(textOf({ why: 'kept_unsure', entry_id: 'E27' })).toBe('Proofreader held (unsure) Sample Kappa (2027-01-12): kept_unsure (entry E27).');
  });
});
