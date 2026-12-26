// The customer's page of a card report: what it prints, the staff edits on it, and the reports without cards.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
const mockSign = jest.fn(async (key, ttl) => `https://signed.example/${key}?ttl=${ttl}`);
jest.mock('../services/photos', () => ({ CUSTOMER_DWELL_TTL_SECONDS: 86400, getViewUrl: (...args) => mockSign(...args) }));

const { buildPublicLawnReport } = require('../routes/public-lawn-diagnostic')._test;
const { visitLine, withCardPhotos, recheckCards } = require('../services/lawn-cards/page');
const { asIfReleased, describeEdits, planDraft } = require('../services/assessment-staff-edits');

const SOD = { laid_on: '2026-11-11', days_since: 43, covers: 'whole', area: null, still_rooting: true, recorded: 'staff' };
const FINDINGS = [
  { id: 'f1', title: 'Tan patches in the sunny part', see: 'Tan patches show in the open middle.', could_be: 'New sod can brown in spots while it roots.', action_ids: ['check_roots', 'check_moisture', 'check_insects'], photos: [2, 0] },
  { id: 'f2', title: 'Small dark spots on one blade', see: 'One yellowing blade has small dark spots.', could_be: 'It could be a leaf fungus.', action_ids: ['check_blades', 'treat_disease'], photos: [1] },
];
const ALLOWED = ['check_roots', 'check_moisture', 'check_insects', 'check_blades', 'treat_weeds', 'treat_disease', 'feed'];
const row = ({ cards = {}, sod = SOD, edits = null } = {}) => ({
  id: 'diag-1',
  source: 'admin',
  created_at: '2026-12-24T18:00:00Z',
  overall_score: null,
  contact_snapshot: { first_name: 'Dana' },
  staff_edits: edits,
  report_contract: {
    customer_summary: 'Your sod is mostly green.',
    ...(sod ? { new_sod: sod } : {}),
    cards: { version: 1, assessed_on: '2026-12-24', grass: 'st_augustine', headline: 'your new sod is mostly green', intro: 'A few tan spots are worth a closer look.', findings: FINDINGS, allowed_action_ids: ALLOWED, allowed_tip_ids: ['sod_date', 'skip_weed_killer', 'sharp_blade'], tip_ids: ['sod_date', 'skip_weed_killer', 'made_up'], ...cards },
  },
});
const pageOf = (input) => buildPublicLawnReport(row(input)).cards;
const plan = (body, input) => planDraft({ type: 'lawn', row: row(input), body, buildPreview: buildPublicLawnReport });

test('first-visit lines are the code’s own words, and an unknown id prints nothing', () => {
  expect(visitLine(['check_roots', 'check_moisture', 'check_insects'])).toBe('We check whether the sod has rooted, how damp the soil is, and whether insects are feeding at the base of the grass.');
  expect(visitLine(['check_blades', 'treat_disease'])).toBe('We check the blades up close for disease and torn tips. We treat for disease only if we find it.');
  expect(visitLine(['free_resod', 'toString'])).toBeNull();
});

test('the sod timeline follows the program holds', () => {
  const { sod, tips } = pageOf();
  expect(sod.based_on).toBe('Based on sod laid about November 11. These dates move if that one is off.');
  expect(sod.steps.map(({ when, what }) => [when, what])).toEqual([
    ['Now', 'First visit'], ['Once it has rooted', 'Weed control can start'], ['October 2027', 'Weed prevention can start'],
  ]);
  expect(tips).toEqual(['Tell us the day the sod went down, if November 11 is not right.', 'Skip store-bought weed killer and weed-and-feed for now.']);
  const fresh = pageOf({ sod: { ...SOD, laid_on: '2026-12-14' } }).sod;
  expect(fresh.steps[0].note).toContain('No fertilizer on the new sod before January 13, 2027.');
  expect(fresh.steps[1].note).toContain('No sooner than January 13, 2027.');
  expect(pageOf({ sod: { ...SOD, rooted_on: '2026-12-20' } }).sod.steps[1].when).toBe('Now');
  expect(pageOf({ sod: null }).sod).toBeNull();
});

test('the page checks stored lines again: a finding that fails is left off', () => {
  const page = pageOf({ cards: { headline: 'your lawn for $55 a visit', findings: [{ ...FINDINGS[0], see: 'We guarantee it.' }, FINDINGS[1]] } });
  expect(page.headline).toBeNull();
  expect(page.findings.map(({ title }) => title)).toEqual([FINDINGS[1].title]);
});

test('a stored action the sod holds stop is not printed, whatever the report says', () => {
  const findings = [{ ...FINDINGS[1], action_ids: ['check_roots', 'treat_weeds', 'feed'] }];
  const visit = (laidOn) => pageOf({ sod: { ...SOD, laid_on: laidOn }, cards: { findings } }).findings[0].visit;
  expect(visit('2026-12-14')).toBe('We check whether the sod has rooted.');
  expect(pageOf({ sod: null, cards: { findings } }).findings[0].visit).toContain('We spot treat the weeds once we know what they are.');
});

test('a grass our program does not treat gets no weed date, and only what this lawn was offered is promised', () => {
  const findings = [{ ...FINDINGS[1], action_ids: ['check_blades', 'treat_weeds', 'treat_disease', 'feed'] }];
  const page = pageOf({ cards: { grass: 'bahia', findings, allowed_action_ids: ['check_blades', 'check_roots'] } });
  expect(pageOf({ cards: { findings, allowed_action_ids: undefined } }).findings[0].visit).toBeNull();
  expect(page.sod).toBeNull();
  expect(page.findings[0].visit).toBe('We check the blades up close for disease and torn tips.');
  expect(pageOf({ cards: { grass: null } }).sod).toBeNull();
  expect(pageOf({ cards: { grass: null }, sod: { ...SOD, laid_on: '2026-12-14' } }).sod.steps).toHaveLength(1);
});

test('stored cards of the wrong shape never read as a healthy lawn or break the page', () => {
  expect(pageOf({ cards: { findings: undefined } })).toBeUndefined();
  expect(pageOf({ cards: { headline: { a: 1 }, findings: [{ ...FINDINGS[1], action_ids: [['treat_weeds'], ['feed']] }] } })).toMatchObject({ headline: null, findings: [{ visit: null }] });
  expect(pageOf({ cards: { findings: [{ ...FINDINGS[0], action_ids: 'feed' }, { ...FINDINGS[1], photos: null }, null] } })).toMatchObject({ findings: [], healthy: false });
});

test('a tip this lawn was not offered is not printed, and a broken sod record drops the sod parts only', () => {
  expect(pageOf({ cards: { tip_ids: ['mow_high', 'sharp_blade'] } }).tips).toEqual(['Ask whoever mows to keep the blade sharp.']);
  expect(pageOf({ sod: {} })).toMatchObject({ sod: null, tips: ['Skip store-bought weed killer and weed-and-feed for now.'], findings: [{ id: 'card-1', title: FINDINGS[1].title }] });
});

test('only an assessment our staff created prints cards', () => {
  const cardsFrom = (source) => buildPublicLawnReport({ ...row(), source });
  expect(cardsFrom('visit').cards.findings.length).toBeGreaterThan(0);
  ['public_funnel', 'auto_triage', undefined].forEach((source) => {
    const plain = buildPublicLawnReport({ ...row(), source, report_contract: { ...row().report_contract, cards: undefined } });
    expect(cardsFrom(source)).toEqual(plain);
    expect(plain).not.toHaveProperty('cards');
  });
});

test('only a read that saw a healthy lawn says so', () => {
  expect(pageOf({ cards: { findings: [], healthy: true } }).healthy).toBe(true);
  expect(pageOf({ cards: { findings: [] } }).healthy).toBe(false);
  expect(pageOf({ cards: { findings: [{ ...FINDINGS[0], see: 'We guarantee it.' }], healthy: true } })).toMatchObject({ findings: [], healthy: false });
});

test('a stored id never reaches the customer', () => {
  expect(pageOf({ cards: { findings: [{ ...FINDINGS[1], id: 'gate code 4411' }] } }).findings[0].id).toBe('card-1');
});

test('the season line goes, and nothing internal is on the page', () => {
  const report = buildPublicLawnReport(row());
  expect(report.seasonal_context).toBeNull();
  expect(JSON.stringify(report.cards)).not.toMatch(/action_ids|st_augustine|check_|version/);
});

test('a report without cards is what it was', () => {
  const plain = row();
  delete plain.report_contract.cards;
  const report = buildPublicLawnReport(plain);
  expect(report).not.toHaveProperty('cards');
  expect(report.seasonal_context).toMatch(/^Winter in Southwest Florida/);
});

test('only this assessment’s shown photos are signed', async () => {
  const wheres = [];
  const query = { where: (w) => { wheres.push(w); return query; }, whereNotNull: () => query, select: async () => [0, 1, 2, 3].map((i) => ({ photo_index: i, s3_key: `k${i}` })) };
  const report = await withCardPhotos({ cards: { findings: [{ photos: [2, 0] }] } }, { diagnosticId: 'diag-1', knex: () => query });
  expect(wheres).toEqual([{ diagnostic_id: 'diag-1', customer_visible: true }]);
  expect(Object.keys(report.cards.photo_urls)).toEqual(['0', '2']);
  expect(await withCardPhotos({ findings: [] }, {})).toEqual({ findings: [] });
});

test('an estimate’s frozen cards are checked again by today’s rules', () => {
  const report = buildPublicLawnReport(row());
  expect(recheckCards(report, row().report_contract)).toEqual(report);
  const stale = { ...report, cards: { ...report.cards, intro: 'We will treat it.', findings: [{ ...report.cards.findings[0], see: 'We guarantee it.' }, report.cards.findings[1]] } };
  expect(recheckCards(stale, row().report_contract).cards).toMatchObject({ intro: null, findings: [report.cards.findings[1]] });
});

describe('staff edits', () => {
  test('a reworded and a hidden card reach the page only once released', () => {
    const { draft } = plan({ headline: 'your sod is settling in', hidden_cards: ['f2'], cards: { f1: { title: 'Tan spots out front' } } });
    expect(draft).toEqual({ headline: 'your sod is settling in', hidden_cards: ['f2'], cards: { f1: { title: 'Tan spots out front' } } });
    const edited = row({ edits: { draft } });
    expect(buildPublicLawnReport(edited).cards.findings).toHaveLength(2);
    expect(describeEdits('lawn', edited)).toMatchObject({ kind: 'cards', unreleased: true, cards: [{ id: 'f1', title: 'Tan spots out front', hidden: false }, { id: 'f2', hidden: true }] });
    const sent = buildPublicLawnReport(asIfReleased(edited)).cards;
    expect(sent.headline).toBe('your sod is settling in');
    expect(sent.findings.map(({ title }) => title)).toEqual(['Tan spots out front']);
  });

  test('a broken stored card is left out of the editor, never an error', () => {
    const broken = (findings) => row({ cards: { findings } });
    expect(describeEdits('lawn', broken([null, 'x', { ...FINDINGS[0], id: undefined }, { ...FINDINGS[0], see: undefined }, { ...FINDINGS[0], could_be: 5 }, FINDINGS[1]])).cards.map(({ id }) => id)).toEqual(['f2']);
    expect(describeEdits('lawn', broken(undefined)).cards).toEqual([]);
    expect(plan({ cards: { f2: { title: 'Dark spots on a blade' } } }, { cards: { findings: [null, FINDINGS[1]] } }).error).toBeUndefined();
  });

  test('staff words pass the same checks, and hiding every card is refused', () => {
    expect(plan({ cards: { f1: { see: 'We will spray it for $20.' } } }).error).toMatch(/^Reword “What we see” on card 1:/);
    expect(plan({ cards: { f2: { could_be: 'This is large patch.' } } }).error).toMatch(/possibility/);
    expect(plan({ hidden_cards: ['f1', 'f2'] }).error).toMatch(/leaves nothing to report/);
    expect(plan({ hidden_cards: ['f9'] }).error).toMatch(/no longer on this assessment/);
    expect(plan({})).toEqual({ draft: null });
  });
});
