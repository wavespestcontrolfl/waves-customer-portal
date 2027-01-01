// C6b — Bee / Wasp protocol card + honey bee referral rule (owner pick D14, 2026-11-25).
// Verifies matcher routing, follow-up/comb-out routing, honey bee referral rules (FL R. 5E-14.151),
// live catalog product alignment (Crosscheck 10404-120 with its surfactant, Antapex 91234-401,
// Navigator 93182-23), job card safety & mixRates projection,
// zero automatic prefill (no completionDefaultProducts), and /programs + /match exposure.
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireAdmin: jest.fn(), requireTechOrAdmin: jest.fn(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const protocols = require('../config/protocols.json');
const { matchServiceProtocol, followupVisitMatch } = require('../services/protocol-matcher');
const { parseProtocolLines } = require('../services/waveguard-plan-engine');
const { resolveCompletionDefaultProductNames } = require('../services/completion-product-defaults');
const jobCard = require('../services/job-card');
const adminProtocolsRouter = require('../routes/admin-protocols');
const { lookupWavesProtocol } = require('../services/tech-snap-id');

const { _internals: { buildCompletionActions } } = adminProtocolsRouter;
const routeHandler = (path) => adminProtocolsRouter.stack.find((layer) => layer.route?.path === path && layer.route.methods.get).route.stack[0].handle;

const LIVE_CATALOG = [
  { id: 'nis', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant', active: true, default_rate: null, default_unit: 'fl_oz', epa_reg_number: null, aliases: [] },
  { id: 'delta', name: 'Delta Dust', category: 'insecticide', active: true, default_rate: null, default_unit: 'oz', epa_reg_number: '101563-6', label_verified_at: '2026-07-12T17:55:44Z', aliases: [] },
  { id: 'antapex', name: 'Atticus Antapex WSG', category: 'insecticide', active: true, default_rate: '10-30', default_unit: 'g/gal', epa_reg_number: '91234-401', label_verified_at: '2026-10-26T22:05:25Z', aliases: [] },
  { id: 'crosscheck', name: 'LESCO Crosscheck Plus', category: 'insecticide', active: true, default_rate: null, default_unit: null, epa_reg_number: '10404-120', label_verified_at: '2026-07-12T17:55:44Z', aliases: [] },
  { id: 'navigator', name: 'Navigator SC', category: 'termiticide / insecticide', active: true, default_rate: '0.8', default_unit: 'fl_oz/gal', epa_reg_number: '93182-23', label_verified_at: '2026-07-12T17:55:44Z', aliases: [] },
];

function readQuery(rows) {
  const query = {};
  for (const method of ['where', 'orWhereNull', 'whereIn', 'whereNotIn', 'join', 'leftJoin', 'select', 'orderByRaw', 'orderBy']) query[method] = jest.fn(() => query);
  query.first = jest.fn(async () => rows[0] || null);
  query.then = (onFulfilled, onRejected) => Promise.resolve(rows).then(onFulfilled, onRejected);
  query.catch = (onRejected) => Promise.resolve(rows).catch(onRejected);
  return query;
}

async function callRoute(path, query = {}) {
  const res = { json: jest.fn(), status: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await routeHandler(path)({ query, admin: { role: 'admin' } }, res, next);
  expect(next).not.toHaveBeenCalled();
  return { status: res.status.mock.calls[0]?.[0] || 200, body: JSON.parse(JSON.stringify(res.json.mock.calls[0][0])) };
}

beforeEach(() => {
  jest.clearAllMocks();
  db.raw = jest.fn((sql) => sql);
  db.mockImplementation((table) => {
    if (table === 'products_catalog') return readQuery(LIVE_CATALOG);
    if (table === 'product_aliases' || table === 'scheduled_services') return readQuery([]);
    throw new Error(`Unexpected table: ${table}`);
  });
});

describe('bee_wasp matcher routing', () => {
  const match = (name, serviceKey = null) => {
    const r = matchServiceProtocol(protocols, name, { serviceKey });
    return [r.programKey, r.matchedVisit?.visit ?? null, r.reason, r.matched];
  };

  test.each([
    ['Bee / Wasp Nest Removal Service', 'bee_wasp_removal'],
    ['Stinging Insect Removal', 'bee_wasp_removal'],
    ['Stinging Insect Removal', null],
    ['Service Visit', 'bee_wasp_removal'],
    ['Paper Wasp Nest Removal', null],
    ['Yellowjacket Ground Nest Treatment', null],
    ['Bald-Faced Hornet Removal', null],
    ['Honey Bee Colony Removal', null],
    ['Carpenter Bee Treatment', null],
    ['Beehive Removal', null],
  ])('%s (key=%s) matches bee_wasp visit 1', (name, key) => {
    expect(match(name, key)).toEqual(['bee_wasp', 1, 'bee_wasp_removal', true]);
  });

  test.each([
    ['Bee / Wasp Nest Removal Follow-Up', 'bee_wasp_removal'],
    ['Bee / Wasp Nest Removal Callback', null],
    ['Wasp Recheck', null],
    ['Honey Bee Comb Removal', 'bee_wasp_removal'],
    ['Honeycomb Removal', null],
    ['Comb-Out', null],
    ['Comb Out', null],
    ['Stinging Insect Recheck', null],
  ])('%s (key=%s) matches bee_wasp visit 2 (follow-up / comb removal)', (name, key) => {
    expect(match(name, key)).toEqual(['bee_wasp', 2, 'bee_wasp_followup', true]);
  });

  test('followupVisitMatch switches a booked follow-up of bee_wasp_removal to visit 2', () => {
    const base = matchServiceProtocol(protocols, 'Bee / Wasp Nest Removal Service', { serviceKey: 'bee_wasp_removal' });
    const fu = followupVisitMatch(base, true);
    expect([fu.programKey, fu.matchedVisit?.visit, fu.reason]).toEqual(['bee_wasp', 2, 'bee_wasp_followup']);
  });

  test('does not hijack unrelated services', () => {
    expect(match('Mud Dauber Nest Removal Service', 'mud_dauber_removal')).toEqual(['field_nonchemical', 1, 'mud_dauber_removal', true]);
    expect(match('Termite Swarm Inspection', null)[0]).toBe('termite');
    expect(match('Quarterly Pest Control Service', 'pest_general_quarterly')).toEqual(['pest', 1, 'general_pest', true]);
    expect(match('Beetle Treatment', null)).toEqual([null, null, 'no_protocol', false]);
    expect(match('Lawn Care Treatment', null)[0]).toBe('lawn');
  });
});

describe('bee_wasp protocol content, honey bee rule, and label rules', () => {
  const program = protocols.bee_wasp;
  const v1 = program.visits.find((v) => v.visit === 1);
  const v2 = program.visits.find((v) => v.visit === 2);

  test('states the Florida honey bee rule, 4-part eligibility test, and FDACS beekeeper referral', () => {
    const text = `${program.notes.join('\n')}\n${v1.primary}\n${v1.secondary}\n${v2.primary}`;
    expect(text).toMatch(/5E-14\.151/);
    expect(text).toMatch(/FDACS/i);
    expect(text).toMatch(/does not relocate/i);
    expect(text).toMatch(/single-story eave/i);
    expect(text).toMatch(/power line/i);
    expect(text).toMatch(/comb removal/i);
  });

  test('enforces critical label prohibitions and safety rules (no blocking, warn/rule text only)', () => {
    const text = `${program.notes.join('\n')}\n${program.safety_rules.join('\n')}\n${v1.primary}\n${v1.secondary}\n${v2.secondary}`;
    // Owner 2026-12-28: bifenthrin with surfactant; Delta Dust and Wasp-Freeze are off the program.
    expect(JSON.stringify(program)).not.toMatch(/Delta Dust|Wasp-Freeze/i);
    expect(text).toMatch(/Crosscheck no more than once every 7 days/i);
    expect(text).toMatch(/Antapex.*honey bees/i);
    expect(text).toMatch(/sting allergy/i);
    expect(text).toMatch(/911/);
    expect(text).toMatch(/never seal an active entrance|do not seal an active entrance/i);
    // Copy compliance: no forbidden customer claims or mL units.
    expect(text).not.toMatch(/\b(pet-?safe|epa-?approved|mL)\b/i);
  });

  test('every spray of Crosscheck says its surfactant, and the follow-up holds Crosscheck to 7 days', () => {
    for (const visit of [v1, v2]) {
      const sprays = `${visit.primary}\n${visit.secondary}`.split('\n').filter((line) => /LESCO Crosscheck Plus/.test(line));
      expect(sprays.length).toBeGreaterThan(1);
      for (const line of sprays) expect(line).toMatch(/1 fl oz per gallon plus surfactant/);
      expect(visit.mixRates.find((row) => row.product === 'LESCO 90/10 Nonionic Surfactant')).toMatchObject({ mixedWith: 'LESCO Crosscheck Plus', perGallon: { amount: 0.0625, unit: 'fl oz' } });
      expect(Object.keys(visit.lineMeta)).toEqual(`${visit.primary}\n${visit.secondary}`.split('\n'));
      if (visit === v2) for (const line of sprays) expect(line).toMatch(/7 days or more after the last Crosscheck/);
    }
  });

  test('never prefills completionDefaultProducts automatically (species ID and referral come first)', () => {
    expect(v1.completionDefaultProducts).toBeUndefined();
    expect(v2.completionDefaultProducts).toBeUndefined();
    expect(resolveCompletionDefaultProductNames({
      protocols, serviceType: 'Bee / Wasp Nest Removal Service', serviceKey: 'bee_wasp_removal',
    })).toMatchObject({ programKey: 'bee_wasp', source: 'none', entries: [] });
  });

  test('forbidding lines carry treatmentApplied=false and attach no catalog product', () => {
    for (const visit of [v1, v2]) {
      const lines = [...parseProtocolLines(visit.primary, 'base'), ...parseProtocolLines(visit.secondary, 'conditional')];
      const actions = buildCompletionActions({ lines, products: LIVE_CATALOG, programKey: 'bee_wasp', visit });
      const forbidding = actions.filter((a) => /^(do not|never|no|not|avoid)\b/i.test(String(a.raw || '').trim()));
      expect(forbidding.length).toBeGreaterThan(0);
      for (const a of forbidding) {
        expect([a.raw, a.treatmentApplied, a.product]).toEqual([a.raw, false, null]);
      }
    }
  });
});

describe('bee_wasp job card, admin routes, and Snap-to-ID integration', () => {
  test('job card resolves specialty bee_wasp_removal with safety rules and catalog-matched mixRates', async () => {
    const out = await jobCard.resolveVisitLines({
      facts: {
        isLawn: false,
        serviceType: 'Bee / Wasp Nest Removal Service',
        serviceCategory: 'specialty',
        serviceKey: 'bee_wasp_removal',
        scheduledDate: '2026-11-29',
        addons: [],
      },
      protocols,
      catalog: LIVE_CATALOG,
      dbh: () => ({}),
    });
    expect(out.visit?.visit).toBe(1);
    expect(out.procedure?.name).toBe('Bee & Wasp Control Protocol');
    expect(out.procedure?.safety?.length).toBeGreaterThanOrEqual(5);
    const byName = Object.fromEntries((out.procedure?.mixRates || []).map((r) => [r.product, r]));
    expect(byName['LESCO 90/10 Nonionic Surfactant']?.productId).toBe('nis');
    expect(byName['Atticus Antapex WSG']?.productId).toBe('antapex');
    expect(byName['Atticus Antapex WSG']?.labelWarning).toBeUndefined();
    expect(byName['LESCO Crosscheck Plus']?.productId).toBe('crosscheck');
    expect(byName['Navigator SC']?.productId).toBe('navigator');
    expect(byName['Navigator SC']?.labelWarning).toBeUndefined();
    // The surfactant comes along with a product line of its own, and never Delta Dust.
    expect(out.lines.some((l) => l.product?.id === 'crosscheck')).toBe(true);
    expect(out.lines.some((l) => l.product?.id === 'delta')).toBe(false);
  });

  test('/programs lists bee_wasp and /match + /completion-actions serve visit 1', async () => {
    const programsRes = await callRoute('/programs');
    expect(programsRes.status).toBe(200);
    expect(programsRes.body.bee_wasp).toMatchObject({ key: 'bee_wasp', visits: 2 });
    expect(programsRes.body.programs.some((p) => p.key === 'bee_wasp')).toBe(true);

    const matchRes = await callRoute('/match', { serviceType: 'Bee / Wasp Nest Removal Service' });
    expect(matchRes.status).toBe(200);
    expect(matchRes.body).toMatchObject({ programKey: 'bee_wasp', matched: true, reason: 'bee_wasp_removal' });

    const actionsRes = await callRoute('/completion-actions', { serviceType: 'Stinging Insect Removal' });
    expect(actionsRes.status).toBe(200);
    expect(actionsRes.body).toMatchObject({ programKey: 'bee_wasp', programName: 'Bee & Wasp Control Protocol' });
    expect(actionsRes.body.noProtocol).toBeUndefined();
    expect(actionsRes.body.actions.length).toBeGreaterThan(5);
  });

  test('Waves Vision Snap-to-ID lookupWavesProtocol supports bee_wasp', () => {
    const proto = lookupWavesProtocol('bee_wasp');
    expect(proto).not.toBeNull();
    expect(proto.key).toBe('bee_wasp');
    expect(proto.safetyRules.length).toBeGreaterThan(0);
    expect(proto.approvedProducts.map((p) => p.name)).toEqual(expect.arrayContaining(['LESCO 90/10 Nonionic Surfactant', 'Atticus Antapex WSG', 'LESCO Crosscheck Plus']));
  });
});
