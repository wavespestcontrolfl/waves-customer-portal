// No protocol = no chemical plan (owner pick D18, protocols page 2026-11-25): a service with no card shows "inspection only, no
// product" and prefills nothing. Before, a name no rule claimed got the general pest card (and its products), "Wildlife Trapping"
// got the pest program's old rodent bait card, and a bare "Barrier Treatment" its old mosquito card. The Waves Assessment has its
// own card (owner pick D13): a walk of the property with no product. Protocols audit 2026-11-26, item 13.
// Real handlers and the real protocols.json; synthetic visit rows.
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireAdmin: jest.fn(), requireTechOrAdmin: jest.fn(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const protocols = require('../config/protocols.json');
const { MATCH_RULES, matchServiceProtocol, followupVisitMatch } = require('../services/protocol-matcher');
const { parseProtocolLines } = require('../services/waveguard-plan-engine');
const { resolveCompletionDefaultProductNames } = require('../services/completion-product-defaults');
const jobCard = require('../services/job-card');
const adminProtocolsRouter = require('../routes/admin-protocols');

const { _internals: { buildCompletionActions } } = adminProtocolsRouter;
const routeHandler = (path) => adminProtocolsRouter.stack.find((layer) => layer.route?.path === path && layer.route.methods.get).route.stack[0].handle;
const match = (name, serviceKey = null) => {
  const result = matchServiceProtocol(protocols, name, { serviceKey });
  return [result.programKey, result.matchedVisit?.visit ?? null, result.reason, result.matched];
};
const NO_CARD = [null, null, 'no_protocol', false];
const NOTE = 'Inspection only, no product: this service has no protocol card.';

function readQuery(rows) {
  const query = {};
  for (const method of ['where', 'orWhereNull', 'whereIn', 'whereNotIn', 'join', 'leftJoin', 'select', 'orderByRaw', 'orderBy']) query[method] = jest.fn(() => query);
  query.first = jest.fn(async () => rows[0] || null);
  query.then = (onFulfilled, onRejected) => Promise.resolve(rows).then(onFulfilled, onRejected);
  query.catch = (onRejected) => Promise.resolve(rows).catch(onRejected);
  return query;
}
async function call(path, query) {
  const res = { json: jest.fn(), status: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await routeHandler(path)({ query }, res, next);
  expect(next).not.toHaveBeenCalled();
  return { status: res.status.mock.calls[0]?.[0] || 200, body: JSON.parse(JSON.stringify(res.json.mock.calls[0][0])) };
}

const VISIT = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
// The booked visit the routes read: its catalog key.
function bookedAs(serviceKey) {
  db.mockImplementation((table) => {
    if (table === 'products_catalog') return readQuery([{ id: 'tau', name: 'Taurus SC', aliases: [] }]);
    if (table === 'scheduled_services') return readQuery([{ id: VISIT, service_key: serviceKey, followup_source_service_id: null }]);
    if (table === 'product_aliases') return readQuery([]);
    throw new Error(`Unexpected table: ${table}`);
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  db.raw = jest.fn((sql) => sql);
  db.mockImplementation((table) => {
    if (table === 'products_catalog') return readQuery([{ id: 'tau', name: 'Taurus SC', aliases: [] }]);
    if (table === 'product_aliases' || table === 'scheduled_services') return readQuery([]);
    throw new Error(`Unexpected table: ${table}`);
  });
});

describe('the matcher: a service no rule claims has no card', () => {
  // Each active catalog service that still has no card (D18) keeps no_protocol.
  test.each([
    ['WaveGuard Initial Setup Service', 'waveguard_initial_setup'],
    ['WaveGuard Membership', 'waveguard_membership'],
    ['One-Time Service', null],
  ])('%s gets no card', (name, key) => {
    expect(match(name, key)).toEqual(NO_CARD);
    expect(matchServiceProtocol(protocols, name, { serviceKey: key }).program).toBeNull();
  });

  test('mud dauber, web sweep, wildlife refer-out, and bird box now route to their own steps-only cards (zero products)', () => {
    expect(match('Mud Dauber Nest Removal Service', 'mud_dauber_removal')).toEqual(['field_nonchemical', 1, 'mud_dauber_removal', true]);
    expect(match('Web Sweep', 'area_addon_web_sweep')).toEqual(['field_nonchemical', 2, 'area_addon_web_sweep', true]);
    expect(match('Wildlife Trapping Service', 'wildlife_trapping')).toEqual(['field_nonchemical', 3, 'wildlife_trapping', true]);
    expect(match('Wildlife Trapping')).toEqual(['field_nonchemical', 3, 'wildlife_trapping', true]);
    expect(match('Roof-Entry Cover / Bird Box Service', 'rodent_bird_box')).toEqual(['rodent', 10, 'rodent_bird_box', true]);
    // Bare "Barrier Treatment" still has no mosquito card; named mosquito/rodent jobs keep their programs.
    expect(match('Barrier Treatment')).toEqual(NO_CARD);
    expect(match('Mosquito Barrier Treatment')).toEqual(['mosquito', 1, 'mosquito_barrier', true]);
    expect(match('Rodent Trapping Service', 'rodent_trapping').slice(0, 1)).toEqual(['rodent']);
  });

  test('the pest program holds no copy of another program\'s card, and every rule points at a card that exists', () => {
    expect(protocols.pest.visits.map((visit) => visit.visit)).toEqual([1, 3, 4, 5, 7, 8]);
    expect(MATCH_RULES.filter((rule) => rule.programKey === 'pest').map((rule) => rule.reason)).toEqual(['fire_ant_service', 'ant_service', 'tick_service', 'reservice_spiders', 'reservice_ants', 'general_pest']);
    for (const rule of MATCH_RULES) {
      expect([rule.reason, (protocols[rule.programKey]?.visits || []).some((visit) => Number(visit.visit) === Number(rule.visit))]).toEqual([rule.reason, true]);
    }
  });

  test('a service a pest rule claims keeps its card, by key or by name', () => {
    expect(match('Quarterly Pest Control Service', 'pest_general_quarterly')).toEqual(['pest', 1, 'general_pest', true]);
    expect(match('Anything At All', 'pest_general_quarterly')).toEqual(['pest', 1, 'general_pest', true]);
    expect(match('Pest Control Re-Service')).toEqual(['pest', 1, 'general_pest', true]);
    expect(match('Ant Treatment')).toEqual(['pest', 3, 'ant_service', true]);
    expect(match('Tick Control Service')).toEqual(['pest', 4, 'tick_service', true]);
  });

  // The close-out reads these keys as regular pest work (the house mix): the card must not go when the name says nothing.
  test.each(['pest_general_quarterly', 'pest_general_monthly', 'pest_general_bimonthly', 'pest_general_semiannual', 'one_time_pest_control', 'pest_re_service', 'pest_initial_cleanout'])(
    'a booking named "Re-Service" with the general pest key %s keeps the general pest card', (key) => {
      expect(match('Re-Service', key)).toEqual(['pest', 1, 'general_pest', true]);
    },
  );

  // The close-out seeds the house mix on these names (client lib/pest-default-mix.js): the matcher must call them general pest too.
  test.each(['Re-Service', 'Reservice', 'Callback', 'Semi-Annual Service', 'Semiannual Service', 'Recurring Service'])('a bare "%s" is a general pest visit', (name) => {
    expect(match(name)).toEqual(['pest', 1, 'general_pest', true]);
  });

  test('another line\'s re-service keeps its own program, and a name that says nothing under an unclaimed key has no card', () => {
    expect(match('Lawn Care Re-Service', 'lawn_re_service').slice(0, 1)).toEqual(['lawn']);
    expect(match('Termite Re-Service').slice(0, 1)).toEqual(['termite']);
    expect(match('Mosquito Callback').slice(0, 1)).toEqual(['mosquito']);
    expect(match('Service Visit', 'waveguard_initial_setup')).toEqual(NO_CARD);
    // The bare-name words count only with no catalog key: a keyed service no rule claims keeps no card.
    expect(match('Beetle Trapping Re-Service', 'unclaimed_service')).toEqual(NO_CARD);
    // With no key, the WHOLE name must be the bare word: a longer name keeps no card.
    expect(match('Beetle Trapping Re-Service')).toEqual(NO_CARD);
    expect(match('WaveGuard Setup Callback')).toEqual(NO_CARD);
    expect(match('Re-Service Visit')).toEqual(['pest', 1, 'general_pest', true]);
    expect(match('Re-Service', 'waveguard_initial_setup')).toEqual(NO_CARD);
    expect(match('Callback', 'waveguard_membership')).toEqual(NO_CARD);
    // A general pest key keeps the card under these names.
    expect(match('Re-Service', 'pest_re_service')).toEqual(['pest', 1, 'general_pest', true]);
    expect(match('Service Visit')).toEqual(NO_CARD);
  });

  test('another program\'s own default card is unchanged: only the pest catch-all had no meaning', () => {
    // A lawn name with no rule still reads as the lawn program (its plan engine owns the visit).
    expect(match('Lawn Assessment').slice(0, 1)).toEqual(['lawn']);
    expect(match('Termite Something').slice(0, 1)).toEqual(['termite']);
  });

  test('a follow-up of a service with no card has no card either', () => {
    expect(followupVisitMatch(matchServiceProtocol(protocols, 'WaveGuard Initial Setup Service', { serviceKey: 'waveguard_initial_setup' }), true)).toMatchObject({ program: null, matchedVisit: null, reason: 'no_protocol' });
  });
});

describe('the Waves Assessment card', () => {
  const visit = protocols.assessment.visits[0];

  test('the catalog key (lawn_inspection since the rename) reaches it, whatever the visit is named', () => {
    expect(match('Waves Assessment', 'lawn_inspection')).toEqual(['assessment', 1, 'waves_assessment', true]);
    expect(match('Lawn Inspection', 'lawn_inspection')).toEqual(['assessment', 1, 'waves_assessment', true]);
    // Every booked assessment carries the key (production read 2026-11-26). A row with no key has no card: inspection only.
    expect(match('Waves Assessment')).toEqual(NO_CARD);
  });

  test('no line of the card is a product or records a treatment', () => {
    const lines = [...parseProtocolLines(visit.primary, 'base'), ...parseProtocolLines(visit.secondary, 'conditional')];
    const actions = buildCompletionActions({ lines, products: [{ id: 'tau', name: 'Taurus SC', active: true }], programKey: 'assessment', visit });
    expect(actions.length).toBeGreaterThan(8);
    expect(actions.filter((action) => action.treatmentApplied || action.product)).toEqual([]);
    expect(visit.completionDefaultProducts).toBeUndefined();
    // Every line declares it, the title too.
    const declared = Object.keys(visit.lineMeta);
    expect([...visit.primary.split('\n'), ...visit.secondary.split('\n')].filter((line) => !declared.includes(line))).toEqual([]);
    expect(Object.values(visit.lineMeta).every((meta) => meta.treatmentApplied === false)).toBe(true);
  });

  test('the card states the owner\'s rules: the price is the estimate\'s, and a sale is treated on the sold service\'s own visit', () => {
    const text = `${visit.primary}\n${visit.secondary}\n${protocols.assessment.notes.join('\n')}`;
    expect(text).toMatch(/Never write or say a price not on the estimate/);
    expect(text).toMatch(/book the sold service on this visit, then treat from that service's card/);
    expect(text).toMatch(/No product is applied or logged on an assessment/);
    // No amount in mL anywhere (owner rule 2026-09-27), and no fixed re-entry claim.
    expect(text).not.toMatch(/\bmL\b|re-?entry/i);
  });

  test('the close-out seeds no product for it', () => {
    const resolved = resolveCompletionDefaultProductNames({ protocols, serviceType: 'Waves Assessment', serviceKey: 'lawn_inspection' });
    expect(resolved).toMatchObject({ programKey: 'assessment', source: 'none', entries: [] });
  });

  test('the job card shows its steps with no product line', async () => {
    const out = await jobCard.resolveVisitLines({
      facts: { isLawn: false, serviceType: 'Waves Assessment', serviceCategory: 'inspection', serviceKey: 'lawn_inspection', scheduledDate: '2026-11-27', addons: [] },
      protocols, catalog: [{ id: 'tau', name: 'Taurus SC' }], dbh: () => ({}),
    });
    expect(out.lines).toEqual([]);
    expect(out.note).toBe('Assessment: steps only, no products on this card');
    expect(out.visit.visit).toBe(1);
    expect(out.procedure.name).toBe('Waves Assessment Protocol');
    expect(out.procedure.steps[0]).toMatch(/^Waves Assessment/);
    // Any other inspection keeps its no-protocol note.
    const other = await jobCard.resolveVisitLines({
      facts: { isLawn: false, serviceType: 'Pest Inspection Service', serviceCategory: 'inspection', serviceKey: 'pest_inspection', scheduledDate: '2026-11-27', addons: [] },
      protocols, catalog: [], dbh: () => ({}),
    });
    expect([other.lines, other.note, other.procedure]).toEqual([[], 'No treatment protocol for this service (inspection)', undefined]);
  });
});

describe('a pest control row no rule claims has no card on the job card either', () => {
  const lines = (serviceType, serviceCategory, serviceKey = null) => jobCard.resolveVisitLines({
    facts: { isLawn: false, serviceType, serviceCategory, serviceKey, scheduledDate: '2026-11-27', addons: [] }, protocols, catalog: [{ id: 'tau', name: 'Taurus SC' }], dbh: () => ({}),
  });

  test('the category does not hand it the general pest card', async () => {
    const out = await lines('Barrier Treatment', 'pest_control');
    expect([out.visit, out.lines, out.note]).toEqual([null, [], 'No treatment protocol for this service (pest_control)']);
  });

  test('a pest control row a rule claims keeps its card, and another category keeps its own default', async () => {
    expect((await lines('Quarterly Pest Control Service', 'pest_control', 'pest_general_quarterly')).visit?.visit).toBe(1);
    expect((await lines('Re-Service', 'pest_control', 'one_time_pest_control')).visit?.visit).toBe(1);
    // A rodent row whose name says nothing keeps the rodent program (its category), as before.
    expect((await lines('Station Service', 'rodent', 'rodent_bait_quarterly')).note).not.toBe('No treatment protocol for this service (rodent)');
  });
});

describe('a service with no card on the schedule panel and the close-out', () => {
  test('/match answers with no program and the note, not a failed read', async () => {
    const { status, body } = await call('/match', { serviceType: 'WaveGuard Initial Setup Service' });
    expect(status).toBe(200);
    expect(body).toEqual({ serviceType: 'WaveGuard Initial Setup Service', programKey: null, program: null, matchedVisit: null, matched: false, reason: 'no_protocol', note: NOTE });
  });

  test('/completion-actions answers with no action and the note', async () => {
    const { status, body } = await call('/completion-actions', { serviceType: 'WaveGuard Initial Setup Service' });
    expect(status).toBe(200);
    expect(body).toEqual({ serviceType: 'WaveGuard Initial Setup Service', programKey: null, programName: null, visit: null, actions: [], noProtocol: true, note: NOTE });
  });

  test('the newly covered steps-only cards (mud dauber, web sweep, wildlife refer-out, bird box, sanitation, dead animal) emit steps with zero treatmentApplied or prefilled products', async () => {
    for (const [serviceType, serviceKey, programKey, visitNum] of [
      ['Mud Dauber Nest Removal Service', 'mud_dauber_removal', 'field_nonchemical', 1],
      ['Web Sweep', 'area_addon_web_sweep', 'field_nonchemical', 2],
      ['Wildlife Trapping Service', 'wildlife_trapping', 'field_nonchemical', 3],
      ['Rodent Sanitation Service — Heavy', 'rodent_sanitation_heavy', 'rodent', 8],
      ['Dead Rodent Removal & Odor Treatment', 'rodent_dead_animal_removal', 'rodent', 9],
      ['Dead Rodent Removal', 'rodent_dead_animal_removal', 'rodent', 9],
      ['Roof-Entry Cover / Bird Box Service', 'rodent_bird_box', 'rodent', 10],
      ['Rodent Trapping, Exclusion & Sanitation Service', 'rodent_trapping_exclusion_sanitation', 'rodent', 11],
    ]) {
      bookedAs(serviceKey);
      const { status, body } = await call('/completion-actions', { serviceType, visitId: VISIT });
      expect(status).toBe(200);
      expect(body).toMatchObject({ programKey, visit: { visit: visitNum } });
      expect(body.actions.length).toBeGreaterThanOrEqual(4);
      expect(body.actions.some((a) => a.treatmentApplied || a.product)).toBe(false);
      expect(resolveCompletionDefaultProductNames({ protocols, serviceType, serviceKey })).toMatchObject({ programKey, source: 'none', entries: [] });
    }
  });

  test('the Waves Assessment gets its card\'s steps as actions, none a treatment', async () => {
    bookedAs('lawn_inspection');
    const { status, body } = await call('/completion-actions', { serviceType: 'Waves Assessment', visitId: VISIT });
    expect(status).toBe(200);
    expect(body).toMatchObject({ programKey: 'assessment', programName: 'Waves Assessment Protocol', visit: { visit: 1 } });
    expect(body.noProtocol).toBeUndefined();
    expect(body.actions.length).toBeGreaterThan(8);
    expect(body.actions.some((action) => action.treatmentApplied || action.product)).toBe(false);
  });

  test('a booked assessment under a lawn name gets its own card, never the lawn month\'s applications', async () => {
    bookedAs('lawn_inspection');
    const { status, body } = await call('/completion-actions', { serviceType: 'Lawn Inspection', scheduledServiceId: VISIT, month: 'Nov' });
    expect(status).toBe(200);
    expect(body).toMatchObject({ programKey: 'assessment', programName: 'Waves Assessment Protocol' });
    expect(body.actions.some((action) => action.treatmentApplied || action.product)).toBe(false);
    // "Lawn Assessment" with the same key, by visitId (the non-lawn close-out's parameter), too.
    expect((await call('/completion-actions', { serviceType: 'Lawn Assessment Service', visitId: VISIT, month: 'Nov' })).body.programKey).toBe('assessment');
  });

  test('a booked assessment renamed to any lawn name ("Lawn Visit") still gets its card; a lawn visit with another key keeps the lawn applications', async () => {
    bookedAs('lawn_inspection');
    expect((await call('/completion-actions', { serviceType: 'Lawn Visit', scheduledServiceId: VISIT, month: 'Nov' })).body.programKey).toBe('assessment');
    bookedAs('lawn_care_recurring');
    expect((await call('/completion-actions', { serviceType: 'Lawn Inspection', scheduledServiceId: VISIT, month: 'Nov' })).body.programKey).toBe('lawn');
  });

  test('a failed key read on a lawn close-out fails the read, never a lawn application list', async () => {
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
      return readQuery([]);
    });
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();
    await routeHandler('/completion-actions')({ query: { serviceType: 'Lawn Inspection', scheduledServiceId: VISIT, month: 'Nov' } }, res, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'ECONNRESET' }));
    expect(res.json).not.toHaveBeenCalled();
  });

  test('the close-out seeds no product for a service with no card', () => {
    expect(resolveCompletionDefaultProductNames({ protocols, serviceType: 'WaveGuard Initial Setup Service', serviceKey: 'waveguard_initial_setup' }))
      .toMatchObject({ programKey: null, source: 'none', entries: [] });
  });
});

describe('protocol gaps fix (2026-12-03): unblocked inspections, split Member Termite vs Paid WDO, safety rules, billing notes, and mixRates', () => {
  const resolveCard = (facts) => jobCard.resolveVisitLines({
    facts: { isLawn: false, scheduledDate: '2026-12-03', addons: [], ...facts },
    protocols,
    catalog: [
      { id: 'tau', name: 'Taurus SC', epa_reg_number: '53883-279', label_verified_at: '2026-12-01' },
      { id: 'cross', name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120', label_verified_at: '2026-07-12' },
    ],
    dbh: () => ({}),
  });

  test('Paid WDO Inspection, on-request Member Termite Inspection, and Rodent Inspection unblock under category=inspection with zero products', async () => {
    const wdo = await resolveCard({ serviceType: 'WDO Inspection Service', serviceCategory: 'inspection', serviceKey: 'wdo_inspection' });
    expect([wdo.visit.visit, wdo.lines]).toEqual([1, []]);
    expect(wdo.procedure.title).toMatch(/FDACS-13645/);
    expect(wdo.procedure.safety.length).toBeGreaterThan(0);

    const member = await resolveCard({ serviceType: 'Termite Inspection Service', serviceCategory: 'inspection', serviceKey: 'termite_inspection' });
    expect([member.visit.visit, member.lines]).toEqual([8, []]);
    expect(member.procedure.title).toMatch(/Annual Member Termite Inspection/i);
    expect(member.procedure.visitNotes.join(' ')).not.toMatch(/once complete and paid/i);
    expect(member.procedure.safety.length).toBeGreaterThan(0);

    const rodentInsp = await resolveCard({ serviceType: 'Rodent Inspection Service', serviceCategory: 'inspection', serviceKey: 'rodent_inspection' });
    expect([rodentInsp.visit.visit, rodentInsp.lines]).toEqual([1, []]);
    expect(rodentInsp.procedure.steps[0]).toMatch(/Rodent Inspection/);
    expect(rodentInsp.procedure.safety.join(' ')).toMatch(/P100/);
  });

  test('Rodent wire mesh, sanitation, dead animal removal, bird box, and trapping+sanitation resolve their steps-only cards with zero rodenticide lines', async () => {
    const wire = await resolveCard({ serviceType: 'Rodent Wire Mesh Exclusion Service', serviceCategory: 'rodent', serviceKey: 'rodent_wire_mesh' });
    expect([wire.visit.visit, wire.lines]).toEqual([3, []]);

    const san = await resolveCard({ serviceType: 'Rodent Sanitation Service — Heavy', serviceCategory: 'rodent', serviceKey: 'rodent_sanitation_heavy' });
    expect([san.visit.visit, san.lines]).toEqual([8, []]);
    expect(san.procedure.steps.join(' ')).toMatch(/P100.*1 part bleach to 9 parts water/s);

    const dead = await resolveCard({ serviceType: 'Dead Rodent Removal & Odor Treatment', serviceCategory: 'rodent', serviceKey: 'rodent_dead_animal_removal' });
    expect([dead.visit.visit, dead.lines]).toEqual([9, []]);
    expect(dead.procedure.conditional.join(' ')).toMatch(/14-day recheck/i);

    const bird = await resolveCard({ serviceType: 'Roof-Entry Cover / Bird Box Service', serviceCategory: 'rodent', serviceKey: 'rodent_bird_box' });
    expect([bird.visit.visit, bird.lines]).toEqual([10, []]);
    expect(bird.procedure.steps.join(' ')).toMatch(/Apr 15 to Aug 15/);

    const combo = await resolveCard({ serviceType: 'Rodent Trapping, Exclusion & Sanitation Service', serviceCategory: 'rodent', serviceKey: 'rodent_trapping_exclusion_sanitation' });
    expect([combo.visit.visit, combo.lines]).toEqual([11, []]);
    expect(combo.procedure.steps.join(' ')).toMatch(/P100/);
  });

  test('General Pest shows verified 25 ft Crosscheck setback & Trelona safety rules inline; billing-only rows get a clean non-error label', async () => {
    const pest = await resolveCard({ serviceType: 'Quarterly Pest Control Service', serviceCategory: 'pest_control', serviceKey: 'pest_general_quarterly' });
    expect(pest.procedure.safety.join(' ')).toMatch(/25 ft water setback/);
    expect(pest.procedure.safety.join(' ')).toMatch(/Trelona termite bait stations/);

    const wg = await resolveCard({ serviceType: 'WaveGuard Membership', serviceCategory: 'specialty', serviceKey: 'waveguard_membership' });
    expect([wg.visit, wg.lines, wg.note]).toEqual([null, [], 'Plan or warranty item — no field protocol']);

    const guar = await resolveCard({ serviceType: 'Rodent Guarantee Service', serviceCategory: 'rodent', serviceKey: 'rodent_guarantee' });
    expect([guar.visit, guar.lines, guar.note]).toEqual([null, [], 'Plan or warranty item — no field protocol']);
  });
});

describe('a card line that forbids work is not a treatment', () => {
  const actionOf = (programKey, visit, raw) => buildCompletionActions({
    lines: [...parseProtocolLines(visit.primary, 'base'), ...parseProtocolLines(visit.secondary, 'conditional')], products: [], programKey, visit,
  }).find((action) => action.raw === raw);
  const visitOf = (programKey, number) => protocols[programKey].visits.find((visit) => visit.visit === number);

  test.each([
    ['flea', 2, 'Do not apply the growth regulator again at this visit'],
    ['pest', 3, 'Avoid repellent spray on active trails'],
    ['tree_shrub', 12, 'Do not treat blooming plants with bee-toxic systemic/contact products while bees forage'],
    ['tree_shrub', 8, 'No alfalfa meal or other N/P bed products during Sarasota/Manatee blackout'],
  ])('%s visit %s: "%s"', (programKey, number, raw) => {
    const action = actionOf(programKey, visitOf(programKey, number), raw);
    expect(action).toBeDefined();
    expect(action.treatmentApplied).toBe(false);
  });

  test('no card holds a forbidding line that records a treatment', () => {
    const wrong = [];
    for (const [programKey, program] of Object.entries(protocols)) {
      for (const visit of program.visits || []) {
        const lines = [...parseProtocolLines(visit.primary, 'base'), ...parseProtocolLines(visit.secondary, 'conditional')];
        for (const action of buildCompletionActions({ lines, products: [], programKey, visit })) {
          if (action.treatmentApplied && /^(do not|don't|never|no|not|avoid)\b/i.test(String(action.raw || '').trim())) wrong.push([programKey, visit.visit, action.raw]);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  test('a forbidding line that names a catalog product attaches no product; the same product on an applying line still does', () => {
    const visit = { visit: 1, primary: 'Taurus SC 0.8 fl oz per gallon on the foundation band\nDo not apply Taurus SC within 10 ft of a well', secondary: '' };
    const catalog = [{ id: 'tau', name: 'Taurus SC', category: 'insecticide', active: true }];
    const actions = buildCompletionActions({ lines: parseProtocolLines(visit.primary, 'base'), products: catalog, programKey: 'pest', visit });
    const applying = actions.find((action) => action.raw.startsWith('Taurus SC'));
    const forbidding = actions.find((action) => action.raw.startsWith('Do not'));
    expect(applying.product?.id).toBe('tau');
    expect([forbidding.treatmentApplied, forbidding.product]).toEqual([false, null]);
  });

  test('a line that applies a product still records a treatment', () => {
    const visit = visitOf('pest', 3);
    const treated = buildCompletionActions({ lines: parseProtocolLines(visit.primary, 'base'), products: [], programKey: 'pest', visit }).filter((action) => action.treatmentApplied);
    expect(treated.length).toBeGreaterThan(0);
  });

  test('every stepsOnly visit preserves raw instructional labels and never assigns chemical kinds or products', () => {
    const CHEMICAL_KINDS = new Set(['pre_emergent', 'post_emergent', 'slow_release_fertilizer', 'fungicide', 'insecticide', 'bait']);
    const catalog = [{ id: 'tau', name: 'Taurus SC', category: 'insecticide', active: true }];
    let checked = 0;
    for (const [programKey, program] of Object.entries(protocols)) {
      for (const visit of program.visits || []) {
        if (!visit.stepsOnly) continue;
        checked += 1;
        const lines = [...parseProtocolLines(visit.primary, 'base'), ...parseProtocolLines(visit.secondary, 'conditional')];
        for (const action of buildCompletionActions({ lines, products: catalog, programKey, visit })) {
          expect(action.label).toBe(String(action.raw).trim());
          expect(action.note).toBe(String(action.raw).trim());
          expect(CHEMICAL_KINDS.has(action.kind)).toBe(false);
          expect(action.treatmentApplied).toBe(false);
          expect(action.product).toBeNull();
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(8);
    // Explicitly verify Web Sweep insect-lighting line never becomes "Applied insect control".
    const webSweep = visitOf('field_nonchemical', 2);
    const lightingLine = actionOf('field_nonchemical', webSweep, 'Note heavy conducive lighting or moisture attracting insects for the customer');
    expect(lightingLine.label).toBe('Note heavy conducive lighting or moisture attracting insects for the customer');
    expect(lightingLine.kind).toBe('service_action');
  });

  test('Termidor Foam requires plugging injection holes and rodent bait dosing specifies species and block size', () => {
    const foam = visitOf('termite', 4).mixRates.find((r) => r.product === 'Termidor Foam');
    expect(foam.dose).toMatch(/commonly occupied areas/i);
    expect(foam.dose).toMatch(/precipitation/i);
    const contrac = visitOf('rodent', 5).mixRates.find((r) => r.product === 'Contrac Blox');
    expect(contrac.dose).toMatch(/28 g/i);
    expect(contrac.dose).toMatch(/mice/i);
    expect(contrac.dose).toMatch(/3 to 16/i);
    const tomcat = visitOf('rodent', 5).mixRates.find((r) => r.product === 'Tomcat Bait Chunx with Bromethalin');
    expect(tomcat.dose).toMatch(/28 g/i);
    expect(tomcat.dose).toMatch(/mice/i);
    expect(tomcat.dose).toMatch(/1 to 6/i);
  });
});

describe('the defaults read: a no-card answer only on a key it read', () => {
  const { resolveCompletionProductDefaults } = require('../services/completion-product-defaults');
  function fakeDb(tables, failing = []) {
    const dbFn = (name) => {
      const table = String(name).split(' as ')[0];
      if (failing.includes(table)) {
        const fail = () => Promise.reject(Object.assign(new Error('read failed'), { code: 'ECONNRESET' }));
        const q = { where: () => q, first: fail, select: () => q, then: (resolve, reject) => fail().then(resolve, reject) };
        return q;
      }
      const rows = tables[table] || [];
      const q = {
        where: () => q, orWhereNull: () => q, whereIn: () => q, whereNotNull: () => q, leftJoin: () => q, andWhere: () => q,
        select: () => q, first: () => Promise.resolve(rows[0]), catch: () => q,
        then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
      };
      return q;
    };
    dbFn.raw = (sql) => sql;
    return dbFn;
  }
  const visit = { id: 's', service_id: 'svc-1', service_type: 'Service Visit', service_key_snapshot: null, scheduled_date: '2026-12-01' };

  test('a key read that fails answers key_unread, never no_protocol', async () => {
    const db = fakeDb({ scheduled_services: [visit], products_catalog: [], product_aliases: [], scheduled_service_addons: [] }, ['services']);
    const result = await resolveCompletionProductDefaults({ db, serviceId: 's', protocols });
    expect(result.matchedVisit?.reason).toBe('key_unread');
  });

  test('a key read that finds no rule answers no_protocol', async () => {
    const db = fakeDb({ scheduled_services: [visit], services: [{ service_key: 'web_sweep' }], products_catalog: [], product_aliases: [], scheduled_service_addons: [] });
    const result = await resolveCompletionProductDefaults({ db, serviceId: 's', protocols });
    expect(result.matchedVisit?.reason).toBe('no_protocol');
  });
});

describe('the job card tank lookup: a category-less lawn name keeps the lawn plan', () => {
  const { _test: { primaryProgramKey } } = require('../services/job-card');
  test('"Fertilization" and "Weed Control" stay on the lawn path; a name with no card reads as no card', () => {
    expect(primaryProgramKey({ service_type: 'Fertilization', service_key: 'lawn_fertilization', service_category: null }, protocols)).toBeUndefined();
    expect(primaryProgramKey({ service_type: 'Weed Control', service_key: null, service_category: null }, protocols)).toBeUndefined();
    expect(primaryProgramKey({ service_type: 'Service Visit', service_key: 'web_sweep', service_category: null }, protocols)).toBeNull();
    // A booked assessment has no treatment line, with no category or under a lawn name.
    expect(primaryProgramKey({ service_type: 'Waves Assessment', service_key: 'lawn_inspection', service_category: null }, protocols)).toBeNull();
    expect(primaryProgramKey({ service_type: 'Lawn Inspection', service_key: 'lawn_inspection', service_category: null }, protocols)).toBeNull();
    expect(primaryProgramKey({ service_type: 'Lawn Inspection', service_key: 'lawn_inspection', service_category: 'lawn_care' }, protocols)).toBeNull();
  });
});

