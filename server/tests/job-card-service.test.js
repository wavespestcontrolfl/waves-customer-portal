/**
 * Job card service (GATE_JOB_CARD) — the pure builders behind the drawer's
 * Job card tab: template paragraph, spray-check verdicts, tank mix math and
 * the customer-context boxes.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const fn = () => ({});
  fn.raw = () => ({});
  fn.schema = { hasTable: async () => true };
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/epa-product-label', () => ({ ...jest.requireActual('../services/epa-product-label'), checkEpaSource: jest.fn() }));

const jobCard = require('../services/job-card');

describe('reviewed EPA weather evidence is separate from rate verification', () => {
  afterEach(() => { delete process.env.GATE_LABEL_PIPELINE; });
  const { labelProductSnapshot } = require('../services/product-label-weather');
  const absent = { status: 'not_stated', value: null, quote: '', page: null, note: '' };
  function product() {
    const p = { id: 'label-test', name: 'Synthetic product', epa_reg_number: '123-456', formulation: 'SC', label_verified_at: null };
    p.label_weather_review = { active: { status: 'approved', productSnapshot: labelProductSnapshot(p), facts: {
      minTempF: absent, maxTempF: absent, rainFreeHours: absent,
      maxWindMph: { status: 'limit', value: 10, quote: 'Synthetic wind restriction.', page: 1, note: '' },
    } } };
    return p;
  }
  const now = new Date('2030-01-01T12:00:00Z');
  const hourly = Array.from({ length: 4 }, (_, i) => ({ startTime: new Date(now.getTime() + i * 3600000).toISOString(), temperatureF: 80, windMph: 5, rainChance: 0 }));
  const verdict = p => jobCard.buildSprayCheck({ products: [p], hourly, now, labelSources: { [p.id]: 'current' } }).verdicts[0].verdict;
  test('reviewed limits enable weather only; gate off reads no reviewed limit', () => {
    const p = product(); p.label_weather_review.active.facts.maxWindMph.value = 4; expect(verdict(p)).toBe('ok');
    process.env.GATE_LABEL_PIPELINE = 'true'; expect(verdict(p)).toBe('caution'); expect(p.label_verified_at).toBeNull();
    p.label_weather_review.active.facts.maxWindMph.value = 10; expect(verdict(p)).toBe('ok');
  });
  test('conditional evidence stays unknown; a known breach still holds', () => {
    process.env.GATE_LABEL_PIPELINE = 'true'; const p = product();
    p.label_weather_review.active.facts.maxTempF = { ...absent, status: 'conditional', quote: 'Synthetic site-specific limit.', page: 1 };
    expect(verdict(p)).toBe('unknown');
    p.label_weather_review.active.facts.maxWindMph.value = 4; expect(verdict(p)).toBe('caution');
  });
  test('conditional-only evidence keeps its actionable warning without numeric limits', () => {
    process.env.GATE_LABEL_PIPELINE = 'true'; const p = product();
    p.label_weather_review.active.facts.maxWindMph = { ...absent, status: 'conditional', quote: 'Synthetic site-specific limit.', page: 1 };
    expect(jobCard.buildSprayCheck({ products: [p], hourly, now, labelSources: { [p.id]: 'current' } }).verdicts[0]).toMatchObject({ verdict: 'unknown', reason: 'Conditional label restrictions need review' });
  });
  test.each(['superseded', 'unavailable', undefined])('reviewed limits require a current source check (%s)', source => {
    process.env.GATE_LABEL_PIPELINE = 'true'; const p = product();
    expect(jobCard.buildSprayCheck({ products: [p], hourly, now, labelSources: { [p.id]: source } }).verdicts[0]).toMatchObject({ verdict: 'unknown', reason: expect.stringContaining('EPA') });
  });
  test('revoked or identity-stale evidence never falls back to a previously trusted general stamp', () => {
    process.env.GATE_LABEL_PIPELINE = 'true'; const p = product(); p.label_verified_at = '2030-01-01';
    p.label_weather_review.active.status = 'revoked'; expect(verdict(p)).toBe('unknown');
    p.label_weather_review.active.status = 'approved'; p.formulation = 'WG'; expect(verdict(p)).toBe('unknown');
  });
});

const baseFacts = () => ({
  pets: '', petsSecured: '', gates: [], entry: '', parking: '', instructions: '',
  contactPreference: 'text', chemicalSensitivity: '', awayUntil: null, visitNotes: '',
  lastVisit: null, issues: [], calls: [], irrigation: null, rain7d: null,
});

describe('buildTemplateParagraph', () => {
  test('first visit, nothing on file → one sentence', () => {
    expect(jobCard.buildTemplateParagraph(baseFacts())).toBe('First visit on record.');
  });

  test('pets, gate presence (never the code), last visit and open issue', () => {
    const facts = {
      ...baseFacts(),
      pets: 'dog',
      gates: ['Property gate'],
      lastVisit: { date: '2026-08-12', summary: 'Chinch bugs east side', callback: false },
      issues: [{ kind: 'request', text: 'Ants in kitchen', urgent: true }],
    };
    const text = jobCard.buildTemplateParagraph(facts);
    expect(text).toBe('Pets: dog, property gate code on file, tap to show. Last visit 2026-08-12: Chinch bugs east side, open: URGENT Ants in kitchen.');
  });

  test('a pet-securing plan with no pet description still renders (pre-push P1)', () => {
    const text = jobCard.buildTemplateParagraph({ ...baseFacts(), petsSecured: 'dog crated in garage' });
    expect(text).toContain('Pets secured: dog crated in garage');
  });

  test('lawn: irrigation + rain, or the explicit ask when empty', () => {
    const withIrrigation = { ...baseFacts(), irrigation: 'Mon/Thu, 20 min', rain7d: 1.2 };
    expect(jobCard.buildTemplateParagraph(withIrrigation, { isLawn: true }))
      .toBe('First visit on record. Irrigation Mon/Thu, 20 min, 1.2" rain in the last 7 days.');
    expect(jobCard.buildTemplateParagraph(baseFacts(), { isLawn: true }))
      .toBe('First visit on record. No irrigation on file — ask the customer.');
    // Pest lines never mention irrigation.
    expect(jobCard.buildTemplateParagraph(withIrrigation, { isLawn: false })).toBe('First visit on record.');
  });
});

describe('buildSprayCheck forecast', () => {
  const now = new Date('2026-09-04T13:00:00Z');
  const hour = (offset, fields) => ({ startTime: new Date(now.getTime() + offset * 3600000).toISOString(), rainChance: 10, temperatureF: 85, windMph: 5, shortForecast: 'Sunny', ...fields });
  const hourly = [hour(0), hour(1), hour(2), hour(3), hour(4, { rainChance: 90, temperatureF: 99, windMph: 30 })];

  test('the forecast headline covers the 4 h window; the 5th hour does not count', () => {
    const out = jobCard.buildSprayCheck({ products: [{ id: 'p1', label_verified_at: '2026-07-12', max_temp_f: 90, max_wind_mph: 10, rain_free_hours: 2 }], hourly, now });
    expect(out.verdicts[0]).toEqual({ productId: 'p1', verdict: 'ok', reason: null });
    expect(out.forecast).toMatchObject({ windMph: 5, rainPct: 10 });
  });

  test('the forecast headline keeps unmeasured wind / rain null, never 0 (PR r1 P2)', () => {
    const noWind = hourly.map((h) => ({ ...h, windMph: null, rainChance: null }));
    const out = jobCard.buildSprayCheck({ products: [{ id: 'p1', label_verified_at: '2026-07-12', max_wind_mph: 10 }], hourly: noWind, now });
    expect(out.forecast).toMatchObject({ windMph: null, rainPct: null });
    expect(out.verdicts[0].verdict).toBe('unknown');
  });

  test('rainfast_minutes is the canonical interval; rain_free_hours only fills a gap (Codex r5 P1)', () => {
    const wet = hourly.map((h, i) => (i === 4 ? { ...h, rainChance: 90 } : h));
    const judge = (fields) => jobCard.buildSprayCheck({ products: [{ id: 'p1', label_verified_at: '2026-07-12', ...fields }], hourly: wet, now }).verdicts[0];
    // Minutes only: 120 min = 2 h, the hour-5 rain is outside it.
    expect(judge({ rainfast_minutes: 120 }).verdict).toBe('ok');
    // Conflicting values: minutes win over a stale 6 h legacy value.
    expect(judge({ rainfast_minutes: 120, rain_free_hours: 6 }).verdict).toBe('ok');
    // Legacy hours alone still judge (6 h reaches the hour-5 rain).
    expect(judge({ rain_free_hours: 6 })).toMatchObject({ verdict: 'caution', level: 'warning', reason: '90% chance of rain at 1 PM. Needs 6 hours to dry.' });
    // A zero interval is no rain limit at all.
    expect(judge({ rain_free_hours: 0 })).toEqual({ productId: 'p1', verdict: 'ok', reason: null });
  });

  test('no forecast → unknown with reason', () => {
    const out = jobCard.buildSprayCheck({ products: [{ id: 'p1', label_verified_at: '2026-07-12', max_temp_f: 90 }], hourly: null, now });
    expect(out.verdicts[0]).toEqual({ productId: 'p1', verdict: 'unknown', reason: 'No forecast', forecastGap: true });
    expect(out.forecast).toBeNull();
  });
});

describe('buildMixAmount', () => {
  test('110 gal and 1 gal on a calibrated rig', () => {
    // 1.5 oz per 1,000 sq ft at 2 gal carrier per 1,000 → 0.75 oz per gallon.
    expect(jobCard.buildMixAmount({ ratePer1000: 1.5, rateUnit: 'oz', carrierGalPer1000: 2, gallons: 110 }))
      .toEqual({ amount: 82.5, unit: 'oz', gallons: 110, coversSqft: 55000, reason: null });
    expect(jobCard.buildMixAmount({ ratePer1000: 1.5, rateUnit: 'oz', carrierGalPer1000: 2, gallons: 1 }))
      .toEqual({ amount: 0.75, unit: 'oz', gallons: 1, coversSqft: 500, reason: null });
    // Small doses keep four decimals (Codex r6 P1): 0.113 oz/1,000 at 2 gal/1,000 for 1 gal.
    expect(jobCard.buildMixAmount({ ratePer1000: 0.113, rateUnit: 'oz', carrierGalPer1000: 2, gallons: 1 }).amount).toBe(0.0565);
    // A full backpack: the same product at the backpack's own 1.33 gal/1,000 over its 4 gal.
    expect(jobCard.buildMixAmount({ ratePer1000: 0.113, rateUnit: 'oz', carrierGalPer1000: 1.33, gallons: 4 }))
      .toEqual({ amount: 0.3398, unit: 'oz', gallons: 4, coversSqft: 3008, reason: null });
  });

  test.each([
    ['missing rate', { ratePer1000: null, carrierGalPer1000: 2, gallons: 110 }, 'No verified rate on file'],
    ['missing carrier', { ratePer1000: 1.5, carrierGalPer1000: null, gallons: 110 }, 'No carrier rate on file'],
    ['no volume', { ratePer1000: 1.5, carrierGalPer1000: 2, gallons: 0 }, 'Pick a tank volume'],
  ])('%s → null amount with reason', (_l, input, reason) => {
    expect(jobCard.buildMixAmount(input)).toMatchObject({ amount: null, reason });
  });
});

describe('property coordinates', () => {
  test.each([
    [null, null], ['', ''], [0, 0], ['91', '-82.4'], ['abc', '-82.4'],
  ])('%s / %s falls back to the office pin', (lat, lng) => {
    expect(jobCard._test.propertyCoords(lat, lng)).toBeNull();
  });
  test('a real pin is kept', () => {
    expect(jobCard._test.propertyCoords('27.4989', '-82.5748')).toEqual({ lat: 27.4989, lng: -82.5748 });
  });
});

describe('tankFromCalibrations', () => {
  const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110, system_name: 'Rig' };
  test('an expired or unverified calibration still mixes — expiry / field-verification blocks were retired (#3935)', () => {
    expect(jobCard.tankFromCalibrations([{ ...live, expires_at: '2026-07-11T00:00:00Z', calibration_status: 'estimated_not_field_verified' }]))
      .toMatchObject({ calibrated: true, source: 'rig', reason: null, carrierGalPer1000: 2 });
  });
  test('a lone active rig supplies the carrier and tank capacity', () => {
    expect(jobCard.tankFromCalibrations([live], 1)).toMatchObject({ calibrated: true, source: 'rig', carrierGalPer1000: 2, tankCapacityGal: 110, systemName: 'Rig' });
  });
  test('two tank rigs that disagree and no assignment fall back to the protocol carrier — no rig block (owner ruling 2026-09-07)', () => {
    const tank = { ...live, system_type: 'tank' };
    expect(jobCard.tankFromCalibrations([tank, { ...tank, carrier_gal_per_1000: 1, system_name: 'Skid' }], 1))
      .toMatchObject({ calibrated: true, source: 'protocol_default', reason: null, carrierGalPer1000: 1, tankCapacityGal: null, systemName: null });
  });
  test('a tank rig beside an active backpack, or two tank rigs on the same carrier, mix on the rig', () => {
    const tank = { ...live, system_type: 'tank' };
    const backpack = { ...live, system_type: 'backpack', carrier_gal_per_1000: 1.33, system_name: 'FlowZone' };
    expect(jobCard.tankFromCalibrations([backpack, tank], 1)).toMatchObject({ calibrated: true, source: 'rig', carrierGalPer1000: 2, systemName: 'Rig' });
    expect(jobCard.tankFromCalibrations([tank, { ...tank, system_name: 'Tank #2', calibration_status: 'estimated_not_field_verified' }, backpack], 1))
      .toMatchObject({ calibrated: true, source: 'rig', carrierGalPer1000: 2, systemName: 'Rig' });
  });
  test('no rig and no protocol carrier → no tank math, with the reason', () => {
    expect(jobCard.tankFromCalibrations([])).toMatchObject({ calibrated: false, source: null, reason: 'No carrier rate on file', carrierGalPer1000: null });
    expect(jobCard.tankFromCalibrations([live, live])).toMatchObject({ calibrated: false, reason: 'No carrier rate on file' });
  });
  test('no rig with a protocol carrier mixes on the protocol default', () => {
    expect(jobCard.tankFromCalibrations([], 2)).toMatchObject({ calibrated: true, source: 'protocol_default', carrierGalPer1000: 2 });
  });
});

describe('the Tank section\'s rig list and rig pick', () => {
  const tank1 = { id: 'cal-1', equipment_system_id: 'sys-1', system_type: 'tank', system_name: '110-Gallon Spray Tank #1', carrier_gal_per_1000: 2, calibration_status: 'field_verified', tank_capacity_gal: '110.00' };
  const tank2 = { ...tank1, id: 'cal-2', equipment_system_id: 'sys-2', system_name: 'Tank #2', calibration_status: 'estimated_not_field_verified' };
  const backpack = { id: 'cal-3', equipment_system_id: 'sys-3', system_type: 'backpack', system_name: 'FlowZone Typhoon 3.0 #1', carrier_gal_per_1000: 1.33, calibration_status: 'estimated_not_field_verified', tank_capacity_gal: '4.00' };

  test('rigOptions lists every active rig with a tank capacity, tanks first — 110, 110, 4 — whether or not a calibration is on file (Codex r1 P2)', () => {
    const systems = [
      { id: 'sys-3', name: 'FlowZone Typhoon 3.0 #1', system_type: 'backpack', tank_capacity_gal: '4.00' },
      { id: 'sys-1', name: '110-Gallon Spray Tank #1', system_type: 'tank', tank_capacity_gal: '110.00' },
      { id: 'sys-2', name: 'Tank #2', system_type: 'tank', tank_capacity_gal: '110.00' },
      // A rig with no capacity on file cannot be filled.
      { id: 'sys-x', name: 'Hose reel', system_type: 'tank', tank_capacity_gal: null },
    ];
    expect(jobCard._test.rigOptions(systems)).toEqual([
      { equipmentSystemId: 'sys-1', name: '110-Gallon Spray Tank #1', tankCapacityGal: 110 },
      { equipmentSystemId: 'sys-2', name: 'Tank #2', tankCapacityGal: 110 },
      { equipmentSystemId: 'sys-3', name: 'FlowZone Typhoon 3.0 #1', tankCapacityGal: 4 },
    ]);
  });

  test('rigOptions scopes mist_blower rigs strictly to mosquito stops and fills them full', () => {
    const systems = [
      { id: 'sys-1', name: '110-Gallon Spray Tank #1', system_type: 'tank', tank_capacity_gal: '110.00' },
      { id: 'sys-2', name: 'Udor KAPPA-18/12V-HP + 110-gal tank #2 - Lawn Gun', system_type: 'tank', tank_capacity_gal: '110.00' },
      { id: 'sys-fz', name: 'FlowZone Typhoon 3.0 #1', system_type: 'backpack', tank_capacity_gal: '4.00' },
      { id: 'sys-inv', name: 'Invatech Italia Mister Duster', system_type: 'mist_blower', tank_capacity_gal: '3.70' },
    ];
    expect(jobCard._test.rigOptions(systems, { serviceLine: 'mosquito' })).toEqual([
      { equipmentSystemId: 'sys-fz', name: 'FlowZone Typhoon 3.0 #1', tankCapacityGal: 4 },
      { equipmentSystemId: 'sys-inv', name: 'Invatech Italia Mister Duster', tankCapacityGal: 3.7 },
    ]);
    expect(jobCard._test.rigOptions(systems, { serviceLine: 'lawn' }).map((r) => r.equipmentSystemId)).toEqual(['sys-1', 'sys-fz']);
    expect(jobCard._test.rigOptions([...systems, { id: 'sys-fz2', name: 'FlowZone Typhoon 3.0 #2', system_type: 'backpack', tank_capacity_gal: '4.00' }], { serviceLine: 'tree_shrub' }).map((r) => r.equipmentSystemId)).toEqual(['sys-fz2']);
    expect(jobCard._test.rigOptions(systems, { serviceLine: 'pest' }).map((r) => r.equipmentSystemId)).toEqual(['sys-fz']);
    expect(jobCard._test.rigOptions(systems, { serviceLine: 'pest', assignedSystemId: 'sys-inv' }).map((r) => r.equipmentSystemId)).toEqual(['sys-fz', 'sys-inv']);
  });

  test('rigRows narrows to the visit\'s assignment or the section\'s pick; nothing named is every active rig', () => {
    const rows = [tank1, tank2, backpack];
    expect(jobCard._test.rigRows(rows, null)).toBe(rows);
    expect(jobCard._test.rigRows(rows, { equipmentSystemId: 'sys-2', calibrationId: null })).toEqual([tank2]);
    expect(jobCard._test.rigRows(rows, { calibrationId: 'cal-3' })).toEqual([backpack]);
    // An assignment whose calibration is no longer active resolves nothing: the protocol carrier applies.
    expect(jobCard._test.rigRows(rows, { equipmentSystemId: 'sys-2', calibrationId: 'cal-gone' })).toEqual([]);
  });

  test('viewerRows keeps a technician on shared calibrations and their own; an admin sees every row (Codex r1 P1)', () => {
    const mine = { ...backpack, technician_id: 'tech-1' };
    const theirs = { ...backpack, id: 'cal-4', technician_id: 'tech-2' };
    const rows = [tank1, mine, theirs];
    expect(jobCard._test.viewerRows(rows, 'tech-1')).toEqual([tank1, mine]);
    expect(jobCard._test.viewerRows(rows, null)).toBe(rows);
  });
});

describe('non-lawn protocol text resolves products without lineMeta (PR r1 P2)', () => {
  test('T&S label holds stay unselected even when the old product appeared in primary', () => {
    const catalog = [{ id: 't', name: 'Talus IGR' }, { id: 'm', name: 'Mn Combo' }, { id: 'd', name: 'Distance IGR' }];
    const visit = { fieldGuide: {}, primary: 'Talus IGR held: residential use prohibited\nMn Combo: exact container label needed\nDistance IGR: whiteflies 6–8 fl oz/100 gal; listed scales 8–12 fl oz/100 gal', secondary: '' };
    const lines = jobCard._test.linesFromProtocolText(visit, catalog);
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).toMatchObject({ selected: false, labelHold: expect.stringContaining('verified label') });
  });
  test('primary lines are base, secondary lines are "if needed"', () => {
    const catalog = [{ id: 's', name: 'Snapshot 2.5TG', cost_per_unit: 1 }, { id: 'm', name: 'Merit 2F', cost_per_unit: 1 }];
    const visit = { primary: 'Snapshot 2.5TG Q1: 2.3 lb/1,000 sq ft beds ($17)', secondary: 'Merit 2F drench only for documented scale ($4)' };
    expect(jobCard._test.linesFromProtocolText(visit, catalog)).toEqual([
      expect.objectContaining({ product: catalog[0], role: 'base', selected: true }),
      expect.objectContaining({ product: catalog[1], role: 'conditional', selected: false }),
    ]);
  });
});

describe('lineMeta hints keep the secondary line\'s role (pre-push P1)', () => {
  test('a hint on a secondary line is conditional and unselected', () => {
    const catalog = [{ id: 'a', name: 'Advion WDG', cost_per_unit: 1 }, { id: 't', name: 'Talstar P', cost_per_unit: 1 }];
    const visit = {
      primary: 'Perimeter spray with a residual',
      secondary: 'Granular bait in mulch beds if ants are active',
      lineMeta: { 'Perimeter spray with a residual': { catalogProductHints: ['Talstar P'] }, 'Granular bait in mulch beds if ants are active': { catalogProductHints: ['Advion WDG'] } },
    };
    expect(jobCard._test.linesFromLineMeta(visit, catalog)).toEqual([
      expect.objectContaining({ product: catalog[1], role: 'base', selected: true }),
      expect.objectContaining({ product: catalog[0], role: 'conditional', selected: false }),
    ]);
  });

  test('a line naming two products resolves both ("Distance or Talus", "Iron Plus + Mn Combo") (Codex r14 P1)', () => {
    const catalog = [{ id: 'd', name: 'Distance IGR', cost_per_unit: 1 }, { id: 't', name: 'Talus 70 DF IGR', cost_per_unit: 1 }, { id: 'fe', name: 'Chelated Iron Plus', cost_per_unit: 1 }, { id: 'mn', name: 'High Mn Combo', cost_per_unit: 1 }];
    const lines = jobCard._test.linesFromProtocolText({ primary: 'Distance IGR or Talus 70 DF IGR for crawlers\nIron Plus + Mn Combo foliar', secondary: '' }, catalog);
    const byLine = (raw) => lines.filter((l) => l.raw === raw).map((l) => l.product.id).sort();
    expect(byLine('Distance IGR or Talus 70 DF IGR for crawlers')).toEqual(['d', 't']);
    expect(byLine('Iron Plus + Mn Combo foliar')).toEqual(['fe', 'mn']);
    expect(lines).toHaveLength(4);
    // "and" joins products too (May tree & shrub, Codex r15 P1); the trailing condition never becomes a card.
    const npk = [{ id: 'palm', name: '8-2-12 Palm Fertilizer', cost_per_unit: 1 }, { id: 'orn', name: '13-0-13 Ornamental Fertilizer', cost_per_unit: 1 }];
    expect(jobCard._test.linesFromProtocolText({ primary: '8-2-12 palm fertilizer and 13-0-13 ornamental fertilizer only if needed and legal before blackout ($9.63)', secondary: '' }, npk).map((l) => l.product.id).sort()).toEqual(['orn', 'palm']);
    // A single-product line is unchanged.
    expect(jobCard._test.linesFromProtocolText({ primary: 'Conserve SC 0.1-0.2 fl oz/gal for caterpillars', secondary: '' }, [{ id: 'c', name: 'Conserve SC', cost_per_unit: 1 }]).map((l) => l.product.id)).toEqual(['c']);
  });

  test('a product on two treatment lines keeps both lines (Codex r10 P2)', () => {
    const catalog = [{ id: 'al', name: 'Alpine WSG', cost_per_unit: 1 }];
    const visit = {
      primary: 'Perimeter band with Alpine WSG\nInterior cracks and crevices',
      secondary: '',
      lineMeta: { 'Perimeter band with Alpine WSG': { catalogProductHints: ['Alpine WSG'] }, 'Interior cracks and crevices': { catalogProductHints: ['Alpine WSG'] } },
    };
    expect(jobCard._test.linesFromLineMeta(visit, catalog).map((l) => l.raw)).toEqual(['Perimeter band with Alpine WSG', 'Interior cracks and crevices']);
  });
});

describe('serviceDayInstant (PR r3 P2)', () => {
  test('a future visit is judged at noon ET on its day; today is now', () => {
    const now = new Date('2026-09-04T18:00:00Z');
    expect(jobCard._test.serviceDayInstant('2026-09-10', now).toISOString()).toBe('2026-09-10T16:00:00.000Z');
    // Today, past noon ET → now; a morning open is judged at noon.
    expect(jobCard._test.serviceDayInstant('2026-09-04', now)).toBe(now);
    expect(jobCard._test.serviceDayInstant('2026-09-04', new Date('2026-09-04T12:00:00Z')).toISOString()).toBe('2026-09-04T16:00:00.000Z');
    expect(jobCard._test.serviceDayInstant('2026-08-01', now)).toBe(now);
  });
  test('a booked window judges the rig at the appointment start, not noon (Codex r10 P1)', () => {
    const now = new Date('2026-09-04T12:00:00Z');
    expect(jobCard._test.serviceDayInstant('2026-09-10', now, '15:00:00').toISOString()).toBe('2026-09-10T19:00:00.000Z');
    expect(jobCard._test.serviceDayInstant('2026-09-10', now, '08:30').toISOString()).toBe('2026-09-10T12:30:00.000Z');
    // Already past the start → now; garbage window → noon.
    expect(jobCard._test.serviceDayInstant('2026-09-04', new Date('2026-09-04T20:00:00Z'), '15:00:00').toISOString()).toBe('2026-09-04T20:00:00.000Z');
    expect(jobCard._test.serviceDayInstant('2026-09-10', now, 'later').toISOString()).toBe('2026-09-10T16:00:00.000Z');
  });
});

describe('order quantity (PR r1 P2)', () => {
  const { orderFor } = jobCard._test;
  // Owner 2026-12-21: the ask lands on the shared order list, so it is whole containers, not a visit's 3.2 fl oz.
  test('the catalog container when no pack is verified: one, or enough to cover the shortage', () => {
    const taurus = { inventory_unit: 'fl_oz', container_size: '78 fl oz bottle' };
    expect(orderFor(taurus, undefined, null)).toMatchObject({ quantity: 78, unit: 'fl_oz', packSize: '78 fl oz' });
    expect(orderFor(taurus, undefined, 78).quantity).toBe(78);
    expect(orderFor(taurus, undefined, 78.5).quantity).toBe(156);
    expect(orderFor({ inventory_unit: 'lb', container_size: '50 lb' }, undefined, 100.4).quantity).toBe(150);
    // The verified pack leads the catalog's own size; a product with no unit has no ask at all.
    expect(orderFor(taurus, '20 fl oz', null).quantity).toBe(20);
    expect(orderFor({ container_size: '1 gal' }, undefined, null).quantity).toBeNull();
  });
  test('whole packs that cover the shortage, then one pack in the inventory unit, then 1', () => {
    expect(orderFor({ inventory_unit: 'fl_oz' }, '2.5 gal', 3.2).quantity).toBe(320);
    expect(orderFor({ inventory_unit: 'fl_oz' }, '2.5 gal', null).quantity).toBe(320);
    expect(orderFor({ inventory_unit: 'gal' }, '2.5 gal', null).quantity).toBe(2.5);
    expect(orderFor({ inventory_unit: 'each' }, null, null).quantity).toBe(1);
    // An unconvertible pack unit withholds ordering (hook P1 on the add-ons PR).
    expect(orderFor({ inventory_unit: 'fl_oz' }, '1 each', null).quantity).toBeNull();
  });
  test('fractional, multipack and underscored packs read through the costing parser (Codex r15 P1)', () => {
    // "1/2 gal" is half a gallon, not the regex's "2 gal" (four times the pack).
    expect(orderFor({ inventory_unit: 'fl_oz' }, '1/2 gal', null).quantity).toBe(64);
    expect(orderFor({ inventory_unit: 'gal' }, '2 x 1/2 gal', null).quantity).toBe(1);
    expect(orderFor({ inventory_unit: 'g' }, '4 x 30g tubes', null).quantity).toBe(120);
    expect(orderFor({ inventory_unit: 'oz' }, '18 lb pail', null).quantity).toBe(288);
    expect(orderFor({ inventory_unit: 'fl_oz' }, '32 fl_oz', null).quantity).toBe(32);
    // Count packs order the count only for counted stock; an unreadable pack withholds.
    expect(orderFor({ inventory_unit: 'each' }, '12 each', null).quantity).toBe(12);
    // A verified pack of one piece is read too (Codex #10227 r4): one each, or as many as the visit is short.
    expect(orderFor({ inventory_unit: 'each' }, '1 each', null)).toMatchObject({ quantity: 1, packSize: '1 each' });
    expect(orderFor({ inventory_unit: 'each' }, '1 ct', 3).quantity).toBe(3);
    expect(orderFor({ inventory_unit: 'each' }, '1/2 gal', null).quantity).toBeNull();
    expect(orderFor({ inventory_unit: 'fl_oz' }, 'case', null).quantity).toBeNull();
  });
});

describe('per-gallon label rates (PR r1 P2)', () => {
  test('perGallonRate parses X and X-Y with a /gal unit', () => {
    expect(jobCard._test.perGallonRate({ default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' })).toEqual({ lo: 0.2, hi: 0.8, unit: 'fl_oz' });
    expect(jobCard._test.perGallonRate({ default_rate: '0.5', default_unit: 'oz/gal' })).toEqual({ lo: 0.5, hi: 0.5, unit: 'oz' });
    expect(jobCard._test.perGallonRate({ default_rate: '0.8', default_unit: 'oz/1000sf' })).toBeNull();
  });
});

describe('loadLastVisit picks the most severe finding, not the alphabetically last (Codex r13 P1)', () => {
  test('a failed history lookup is "unavailable", never "first visit" (PR r2 P2)', async () => {
    const dbh = () => { const chain = {}; for (const m of ['where', 'modify', 'orderBy', 'select']) chain[m] = () => chain; chain.first = () => ({ catch: (fn) => Promise.resolve(fn(new Error('db down'))) }); return chain; };
    expect(await jobCard._test.loadLastVisit(dbh, 'c1', 'lawn')).toEqual({ unavailable: true });
    expect(jobCard.buildTemplateParagraph({ ...baseFacts(), lastVisit: { unavailable: true } })).toContain('Visit history unavailable right now');
    expect(jobCard.buildTemplateParagraph({ ...baseFacts(), lastVisit: { unavailable: true } })).not.toContain('First visit');
  });

  test('history is strictly before the card\'s visit date (PR r3 P2)', async () => {
    const seen = [];
    const dbh = (table) => { const chain = {}; for (const m of ['orderBy', 'select']) chain[m] = () => chain; chain.modify = (fn) => { fn(chain); return chain; }; chain.where = (...a) => { seen.push(a); return chain; }; chain.first = () => ({ catch: async () => null }); return chain; };
    await jobCard._test.loadLastVisit(dbh, 'c1', 'lawn', '2026-09-04');
    expect(seen).toContainEqual(['sr.service_date', '<', '2026-09-04']);
  });

  test('critical beats medium and low', async () => {
    const tables = {
      service_records: [{ id: 'r1', service_date: '2026-08-20', service_type: 'Lawn', technician_notes: 'notes', is_callback: false }],
      service_findings: [{ title: 'Minor dollar spot', severity: 'medium' }, { title: 'Chinch bug outbreak', severity: 'critical' }, { title: 'Thin edge', severity: 'low' }],
    };
    const dbh = (table) => {
      const rows = tables[String(table).split(' as ')[0]] ?? [];
      const chain = {};
      for (const m of ['where', 'modify', 'orderBy', 'select']) chain[m] = () => chain;
      chain.first = async () => rows[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows).then(res, rej);
      return chain;
    };
    const out = await jobCard._test.loadLastVisit(dbh, 'c1', 'lawn');
    expect(out.summary).toBe('Chinch bug outbreak');
  });
});

describe('access codes never enter the paragraph facts', () => {
  test('accessCodes keeps raw codes; clean() redacts a code typed into a note', () => {
    const prefs = { property_gate_code: '4545#', access_notes: 'Side gate, code 4545#' };
    expect(jobCard._test.accessCodes(prefs)).toEqual([{ label: 'Property gate', code: '4545#' }]);
    // A code typed into a free-text note is masked by the loader's clean()
    // before it can reach the template.
    expect(jobCard._test.petLine({ pet_details: 'Dog; gate code 4545#' })).not.toContain('4545');
    // The bare form of a stored code is the code too (Codex r11 P1): the
    // scrub catches "4545" for "4545#", as a whole token.
    expect(jobCard._test.scrubKnownCodes({ notes: 'Try 4545 first, then 4545#' }, [{ code: '4545#' }])).toEqual({ notes: 'Try [code] first, then [code]' });
    expect(jobCard._test.scrubKnownCodes('Visit 2026-09-04 at 14545 Main', [{ code: '4545#' }])).toBe('Visit 2026-09-04 at 14545 Main');
  });
  test('a known code value pasted bare into any fact string is scrubbed before grounding (Codex r6 P1)', () => {
    const facts = { entry: '4545#', issues: [{ text: 'Use 4545# at the side gate' }], lastVisit: { summary: 'Fine' }, rain7d: 0.5 };
    expect(jobCard._test.scrubKnownCodes(facts, [{ label: 'Property gate', code: '4545#' }])).toEqual({
      entry: '[code]', issues: [{ text: 'Use [code] at the side gate' }], lastVisit: { summary: 'Fine' }, rain7d: 0.5,
    });
    // Codes carrying regex metacharacters are matched literally (pre-push P0).
    expect(jobCard._test.scrubKnownCodes({ entry: 'Try 12*34 or 1234+ or (77)' }, [{ code: '12*34' }, { code: '1234+' }, { code: '(77)' }])).toEqual({ entry: 'Try [code] or [code] or [code]' });
    // Short codes are scrubbed as whole tokens (PR r2 P1): 12 on file hits "12" but not the 12 in 2026-08-12.
    expect(jobCard._test.scrubKnownCodes({ entry: 'code 12, last visit 2026-08-12, box A1' }, [{ code: '12' }, { code: 'A1' }])).toEqual({ entry: 'code [code], last visit 2026-08-12, box [code]' });
    // Case-insensitive: BLUE on file, blue in the note (PR r1 P1).
    expect(jobCard._test.scrubKnownCodes({ entry: 'say blue at the gate' }, [{ code: 'BLUE' }])).toEqual({ entry: 'say [code] at the gate' });
    // Nothing known → the object is untouched.
    expect(jobCard._test.scrubKnownCodes(facts, [])).toBe(facts);
  });
});

describe('a lawn visit at a non-primary address never gets the primary home\'s plan (Codex r12 P1)', () => {
  test('card path: alternate_address block, no lines, plan never built', async () => {
    const buildPlan = jest.fn();
    const out = await jobCard.resolveVisitProducts({ facts: { serviceId: 'svc1', isLawn: true, facts: { alternateAddress: true } }, protocols: {}, catalog: [], dbh: () => ({}), deps: { buildPlan } });
    expect(out).toEqual({ visit: null, lines: [], blocks: [{ code: 'alternate_address', message: expect.stringContaining('non-primary address') }] });
    expect(buildPlan).not.toHaveBeenCalled();
  });
});

describe('resolveVisitProducts reuses the appointment plan for lawn visits (Codex r2 P1)', () => {
  const catalog = [
    { id: 'orig', name: 'Celsius WG', rate_unit: 'oz' },
    { id: 'sub', name: 'Speedzone Southern', rate_unit: 'fl oz' },
    { id: 'hyd', name: 'Hydretain ES Plus', rate_unit: 'fl oz' },
  ];
  const plan = {
    propertyGate: { month: 'Sep', visit: 9, blocks: [{ code: 'nitrogen_blackout', severity: 'block', message: 'Nitrogen blackout is active for Manatee County.' }] },
    mixCalculator: {
      items: [{ raw: 'Celsius WG 0.113 oz', role: 'base', selected: true, product: { id: 'sub' }, mix: { amount: 12.4, amountUnit: 'fl oz' }, substitution: { originalProductName: 'Celsius WG' } }],
      conditionalOptions: [{ raw: 'Premium only: Hydretain', role: 'conditional', selected: false, product: { id: 'hyd' }, mix: { amount: 6, amountUnit: 'fl oz' }, substitution: null }],
    },
  };
  const facts = { serviceId: 'svc1', isLawn: true, strip: { program: 'Lawn Care · WaveGuard platinum' } };

  test('the plan\'s substitute, its mix and the visit stamp flow into the lines', async () => {
    const buildPlan = jest.fn().mockResolvedValue(plan);
    const out = await jobCard.resolveVisitProducts({ facts, protocols: {}, catalog, dbh: () => ({}), deps: { buildPlan } });
    expect(buildPlan).toHaveBeenCalledWith('svc1', expect.objectContaining({ db: expect.any(Function) }));
    expect(out.visit).toEqual({ month: 'Sep', visit: 9 });
    // The plan's blocking conditions ride along (Codex r8 P1).
    expect(out.blocks).toEqual([{ code: 'nitrogen_blackout', message: 'Nitrogen blackout is active for Manatee County.' }]);
    expect(out.lines).toEqual([
      expect.objectContaining({ selected: true, product: catalog[1], planMix: { amount: 12.4, amountUnit: 'fl oz' }, substitutedFor: 'Celsius WG' }),
      expect.objectContaining({ selected: false, product: catalog[2], substitutedFor: null }),
    ]);
  });

  test('a ticked "if needed" product reaches the plan and its card shows the amount under the Job rules', async () => {
    const verified = catalog.map((p) => ({ ...p, label_verified_at: '2026-08-01' }));
    // The engine moves a ticked conditional option into the planned items, as isConditionalSelected does.
    const buildPlan = jest.fn(async (id, opts) => {
      const ticked = (opts.selectedConditionalProductIds || []).includes('hyd');
      return ticked
        ? { ...plan, mixCalculator: { items: [...plan.mixCalculator.items, { ...plan.mixCalculator.conditionalOptions[0], selected: true }], conditionalOptions: [] } }
        : plan;
    });
    const cards = async (ids) => {
      const out = await jobCard.resolveVisitLines({ facts, protocols: {}, catalog: verified, dbh: () => ({}), deps: { buildPlan }, ...(ids ? { selectedConditionalProductIds: ids } : {}) });
      return jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: out.lines, verdicts: [], packSizes: {}, blocked: false });
    };
    const base = await cards();
    expect(buildPlan).toHaveBeenLastCalledWith('svc1', { db: expect.any(Function), now: expect.any(Date), strict: true });
    expect(base.find((c) => c.id === 'hyd')).toMatchObject({ conditional: true, planned: null });
    const ticked = await cards(['hyd']);
    expect(buildPlan).toHaveBeenLastCalledWith('svc1', expect.objectContaining({ selectedConditionalProductIds: ['hyd'] }));
    expect(ticked.find((c) => c.id === 'hyd')).toMatchObject({ conditional: false, planned: { amount: 6, unit: 'fl oz' } });
    // The Job rules still apply, as a warning (owner 2026-11-26): an unverified label warns beside the ticked product's amount.
    const unverified = await jobCard.resolveVisitLines({ facts, protocols: {}, catalog, dbh: () => ({}), deps: { buildPlan }, selectedConditionalProductIds: ['hyd'] });
    const [, hyd] = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: unverified.lines, verdicts: [], packSizes: {} });
    expect(hyd).toMatchObject({ planned: { amount: 6, unit: 'fl oz' }, amountNote: 'Label rate not yet verified' });
  });

  test('a product carries the label pages on file only for the exact label they were read from', async () => {
    const acelepryn = { id: 'ace', name: 'Acelepryn Insecticide', epa_reg_number: '100-1489', formulation: 'SC', label_url: 'https://www3.epa.gov/pesticides/chem_search/ppls/000100-01489-20240111.pdf' };
    const card = async (product) => (await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: [{ product, raw: 'Acelepryn', selected: true }], verdicts: [], packSizes: {} }))[0];
    expect((await card(acelepryn)).labelSections).toEqual([{ title: 'Lawn grubs', page: 21 }]);
    expect((await card({ ...acelepryn, label_url: 'https://maker.example/newer.pdf' })).labelSections).toBeUndefined();
  });

  test('only the primary lawn plan\'s "if needed" and bermuda step lines are marked for a Use tick; an add-on\'s conditional line is not', async () => {
    const cat = [
      { id: 'opt', name: 'Optional', rate_unit: 'fl oz', label_verified_at: '2026-08-01' },
      { id: 'rec', name: 'Recognition', rate_unit: 'fl oz', label_verified_at: '2026-08-01' },
      { id: 'base', name: 'Base', rate_unit: 'fl oz', label_verified_at: '2026-08-01' },
      { id: 'tet', name: 'Tetrino', rate_unit: 'fl oz', label_verified_at: '2026-08-01' },
      { id: 'prem', name: 'Premium', rate_unit: 'fl oz', label_verified_at: '2026-08-01' },
    ];
    const mix = { amount: 1, amountUnit: 'fl oz' };
    // The engine's own reasons: the bermuda step's second line is selected with the ticked one (selectStepAtomically).
    const [, rec] = require('../services/lawn-bermuda-removal').selectStepAtomically([
      { raw: 'Fus', role: 'conditional', conditional: true, bermudaStep: true, selected: true, selectionReason: 'base_or_explicit_selection', product: { id: 'fus' }, mix },
      { raw: 'Rec', role: 'conditional', conditional: true, bermudaStep: true, selected: false, selectionReason: 'conditional_not_selected', product: { id: 'rec' }, mix },
    ]);
    expect(rec.selectionReason).toBe('bermuda_step_selected_together');
    const buildPlan = jest.fn().mockResolvedValue({
      propertyGate: { month: 'Sep', visit: 9, blocks: [] },
      mixCalculator: {
        items: [{ raw: 'Base', role: 'base', conditional: false, selected: true, selectionReason: 'base_or_explicit_selection', product: { id: 'base' }, mix }, rec],
        conditionalOptions: [
          { raw: 'Opt', role: 'conditional', conditional: true, selected: false, selectionReason: 'conditional_not_selected', product: { id: 'opt' }, mix },
          // Lines the engine holds or picks by its own rule: a tick changes nothing, so no box.
          { raw: 'Tet', role: 'conditional', conditional: true, selected: false, selectionReason: 'tetrino_scout_evidence_required', fieldHold: 'tetrino_scout_evidence_required', product: { id: 'tet' }, mix },
          { raw: 'Prem', role: 'conditional', conditional: true, selected: false, selectionReason: 'premium_or_drought_prep_not_selected', product: { id: 'prem' }, mix },
        ],
      },
    });
    const out = await jobCard.resolveVisitLines({ facts, protocols: {}, catalog: cat, dbh: () => ({}), deps: { buildPlan } });
    const cards = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: out.lines, verdicts: [], packSizes: {} });
    const byId = Object.fromEntries(cards.map((c) => [c.id, c]));
    expect(byId.base).not.toHaveProperty('planOption');
    expect(byId.base).not.toHaveProperty('bermudaStep');
    expect(byId.opt).toMatchObject({ planOption: true, conditional: true });
    expect(byId.opt).not.toHaveProperty('bermudaStep');
    // A ticked step line is selected (no longer "if needed") and still takes a tick.
    expect(byId.rec).toMatchObject({ planOption: true, bermudaStep: true, conditional: false });
    // A held Tetrino line and an unpicked premium line stay cards with no amount and no box.
    for (const id of ['tet', 'prem']) {
      expect(byId[id]).toMatchObject({ conditional: true, planned: null });
      expect(byId[id]).not.toHaveProperty('planOption');
    }
    // A tree and shrub add-on's "if needed" line is conditional but never a plan option.
    const pest = await jobCard.resolveVisitLines({
      facts: { isLawn: false, serviceType: 'Quarterly Pest Control', scheduledDate: '2026-09-04', addons: [{ name: 'Tree & Shrub Care', category: 'tree_shrub' }] },
      protocols: { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Base 1 fl oz', secondary: 'Optional 1 fl oz' }] }, tree_shrub: { visits: [{ visit: 9, month: 'Sep', primary: 'Recognition 1 fl oz', secondary: 'If needed: Optional 1 fl oz' }] } },
      catalog: cat, dbh: () => ({}),
    });
    const addOnCards = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: pest.lines, verdicts: [], packSizes: {} });
    expect(addOnCards.some((c) => c.conditional)).toBe(true);
    for (const c of addOnCards) expect(c).not.toHaveProperty('planOption');
  });

  test('a Use tick on a substituted "if needed" product is matched by the original product id; the card keeps the substitute for display', async () => {
    const cat = [{ id: 'sub', name: 'Substitute', rate_unit: 'fl oz', label_verified_at: '2026-08-01' }, { id: 'opt', name: 'Optional', rate_unit: 'fl oz', label_verified_at: '2026-08-01' }];
    const mix = { amount: 1, amountUnit: 'fl oz' };
    const buildPlan = jest.fn().mockResolvedValue({
      propertyGate: { month: 'Sep', visit: 9, blocks: [] },
      mixCalculator: {
        items: [],
        conditionalOptions: [
          { raw: 'Original line', role: 'conditional', conditional: true, selected: false, selectionReason: 'conditional_not_selected', product: { id: 'sub' }, mix, substitution: { originalProductId: 'orig', originalProductName: 'Original' } },
          { raw: 'Opt line', role: 'conditional', conditional: true, selected: false, selectionReason: 'conditional_not_selected', product: { id: 'opt' }, mix },
        ],
      },
    });
    const out = await jobCard.resolveVisitLines({ facts, protocols: {}, catalog: cat, dbh: () => ({}), deps: { buildPlan } });
    const cards = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: out.lines, verdicts: [], packSizes: {} });
    expect(cards.find((c) => c.id === 'sub')).toMatchObject({ id: 'sub', name: 'Substitute', planOption: true, selectionId: 'orig' });
    expect(cards.find((c) => c.id === 'opt')).toMatchObject({ planOption: true, selectionId: 'opt' });
  });

  test('a primary "if" line (November St. Augustine) takes a Use tick on the Job tab; a soil-P branch line does not, picked or not, and an id naming a branch bag is dropped', async () => {
    const engine = require('../services/waveguard-plan-engine');
    const nov = require('../config/protocols.json').lawn.st_augustine.visits.find((v) => v.month === 'Nov').primary;
    const cat = ['atz:Atrazine 4L', 'twy:Three-Way', 'l242:LESCO 24-2-11', 'l240:LESCO 24-0-11']
      .map((pair) => pair.split(':')).map(([id, name]) => ({ id, name, rate_unit: 'fl oz', label_verified_at: '2026-08-01' }));
    const mix = { amount: 1, amountUnit: 'fl oz' };
    // The plan as the engine shapes it: selected lines in mixCalculator.items, conditional-role options beside them, and
    // every primary line under protocol.base (an unticked "if" line is there only).
    const planFor = (ids) => {
      const lines = engine.parseProtocolLines(`${nov}\n★ IF P index <80: LESCO 24-2-11\n★ IF P index ≥80: LESCO 24-0-11`, 'base');
      const planItems = engine.resolveProtocolItems(lines, cat, { selectedConditionalProductIds: ids })
        .filter((i) => i.product).map((i) => ({ ...i, product: { id: i.product.id }, mix }));
      return {
        propertyGate: { month: 'Nov', visit: 11, blocks: [] },
        protocol: { base: planItems.filter((i) => i.role === 'base'), conditional: [] },
        mixCalculator: { items: planItems.filter((i) => i.selected), conditionalOptions: planItems.filter((i) => i.role === 'conditional' && !i.selected) },
      };
    };
    const cardsFor = async (ids) => {
      const out = await jobCard.resolveVisitLines({ facts, protocols: {}, catalog: cat, dbh: () => ({}), deps: { buildPlan: jest.fn().mockResolvedValue(planFor(ids)) } });
      const cards = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-11-20' }, lines: out.lines, verdicts: [], packSizes: {} });
      return Object.fromEntries(cards.map((c) => [c.id, { box: c.planOption === true, checked: !c.conditional, amount: c.planned != null }]));
    };
    // Unticked: both weather-gated herbicides get an unchecked box and no amount; the soil-P branch the engine
    // picked (24-0-11, no soil test) is a plain card, and the branch it did not pick gets no card.
    expect(await cardsFor([])).toEqual({
      l240: { box: false, checked: true, amount: true },
      atz: { box: true, checked: false, amount: false },
      twy: { box: true, checked: false, amount: false },
    });
    // Ticked: Atrazine's box shows checked with its amount; Three-Way stays an unchecked option.
    expect(await cardsFor(['atz'])).toEqual({
      atz: { box: true, checked: true, amount: true },
      l240: { box: false, checked: true, amount: true },
      twy: { box: true, checked: false, amount: false },
    });
    // An id naming a branch bag (24-2-11, not the soil test's pick) is no box: the plan is read again without it, so the
    // soil test's bag stays and the Atrazine tick still counts. A plain tick reads the plan once.
    const buildPlan = jest.fn(async (id, opts) => planFor(opts.selectedConditionalProductIds || []));
    const read = (ids) => jobCard.resolveVisitLines({ facts, protocols: {}, catalog: cat, dbh: () => ({}), deps: { buildPlan }, selectedConditionalProductIds: ids });
    const crafted = await read(['l242', 'atz']);
    expect(buildPlan.mock.calls.map(([, opts]) => opts.selectedConditionalProductIds)).toEqual([['l242', 'atz'], ['atz']]);
    expect(crafted.lines.filter((l) => l.selected).map((l) => l.product.id).sort()).toEqual(['atz', 'l240']);
    buildPlan.mockClear();
    await read(['atz']);
    expect(buildPlan).toHaveBeenCalledTimes(1);
  });

  test('a plan failure yields no lines instead of a crash', async () => {
    const buildPlan = jest.fn().mockRejectedValue(new Error('Scheduled service not found'));
    const out = await jobCard.resolveVisitProducts({ facts, protocols: {}, catalog, dbh: () => ({}), deps: { buildPlan } });
    expect(out).toEqual({ visit: null, lines: [], blocks: [{ code: 'plan_unavailable', message: 'Lawn plan unavailable right now.' }] });
  });
});

describe('current-visit procedure uses the same authority as product resolution', () => {
  test('the booked ET month selects the procedure; old cost annotations do not reach field readers', async () => {
    const program = { name: 'Synthetic seasonal program', notes: ['Observe the marked area.', 'Add-on only; office minimum $35, never included in the base service.'], visits: [
      { visit: 1, month: 'Jan', primary: 'January-only work' },
      { visit: 9, month: 'Sep', main_goal: 'Inspect the September areas.', notes: 'Do not enter the marked-off area.', primary: 'September work ($4.20)\nRecord observations', secondary: 'If needed, take a close-up photo.' },
    ] };
    const out = await jobCard.resolveVisitProducts({ facts: { isLawn: false, serviceType: 'Tree & Shrub Care', scheduledDate: '2030-09-30' }, protocols: { tree_shrub: program }, catalog: [], dbh: () => ({}) });
    expect(out.procedure).toMatchObject({ title: 'Visit 9 · Sep', objective: 'Inspect the September areas.', visitNotes: ['Do not enter the marked-off area.'], steps: ['September work', 'Record observations'], notes: ['Observe the marked area.', 'Add-on only; office minimum [price omitted], never included in the base service.'] });
    expect(JSON.stringify(out.procedure)).not.toMatch(/January|\$/);
  });

  test.each(['active', 'draft', 'archived'])('lawn procedure respects the resolved protocol status (%s)', async status => {
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { month: 'Sep', visit: 9, trackKey: 'st_augustine' }, protocol: { objective: 'Leave the marked area untreated.', structured: {
      status, grassTrack: 'st_augustine', name: 'Synthetic lawn protocol', version: 3, window: { title: 'September inspection', goal: 'Document site conditions.', requiredTasks: ['record_site_photo'] },
    } } });
    const out = await jobCard.resolveVisitProducts({ facts: { isLawn: true, serviceId: 'synthetic-visit' }, protocols: {}, catalog: [], dbh: () => ({}), deps: { buildPlan } });
    if (status === 'active') expect(out.procedure).toMatchObject({ source: 'Published protocol · version 3', visitNotes: ['Leave the marked area untreated.'], steps: ['record site photo'] });
    else expect(out.procedure).toBeNull();
    expect(buildPlan).toHaveBeenCalledTimes(1);
  });

  test('an N visit (a gated spreader row) carries the full fertilizer safety block; a hose visit carries none', async () => {
    const { FERTILIZER_SAFETY_RULES } = require('../services/lawn-fertilizer-safety');
    const planFor = (products) => ({ propertyGate: { month: 'Feb', visit: 2, trackKey: 'st_augustine' }, protocol: { objective: 'N rate: 0.75 lb N. Spreader visit.', structured: {
      status: 'active', grassTrack: 'st_augustine', name: 'Synthetic lawn protocol', version: 3, window: { title: 'February feeding', goal: 'One spreader feeding.', requiredTasks: [] }, products,
    } } });
    const card = async (products) => (await jobCard.resolveVisitProducts({ facts: { isLawn: true, serviceId: 'synthetic-visit' }, protocols: {}, catalog: [], dbh: () => ({}), deps: { buildPlan: jest.fn().mockResolvedValue(planFor(products)) } })).procedure;
    const spreader = await card([{ productId: 'f24', gates: { targetN: '0.75 lb N/1000', fertilizerSafety: true } }]);
    expect(spreader.visitNotes).toEqual(['N rate: 0.75 lb N. Spreader visit.', `Fertilizer safety: ${FERTILIZER_SAFETY_RULES.join(' ')}`]);
    for (const rule of ['deflector shield', '10 ft fertilizer-free band', 'severe thunderstorm, flood or tropical watch or warning', 'Sweep fertilizer off driveways, sidewalks and streets', 'shared lawn/bed fertilizer map', 'North Port exception', 'Manatee BMP decal']) {
      expect(spreader.visitNotes.join(' ')).toContain(rule);
    }
    expect((await card([{ productId: 'nt', gates: { requiresZeroNP: true } }])).visitNotes).toEqual(['N rate: 0.75 lb N. Spreader visit.']);
    expect((await card([])).visitNotes).toEqual(['N rate: 0.75 lb N. Spreader visit.']);
  });

  test('property-aware N-visit cards distinguish North Port from Sarasota and carry the local setbacks', async () => {
    const { NORTH_PORT_FERTILIZER_SAFETY_RULES, SARASOTA_FERTILIZER_SAFETY_RULES } = require('../services/lawn-fertilizer-safety');
    const products = [{ productId: 'f24', gates: { targetN: '0.75 lb N/1000', fertilizerSafety: true } }];
    const planFor = (propertyGate) => ({ propertyGate: { month: 'Feb', visit: 2, trackKey: 'st_augustine', county: 'Sarasota', ...propertyGate }, protocol: { objective: 'Spreader visit.', structured: {
      status: 'active', grassTrack: 'st_augustine', name: 'Synthetic lawn protocol', version: 3, window: { title: 'Feeding', goal: 'One spreader feeding.', requiredTasks: [] }, products,
    } } });
    const card = async (propertyGate) => (await jobCard.resolveVisitProducts({
      facts: { isLawn: true, serviceId: 'synthetic-visit' },
      protocols: {},
      catalog: [],
      dbh: () => ({}),
      deps: { buildPlan: jest.fn().mockResolvedValue(planFor(propertyGate)) },
    })).procedure;

    const northPort = await card({ municipality: 'North Port' });
    expect(northPort.visitNotes).toEqual(['Spreader visit.', `Fertilizer safety: ${NORTH_PORT_FERTILIZER_SAFETY_RULES.join(' ')}`]);
    expect(northPort.visitNotes.join(' ')).toContain('April 1 through September 30');
    expect(northPort.visitNotes.join(' ')).toContain('wetland\'s 25 ft buffer');
    expect(northPort.visitNotes.join(' ')).toContain('flow channel of any swale');
    expect(northPort.visitNotes.join(' ')).toContain('at least 10 ft from a pond, stream, canal or top of a seawall');
    expect(northPort.visitNotes.join(' ')).toContain('shared lawn/bed fertilizer map');
    expect(northPort.visitNotes.join(' ')).not.toContain('June 1');

    const sarasota = await card({ municipality: 'Sarasota' });
    expect(sarasota.visitNotes).toEqual(['Spreader visit.', `Fertilizer safety: ${SARASOTA_FERTILIZER_SAFETY_RULES.join(' ')}`]);
    expect(sarasota.visitNotes.join(' ')).toContain('June 1 through September 30');
    expect(sarasota.visitNotes.join(' ')).not.toContain('April 1');

    for (const [municipality, county] of [['Englewood', 'Charlotte'], ['Sarasota', 'Manatee']]) {
      const procedure = await card({ municipality, county });
      expect(procedure.visitNotes.join(' ')).toContain(`${county} County restricts fertilizers`);
      expect(procedure.visitNotes.join(' ')).not.toContain('Sarasota County');
    }
    const shared = await card({ municipality: 'Englewood', county: null });
    expect(shared.visitNotes.join(' ')).toContain('Confirm the fertilizer rules for the service property');
  });

  test('an assessment cannot inherit a treatment procedure from its display name', async () => {
    const out = await jobCard.resolveVisitProducts({ facts: { serviceType: 'Quarterly Pest Control', serviceCategory: 'inspection', scheduledDate: '2030-09-30' }, protocols: { pest: { visits: [{ visit: 1, primary: 'Treatment step' }] } }, catalog: [] });
    expect(out.procedure).toBeUndefined();
    expect(out.lines).toEqual([]);
  });

  test('an unresolved lawn track cannot inherit the operating layer fallback procedure', async () => {
    const buildPlan = async () => ({ propertyGate: { month: 'Sep', trackKey: null }, protocol: { structured: { status: 'active', grassTrack: 'st_augustine', window: { title: 'Default track' } } } });
    const out = await jobCard.resolveVisitProducts({ facts: { isLawn: true, serviceId: 'synthetic-visit' }, protocols: {}, catalog: [], dbh: () => ({}), deps: { buildPlan } });
    expect(out.procedure).toBeNull();
  });
});

describe('isTankMixable', () => {
  const { isTankMixable } = jobCard._test;
  test('granular, bait and dry-weight products stay out of the tank', () => {
    expect(isTankMixable({ name: 'Headway G', rate_unit: 'lb' })).toBe(false);
    expect(isTankMixable({ name: 'Headway G', rate_unit: 'oz' })).toBe(false);
    expect(isTankMixable({ name: 'Espoma Palm-tone', category: 'fertilizer', application_method: 'granular', rate_unit: 'oz' })).toBe(false);
    expect(isTankMixable({ name: 'Advion Ant Gel', category: 'bait', application_method: 'bait_placement', rate_unit: 'g' })).toBe(false);
  });
  test('liquids and wettable granules mix', () => {
    expect(isTankMixable({ name: 'Celsius WG', category: 'herbicide', rate_unit: 'oz' })).toBe(true);
    expect(isTankMixable({ name: 'LESCO K-Flow 0-0-25', category: 'fertilizer', rate_unit: 'fl oz' })).toBe(true);
  });
});

describe('mixForProduct', () => {
  // Generic knex-chain stub: every builder method returns the chain, the
  // terminal (.first / await) resolves the table's fixture.
  const makeDb = (fixtures) => Object.assign((table) => {
    const rows = fixtures[String(table).split(" as ")[0]] ?? [];
    const chain = {};
    for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
    chain.first = async () => rows[0] ?? null;
    chain.catch = (fn) => Promise.resolve(rows).catch(fn);
    chain.then = (res, rej) => Promise.resolve(rows).then(res, rej);
    return chain;
  }, { raw: (sql) => sql });
  const product = { id: 'p1', name: 'Celsius WG', default_rate_per_1000: 0.113, rate_unit: 'oz', label_verified_at: '2026-07-12' };

  const visit = { customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Quarterly Pest Control', assigned_equipment_system_id: null, assigned_calibration_id: null };
  const lawnVisit = { ...visit, service_type: 'WaveGuard Lawn Care' };
  const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110, system_name: 'Rig' };
  const at = { now: new Date('2026-09-04T12:00:00Z') };

  const approve = () => jest.fn().mockResolvedValue({ blocks: [], warnings: [] });

  test.each([
    ['2026-09-05', 27.4, -82.5, false, 'Judged on the visit day'],
    ['2026-09-04', null, null, false, 'No property pin on file — no forecast'],
    ['2026-09-04', 27.4, -82.5, true, 'Current EPA label could not be verified — try again'],
  ])('mix source checks run only when the verdict can use them (%s, %s)', async (date, lat, lng, shouldCheck, reason) => {
    const sourceCheck = require('../services/epa-product-label').checkEpaSource;
    sourceCheck.mockReset().mockResolvedValue({ status: 'unavailable', checkedAt: 0 });
    process.env.GATE_LABEL_PIPELINE = 'true';
    try {
      const reviewed = { ...product, name: 'Synthetic label product', epa_reg_number: '123-456', formulation: 'SC' };
      reviewed.label_weather_review = { active: { status: 'approved', source: { registration: '123-456' }, productSnapshot: require('../services/product-label-weather').labelProductSnapshot(reviewed), facts: {} } };
      const dbh = makeDb({ scheduled_services: [{ ...visit, scheduled_date: date, latitude: lat, longitude: lng }], products_catalog: [reviewed], equipment_calibrations: [live] });
      const out = await jobCard.mixForProduct('p1', 1, { serviceId: 'svc1', dbh, ...at, deps: { getHourly: jest.fn().mockResolvedValue([]) } });
      expect(sourceCheck).toHaveBeenCalledTimes(shouldCheck ? 1 : 0);
      expect(out.sprayCheck).toMatchObject({ verdict: 'unknown', reason });
    } finally { delete process.env.GATE_LABEL_PIPELINE; }
  });

  test('a categoryless visit with no protocol card gets the searched dose with the no-protocol warning; a categoryless general pest visit is judged as before (owner pick D18; owner 2026-11-26: warned, never blocked)', async () => {
    const noCard = 'No treatment protocol for this visit (no catalog identity)';
    const search = async (serviceType) => {
      const dbh = makeDb({ scheduled_services: [{ ...visit, service_type: serviceType, service_category: null, service_key: null }], products_catalog: [product], equipment_calibrations: [live] });
      return jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), evaluateApprovals: approve() }, ...at });
    };
    expect((await search('Barrier Treatment')).warnings).toContain(noCard);
    expect((await search('Wildlife Trapping')).warnings).toContain(noCard);
    expect((await search('Quarterly Pest Control')).warnings || []).not.toContain(noCard);
  });

  test('a categoryless (legacy/manual) misting-system visit gets the searched dose with a no-protocol warning (Codex #4779 r8 P1, owner 2026-11-26)', async () => {
    const mistingVisit = { ...visit, service_type: 'Mosquito Misting System Service', service_category: null, service_key: null };
    const dbh = makeDb({ scheduled_services: [mistingVisit], products_catalog: [product], equipment_calibrations: [live] });
    const out = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), evaluateApprovals: approve() }, ...at });
    expect(out.amount).toBe(6.215);
    expect(out.warnings).toContain('No treatment protocol for this visit (no catalog identity)');
  });

  test('the Tank search gives no SpeedZone Southern amount on St. Augustine until the variety is on file as one it may go on', async () => {
    const grass = jest.spyOn(require('../services/lawn-product-grass-warnings'), 'loadVisitGrassProfile');
    const search = async (profile, name = 'SpeedZone Southern', booked = lawnVisit) => {
      grass.mockResolvedValue({ otherGrasses: [], ...profile });
      const dbh = makeDb({ scheduled_services: [booked], products_catalog: [{ ...product, name }], equipment_calibrations: [live] });
      return jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn().mockResolvedValue({ propertyGate: { blocks: [] } }), evaluateApprovals: approve() }, ...at });
    };
    try {
      for (const profile of [{ grassType: 'st_augustine' }, { grassType: null }, { grassType: 'st_augustine', cultivar: 'Floratam' }]) {
        expect(await search(profile)).toMatchObject({ amount: null, ratePer1000: null, reason: expect.stringMatching(/^Not on /) });
      }
      for (const profile of [{ grassType: 'st_augustine', cultivar: 'Common' }, { grassType: 'bermuda' }]) expect((await search(profile)).amount).toBe(6.215);
      expect((await search({ grassType: 'st_augustine' }, 'Celsius WG')).amount).toBe(6.215);
    } finally { grass.mockRestore(); }
  });

  test('the Tank search builds the plan with the same Use ticks as the card', async () => {
    const dbh = makeDb({ scheduled_services: [lawnVisit], products_catalog: [product], equipment_calibrations: [live] });
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [] } });
    await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals: approve() }, selectedConditionalProductIds: ['opt'], ...at });
    expect(buildPlan).toHaveBeenLastCalledWith('svc1', expect.objectContaining({ selectedConditionalProductIds: ['opt'] }));
    await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals: approve() }, ...at });
    expect(buildPlan.mock.calls.at(-1)[1]).not.toHaveProperty('selectedConditionalProductIds');
  });

  test('a lawn visit whose plan is blocked still gets the searched dose, with a warning (Codex r11 P1, owner 2026-11-26)', async () => {
    const dbh = makeDb({ scheduled_services: [lawnVisit], products_catalog: [product], equipment_calibrations: [live] });
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [{ code: 'nitrogen_blackout', message: 'Nitrogen blackout is active.' }] } });
    const evaluateApprovals = approve();
    const out = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals }, ...at });
    expect(out).toMatchObject({ amount: 6.215, planBlocks: [{ code: 'nitrogen_blackout', message: 'Nitrogen blackout is active.' }] });
    expect(out.warnings).toContain(out.planBlocks[0].message);
    // A plan that fails to build is a block too.
    buildPlan.mockRejectedValue(new Error('boom'));
    expect((await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals }, ...at })).planBlocks[0].code).toBe('plan_unavailable');
    // A pest visit never builds the plan nor runs approvals.
    const pest = makeDb({ scheduled_services: [visit], products_catalog: [product], equipment_calibrations: [live] });
    buildPlan.mockClear(); evaluateApprovals.mockClear();
    expect((await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh: pest, deps: { buildPlan, evaluateApprovals }, ...at })).amount).toBe(6.215);
    expect(buildPlan).not.toHaveBeenCalled();
    expect(evaluateApprovals).not.toHaveBeenCalled();
  });


  test('a lawn visit at a non-primary address gets no plan, and a searched dose with a warning (Codex r12 P1, owner 2026-11-26)', async () => {
    const dbh = makeDb({ scheduled_services: [{ ...lawnVisit, address_diverges: true }], products_catalog: [product], equipment_calibrations: [live] });
    const buildPlan = jest.fn();
    const out = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals: approve() }, ...at });
    expect(out).toMatchObject({ amount: 6.215, planBlocks: [{ code: 'alternate_address' }] });
    expect(out.warnings).toContain(out.planBlocks[0].message);
    expect(buildPlan).not.toHaveBeenCalled();
  });

  test('a base line the resolver left unselected is warned by the search beside the catalog-rate dose (Codex r9 P1, owner 2026-11-26)', async () => {
    const dbh = makeDb({ scheduled_services: [lawnVisit], products_catalog: [product], equipment_calibrations: [live] });
    const loser = { raw: 'Fertilizer branch B', role: 'base', selected: false, selectionReason: 'mutually_exclusive_branch_not_selected', product: { id: 'p1' } };
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [] }, protocol: { base: [loser], conditional: [] }, mixCalculator: { items: [], conditionalOptions: [] } });
    const evaluateApprovals = approve();
    const out = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals }, ...at });
    expect(out).toMatchObject({ amount: 6.215, planBlocks: [{ code: 'base_not_selected' }] });
    expect(out.warnings).toContain('Not the fertilizer branch this property\'s plan selected');
    // PREMIUM_ONLY on an ineligible plan names its own reason; an unknown reason warns too.
    buildPlan.mockResolvedValue({ propertyGate: { blocks: [] }, protocol: { base: [{ ...loser, selectionReason: 'premium_or_drought_prep_not_selected' }] }, mixCalculator: { items: [], conditionalOptions: [] } });
    expect((await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals }, ...at })).warnings).toContain('Premium-only line, not on this plan');
    buildPlan.mockResolvedValue({ propertyGate: { blocks: [] }, protocol: { base: [{ ...loser, selectionReason: 'other' }] }, mixCalculator: { items: [], conditionalOptions: [] } });
    const unknownReason = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals }, ...at });
    expect(unknownReason.amount).toBe(6.215);
    expect(unknownReason.warnings).toContain('Not selected by this visit\'s plan');
    // The same product on a selected line (a winning branch) doses at the plan's rate.
    buildPlan.mockResolvedValue({ propertyGate: { blocks: [] }, protocol: { base: [loser, { ...loser, selected: true }] }, mixCalculator: { items: [{ product: { id: 'p1' }, selected: true, mix: { ratePer1000: 0.2, rateUnit: 'oz' } }], conditionalOptions: [] } });
    expect(await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals }, ...at })).toMatchObject({ amount: 11, rateSource: 'plan', planBlocks: [] });
  });

  test('an off-plan searched product still faces the plan\'s guards (Codex r13 + r14 P1)', async () => {
    const urea = { id: 'n1', name: 'Urea 46-0-0', category: 'fertilizer', analysis_n: 46, analysis_p: 0, default_rate_per_1000: 2, rate_unit: 'lb' };
    const windows = [{ jurisdictionName: 'Manatee County', restrictedNitrogen: true, restrictedPhosphorus: false }];
    const cleanPlan = { propertyGate: { blocks: [], activeOrdinanceWindows: windows }, mixCalculator: { items: [], conditionalOptions: [] } };
    const buildPlan = jest.fn().mockResolvedValue(cleanPlan);
    const dbh = (rows) => makeDb({ scheduled_services: [lawnVisit], products_catalog: rows, equipment_calibrations: [live] });
    // Ordinance blackout on an off-plan nitrogen product.
    const n = await jobCard.mixForProduct('n1', 110, { serviceId: 'svc1', dbh: dbh([urea]), deps: { buildPlan, evaluateApprovals: approve() }, ...at });
    // Urea is dry (lb): no tank amount exists, and the blackout rides beside that as a warning (owner 2026-11-26).
    expect(n).toMatchObject({ amount: null, ratePer1000: 2, planBlocks: [{ code: 'nitrogen_blackout' }] });
    expect(n.warnings.join(' ')).toContain('Nitrogen blackout');
    // The manager-approval engine judges the searched product (off-protocol,
    // conditional, PGR, max rate, rotation) with the visit's plan and rate.
    const evaluateApprovals = jest.fn().mockResolvedValue({ blocks: [{ code: 'off_protocol_product', message: 'Celsius WG is not part of the current WaveGuard protocol card.' }], warnings: [] });
    const off = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh: dbh([product]), deps: { buildPlan, evaluateApprovals }, ...at });
    expect(off).toMatchObject({ amount: 6.215, planBlocks: [{ code: 'off_protocol_product' }] });
    expect(off.warnings).toContain('Celsius WG is not part of the current WaveGuard protocol card.');
    expect(evaluateApprovals).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ plan: cleanPlan, products: [{ productId: 'p1', name: 'Celsius WG', rate: 0.113, rateUnit: 'oz' }] }));
    // Approved by every guard → doses normally under the same plan.
    expect((await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh: dbh([product]), deps: { buildPlan, evaluateApprovals: approve() }, ...at })).amount).toBe(6.215);
    // A chemical-group repeat is a warning (owner 2026-10-09, "show the mix amount"): the amount is given and the
    // finding stays in planBlocks. Any other finding beside it is a warning too (owner 2026-11-26): the amount is always given.
    const repeat = { code: 'repeat_hrac_group', message: 'Celsius WG repeats HRAC 2; last matching application was Celsius WG on 2026-03-01.' };
    const fracRepeat = { code: 'fungicide_frac_rotation_approval', message: 'Celsius WG repeats FRAC 11; last matching application was Artavia on 2026-03-01.' };
    // A label's limit on applications in a row (a third Velista) is shown the same way: beside the amount, not in place of it.
    const thirdInARow = { code: 'successive_application_limit', message: "Celsius WG was the lawn's last 2 fungicide applications (2026-10-06, 2026-11-03). Its label allows no more than 2 in a row: use a fungicide of another group." };
    for (const finding of [repeat, fracRepeat, thirdInARow]) {
      const warned = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh: dbh([product]), deps: { buildPlan, evaluateApprovals: jest.fn().mockResolvedValue({ blocks: [finding], warnings: [] }) }, ...at });
      expect(warned).toMatchObject({ amount: 6.215, rotationWarnings: [finding.message], planBlocks: [{ code: finding.code, message: finding.message }] });
    }
    const both = jest.fn().mockResolvedValue({ blocks: [repeat, { code: 'off_protocol_product', message: 'Celsius WG is not part of the current WaveGuard protocol card.' }], warnings: [] });
    expect(await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh: dbh([product]), deps: { buildPlan, evaluateApprovals: both }, ...at }))
      .toMatchObject({ amount: 6.215, warnings: ['Celsius WG is not part of the current WaveGuard protocol card.'], useNotes: [], rotationWarnings: [repeat.message], planBlocks: [{ code: 'repeat_hrac_group' }, { code: 'off_protocol_product' }] });
    // A product that repeats two groups (Headway: FRAC 3 and FRAC 11) shows both warnings.
    const two = jest.fn().mockResolvedValue({ blocks: [fracRepeat, { ...fracRepeat, message: 'Celsius WG repeats FRAC 3; last matching application was Gravex on 2026-03-01.' }], warnings: [] });
    expect((await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh: dbh([product]), deps: { buildPlan, evaluateApprovals: two }, ...at })).rotationWarnings)
      .toEqual([fracRepeat.message, 'Celsius WG repeats FRAC 3; last matching application was Gravex on 2026-03-01.']);
    // A failed approval read is not a group repeat: it warns with its own block, and the amount still shows (owner 2026-11-26).
    const failed = jest.fn().mockRejectedValue(new Error('rotation read failed'));
    const unavailable = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh: dbh([product]), deps: { buildPlan, evaluateApprovals: failed }, ...at });
    expect(unavailable.amount).toBe(6.215);
    expect(unavailable.planBlocks[0].code).toBe('approvals_unavailable');
    expect(unavailable.warnings).toHaveLength(1);
  });

  test('a per-gallon pest product dilutes straight into the tank, range and all (PR r1 P2)', async () => {
    const demand = { id: 'd', name: 'Demand CS', category: 'insecticide', default_rate_per_1000: null, rate_unit: null, default_rate: '0.2-0.8', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const dbh = makeDb({ scheduled_services: [visit], products_catalog: [demand], equipment_calibrations: [] });
    const out = await jobCard.mixForProduct('d', 110, { serviceId: 'svc1', dbh, ...at });
    expect(out).toMatchObject({ amount: 22, amountMax: 88, unit: 'fl_oz', gallons: 110, basis: 'per_gallon', reason: null, ratePerGallon: { lo: 0.2, hi: 0.8, unit: 'fl_oz' }, rateVerified: true });
    expect((await jobCard.mixForProduct('d', 1, { serviceId: 'svc1', dbh, ...at })).amount).toBe(0.2);
  });

  test('a product the lawn plan resolved is dosed at the plan\'s rate, not the catalog default (Codex r12 P1)', async () => {
    const dbh = makeDb({ scheduled_services: [lawnVisit], products_catalog: [product], equipment_calibrations: [live] });
    // Saved substitution override: 0.2 oz/1,000 instead of the catalog's 0.113.
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [] }, mixCalculator: { items: [{ product: { id: 'p1' }, mix: { ratePer1000: 0.2, rateUnit: 'oz' } }], conditionalOptions: [] } });
    const out = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals: approve() }, ...at });
    expect(out).toMatchObject({ amount: 11, ratePer1000: 0.2, rateSource: 'plan' });
    // Not on the plan → catalog rate.
    buildPlan.mockResolvedValue({ propertyGate: { blocks: [] }, mixCalculator: { items: [], conditionalOptions: [] } });
    expect(await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals: approve() }, ...at })).toMatchObject({ amount: 6.215, rateSource: 'catalog' });
  });

  test('a v13 spot row (Arena in the May and June windows) is dosed at its own rate over its own carrier: a 4-gallon fill is 1,000 sq ft and 0.147 oz; a row with no carrier falls back as before', async () => {
    const arena = { id: 'p1', name: 'Arena 50 WDG', category: 'insecticide', default_rate_per_1000: 0.29, rate_unit: 'oz', label_verified_at: '2026-07-12' };
    const planWith = (spot, windowCarrier = 1) => jest.fn().mockResolvedValue({
      propertyGate: { blocks: [] },
      mixCalculator: { carrierGalPer1000: windowCarrier, items: [], conditionalOptions: [{ product: { id: 'p1' }, selected: false, spot }] },
    });
    const dose = (rows, buildPlan) => jobCard.mixForProduct('p1', 4, { serviceId: 'svc1', dbh: makeDb({ scheduled_services: [lawnVisit], products_catalog: [arena], equipment_calibrations: rows }), deps: { buildPlan, evaluateApprovals: approve() }, ...at });
    const row = { ratePer1000: 0.147, rateUnit: 'oz', carrierGalPer1000: 4 };
    // May and June windows carry 1 gal per 1,000 sq ft; the rig (2 gal) is not the product's carrier either.
    for (const [month, windowCarrier] of [['May', 1], ['June', 1]]) {
      for (const rig of [[], [live]]) {
        const out = await dose(rig, planWith(row, windowCarrier));
        expect({ month, rig: rig.length, amount: out.amount, unit: out.unit, coversSqft: out.coversSqft, ratePer1000: out.ratePer1000 }).toEqual({ month, rig: rig.length, amount: 0.147, unit: 'oz', coversSqft: 1000, ratePer1000: 0.147 });
      }
    }
    // No carrier on the row: the window's carrier (no rig) or the rig's, as before.
    const noCarrier = { ratePer1000: 0.147, rateUnit: 'oz', carrierGalPer1000: null };
    expect(await dose([], planWith(noCarrier, 1))).toMatchObject({ amount: 0.588, coversSqft: 4000 });
    expect(await dose([live], planWith(noCarrier, 1))).toMatchObject({ amount: 0.294, coversSqft: 2000 });
    // A spot row with no stated rate keeps the catalog rate over the usual carrier.
    expect(await dose([live], planWith({ ratePer1000: null, rateUnit: null, carrierGalPer1000: 4 }))).toMatchObject({ amount: 0.58, ratePer1000: 0.29 });
  });

  test('a rig pick doses a full tank of that rig on its own carrier and volume; without one the visit\'s rig resolves as the card does', async () => {
    const tank1 = { id: 'cal-1', equipment_system_id: 'sys-1', system_type: 'tank', system_name: 'Tank #1', carrier_gal_per_1000: 2, calibration_status: 'field_verified', tank_capacity_gal: '110.00' };
    const backpack = { id: 'cal-3', equipment_system_id: 'sys-3', system_type: 'backpack', system_name: 'FlowZone', carrier_gal_per_1000: 1.33, calibration_status: 'estimated_not_field_verified', tank_capacity_gal: '4.00' };
    const systems = [{ id: 'sys-1', name: 'Tank #1', system_type: 'tank', tank_capacity_gal: '110.00' }, { id: 'sys-3', name: 'FlowZone', system_type: 'backpack', tank_capacity_gal: '4.00' }];
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [] }, mixCalculator: { items: [], conditionalOptions: [], carrierGalPer1000: 1 } });
    const opts = { serviceId: 'svc1', dbh: makeDb({ scheduled_services: [lawnVisit], products_catalog: [product], equipment_calibrations: [backpack, tank1], equipment_systems: systems }), deps: { buildPlan, evaluateApprovals: approve() }, ...at };
    // No pick: the tank rig decides and the backpack never does, exactly as the card.
    expect(await jobCard.mixForProduct('p1', 110, opts)).toMatchObject({ amount: 6.215, gallons: 110, coversSqft: 55000, rig: null, tank: { source: 'rig', systemName: 'Tank #1', tankCapacityGal: 110 } });
    // The backpack pick: 0.113 oz/1,000 at ITS 1.33 gal/1,000 over ITS 4 gal — not the truck's 2.0. The answer names the rig it was computed for.
    expect(await jobCard.mixForProduct('p1', null, { ...opts, equipmentSystemId: 'sys-3' }))
      .toMatchObject({ amount: 0.3398, gallons: 4, coversSqft: 3008, rig: { equipmentSystemId: 'sys-3', name: 'FlowZone', tankCapacityGal: 4 }, tank: { source: 'rig', carrierGalPer1000: 1.33, tankCapacityGal: 4, systemName: 'FlowZone' } });
    // A per-gallon dilution fills the picked rig's volume.
    const demand = { id: 'd', name: 'Demand CS', category: 'insecticide', default_rate_per_1000: null, rate_unit: null, default_rate: '0.2-0.8', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    expect(await jobCard.mixForProduct('d', null, { serviceId: 'svc1', dbh: makeDb({ scheduled_services: [visit], products_catalog: [demand], equipment_calibrations: [backpack, tank1], equipment_systems: systems }), equipmentSystemId: 'sys-3', ...at }))
      .toMatchObject({ amount: 0.8, amountMax: 3.2, gallons: 4, basis: 'per_gallon' });
    // A pick that is no longer an active rig is not found.
    expect(await jobCard.mixForProduct('p1', null, { ...opts, equipmentSystemId: 'sys-gone' })).toBeNull();
  });

  test('mixForProduct enforces service-line rig scope and doses mist_blower on its full tank', async () => {
    const invatech = { id: 'sys-inv', name: 'Invatech Italia Mister Duster', system_type: 'mist_blower', tank_capacity_gal: '3.70' };
    const flowzone = { id: 'sys-fz', name: 'FlowZone Typhoon 3.0 #1', system_type: 'backpack', tank_capacity_gal: '4.00' };
    const demand = { id: 'd', name: 'Demand CS', category: 'insecticide', default_rate_per_1000: null, rate_unit: null, default_rate: '0.2-0.8', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const mosquitoVisit = { ...visit, id: 'svc-mosq', service_type: 'Mosquito Control' };
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [] }, mixCalculator: { items: [], conditionalOptions: [], carrierGalPer1000: 1 } });

    // Unassigned mist blower is rejected on lawn and pest visits.
    expect(await jobCard.mixForProduct('d', null, {
      serviceId: 'svc1',
      dbh: makeDb({ scheduled_services: [lawnVisit], products_catalog: [demand], equipment_calibrations: [], equipment_systems: [flowzone, invatech] }),
      deps: { buildPlan, evaluateApprovals: approve() },
      equipmentSystemId: 'sys-inv',
      ...at,
    })).toBeNull();
    expect(await jobCard.mixForProduct('d', null, {
      serviceId: 'svc1',
      dbh: makeDb({ scheduled_services: [visit], products_catalog: [demand], equipment_calibrations: [], equipment_systems: [flowzone, invatech] }),
      equipmentSystemId: 'sys-inv',
      ...at,
    })).toBeNull();

    // On a mosquito visit the Invatech doses its full 3.7-gallon tank (owner 2026-12-26).
    expect(await jobCard.mixForProduct('d', null, {
      serviceId: 'svc-mosq',
      dbh: makeDb({ scheduled_services: [mosquitoVisit], products_catalog: [demand], equipment_calibrations: [], equipment_systems: [flowzone, invatech] }),
      equipmentSystemId: 'sys-inv',
      ...at,
    })).toMatchObject({
      amount: 0.74,
      amountMax: 2.96,
      gallons: 3.7,
      basis: 'per_gallon',
      rig: { equipmentSystemId: 'sys-inv', name: 'Invatech Italia Mister Duster', tankCapacityGal: 3.7 },
    });

    // Explicitly assigned mist blower (by system id or calibration-only assignment) remains permitted.
    expect(await jobCard.mixForProduct('d', null, {
      serviceId: 'svc-assigned-inv',
      dbh: makeDb({ scheduled_services: [{ ...visit, id: 'svc-assigned-inv', assigned_equipment_system_id: 'sys-inv' }], products_catalog: [demand], equipment_calibrations: [], equipment_systems: [flowzone, invatech] }),
      equipmentSystemId: 'sys-inv',
      ...at,
    })).toMatchObject({ amount: 0.74, amountMax: 2.96, gallons: 3.7 });

    const invCal = { id: 'cal-inv', equipment_system_id: 'sys-inv', system_type: 'mist_blower', system_name: 'Invatech Italia Mister Duster', carrier_gal_per_1000: 1, calibration_status: 'field_verified', tank_capacity_gal: '3.70' };
    expect(await jobCard.mixForProduct('d', null, {
      serviceId: 'svc-cal-only-inv',
      dbh: makeDb({ scheduled_services: [{ ...visit, id: 'svc-cal-only-inv', assigned_calibration_id: 'cal-inv' }], products_catalog: [demand], equipment_calibrations: [invCal], equipment_systems: [flowzone, invatech] }),
      equipmentSystemId: 'sys-inv',
      ...at,
    })).toMatchObject({ amount: 0.74, amountMax: 2.96, gallons: 3.7, rig: { equipmentSystemId: 'sys-inv', tankCapacityGal: 3.7 } });

    // A 3-sprayer field-guide product (TriStar: B&G, FlowZone, truck rig) still warns when an assigned mist blower is picked.
    const protocols = require('../config/protocols.json');
    const tristar = { id: 'ts-tri', name: 'TriStar 8.5 SL', epa_reg_number: '8033-106-1001', category: 'insecticide', default_rate_per_1000: null, rate_unit: null, default_rate: '0.16-0.25', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const tsVisit = { ...visit, id: 'svc-ts-inv', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', service_key: 'tree_shrub_care', scheduled_date: '2026-04-15', assigned_equipment_system_id: 'sys-inv' };
    const triOut = await jobCard.mixForProduct('ts-tri', null, {
      serviceId: 'svc-ts-inv',
      dbh: makeDb({ scheduled_services: [tsVisit], products_catalog: [tristar], equipment_calibrations: [invCal], equipment_systems: [flowzone, invatech] }),
      deps: { buildPlan: jest.fn(), protocols },
      equipmentSystemId: 'sys-inv',
      now: new Date('2026-04-14T14:00:00Z'),
    });
    expect(triOut.warnings.join(' ')).toMatch(/Invatech Italia Mister Duster is not allowed for TriStar 8\.5 SL/i);
    expect(triOut.useNotes.join(' ')).toMatch(/Invatech Italia Mister Duster is not allowed for TriStar 8\.5 SL/i);
  });

  test('a rig pick with no calibration the viewer may use fills the rig\'s volume on the protocol carrier (Codex r1 P1 + P2)', async () => {
    const tank1 = { id: 'cal-1', equipment_system_id: 'sys-1', system_type: 'tank', system_name: 'Tank #1', carrier_gal_per_1000: 2, calibration_status: 'field_verified', tank_capacity_gal: '110.00' };
    // The backpack's only calibration is another technician's.
    const theirs = { id: 'cal-4', equipment_system_id: 'sys-3', technician_id: 'tech-2', system_type: 'backpack', system_name: 'FlowZone', carrier_gal_per_1000: 1.33, calibration_status: 'estimated_not_field_verified', tank_capacity_gal: '4.00' };
    const systems = [{ id: 'sys-1', name: 'Tank #1', system_type: 'tank', tank_capacity_gal: '110.00' }, { id: 'sys-3', name: 'FlowZone', system_type: 'backpack', tank_capacity_gal: '4.00' }];
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [] }, mixCalculator: { items: [], conditionalOptions: [], carrierGalPer1000: 1 } });
    const opts = { serviceId: 'svc1', dbh: makeDb({ scheduled_services: [lawnVisit], products_catalog: [product], equipment_calibrations: [theirs, tank1], equipment_systems: systems }), deps: { buildPlan, evaluateApprovals: approve() }, equipmentSystemId: 'sys-3', ...at };
    // tech-1 never rides tech-2's pace: 4 gal on the protocol's 1 gal/1,000.
    expect(await jobCard.mixForProduct('p1', null, { ...opts, technicianId: 'tech-1' }))
      .toMatchObject({ amount: 0.452, gallons: 4, coversSqft: 4000, rig: { equipmentSystemId: 'sys-3', tankCapacityGal: 4 }, tank: { source: 'protocol_default', carrierGalPer1000: 1 } });
    // The owner (admin) doses on it; so does the technician it belongs to.
    expect(await jobCard.mixForProduct('p1', null, opts)).toMatchObject({ amount: 0.3398, tank: { source: 'rig', carrierGalPer1000: 1.33 } });
    expect(await jobCard.mixForProduct('p1', null, { ...opts, technicianId: 'tech-2' })).toMatchObject({ amount: 0.3398, tank: { source: 'rig' } });
    // A deactivated calibration leaves the rig fillable on the protocol carrier.
    expect(await jobCard.mixForProduct('p1', null, { ...opts, dbh: makeDb({ scheduled_services: [lawnVisit], products_catalog: [product], equipment_calibrations: [tank1], equipment_systems: systems }) }))
      .toMatchObject({ amount: 0.452, gallons: 4, tank: { source: 'protocol_default' } });
  });

  test('no visit row → null, never a dose from an unassigned rig (Codex r9 P1)', async () => {
    const dbh = makeDb({
      products_catalog: [product],
      equipment_calibrations: [{ carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110, system_name: 'Rig' }],
    });
    expect(await jobCard.mixForProduct('p1', 110, { serviceId: 'svc-missing', dbh, now: new Date('2026-09-04T12:00:00Z') })).toBeNull();
    expect(await jobCard.mixForProduct('p1', 110, { dbh, now: new Date('2026-09-04T12:00:00Z') })).toBeNull();
  });


  test('granular product → no tank amount even on a live rig, its label rate shows beside the warning (Codex r1 P1, owner 2026-11-26)', async () => {
    const dbh = makeDb({
      scheduled_services: [visit],
      products_catalog: [{ id: 'hg', name: 'Headway G', default_rate_per_1000: 3, rate_unit: 'lb', label_verified_at: null }],
      equipment_calibrations: [{ carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110, system_name: 'Rig' }],
    });
    const out = await jobCard.mixForProduct('hg', 110, { serviceId: 'svc1', dbh, now: new Date('2026-09-04T12:00:00Z') });
    expect(out).toMatchObject({ amount: null, tankMixable: false, reason: 'Not a tank mix — apply as labeled', ratePer1000: 3, tank: { calibrated: true } });
    expect(out.warnings).toContain('Not a tank mix — apply as labeled');
    expect(out.useNotes).toContain('Not a tank mix — apply as labeled');
  });

  test('an unverified label rate still gets the dose on either basis, with a warning (PR r2 P1, owner 2026-11-26)', async () => {
    const dbh = makeDb({ scheduled_services: [visit], products_catalog: [{ ...product, label_verified_at: null }], equipment_calibrations: [live] });
    expect(await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, ...at })).toMatchObject({ amount: 6.215, warnings: ['Label rate not yet verified'], rateVerified: false });
    const gal = makeDb({ scheduled_services: [visit], products_catalog: [{ id: 'd', name: 'Demand CS', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal', label_verified_at: null }], equipment_calibrations: [] });
    const perGallon = await jobCard.mixForProduct('d', 110, { serviceId: 'svc1', dbh: gal, ...at });
    expect(perGallon.amount).toBe(22);
    expect(perGallon.warnings).toContain('Label rate not yet verified');
  });

  test('live calibration → amount for 110 gal', async () => {
    const dbh = makeDb({
      scheduled_services: [visit],
      products_catalog: [product],
      equipment_calibrations: [{ carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110, system_name: 'Rig' }],
    });
    const out = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, now: new Date('2026-09-04T12:00:00Z') });
    expect(out).toMatchObject({ amount: 6.215, unit: 'oz', gallons: 110, rateVerified: true, tankMixable: true });
  });
});

describe('PR review r4', () => {
  const failing = (fail, rows = []) => {
    const chain = {};
    for (const m of ['where', 'whereNotIn', 'orderBy', 'select', 'limit', 'modify', 'whereIn']) chain[m] = () => chain;
    chain.orderByRaw = (sql) => { chain.orderByRawSql = sql; return chain; };
    chain.catch = (fn) => (fail ? Promise.resolve(fn(new Error('db down'))) : Promise.resolve(rows));
    return chain;
  };

  test('open requests are read urgent-first so the three-row cutoff never hides an urgent one (hook P1)', async () => {
    const chains = {};
    const dbh = (table) => { chains[table] = failing(false); return chains[table]; };
    await jobCard._test.loadOpenIssues(dbh, 'c1');
    expect(chains.service_requests.orderByRawSql).toBe("CASE WHEN urgency = 'urgent' THEN 0 ELSE 1 END");
  });

  test('the searched dose runs the approval engine strict; a failed approval read warns beside the dose (hook P1, owner 2026-11-26)', async () => {
    const { mixForProduct } = jobCard;
    const visit = { id: 'svc1', customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'WaveGuard Lawn Care', assigned_equipment_system_id: null, assigned_calibration_id: null };
    const product = { id: 'p1', name: 'Celsius WG', default_rate_per_1000: 0.113, rate_unit: 'oz', label_verified_at: '2026-08-01' };
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    const fixtures = { scheduled_services: [visit], products_catalog: [product], equipment_calibrations: [live], distributor_product_map: [] };
    const dbh = Object.assign((table) => {
      const rows = fixtures[String(table).split(' as ')[0]] || [];
      const chain = {};
      for (const m of ['where', 'whereIn', 'whereNotNull', 'whereNull', 'orderBy', 'select', 'modify', 'andWhere', 'join', 'leftJoin', 'limit']) chain[m] = () => chain;
      chain.first = () => Promise.resolve(rows[0] || null);
      chain.then = (res, rej) => Promise.resolve(rows).then(res, rej);
      chain.catch = (fn) => Promise.resolve(rows).catch(fn);
      return chain;
    }, { raw: (sql) => sql });
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [] }, mixCalculator: { items: [] } });
    const evaluateApprovals = jest.fn().mockRejectedValue(new Error('rotation read failed'));
    const out = await mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals }, now: new Date('2026-09-04T12:00:00Z') });
    expect(evaluateApprovals.mock.calls[0][1]).toMatchObject({ strict: true });
    expect(out.amount).toBe(6.215);
    expect(out.planBlocks[0].code).toBe('approvals_unavailable');
    expect(out.warnings).toHaveLength(1);
    expect(out.useNotes).toEqual(out.warnings);
  });

  test('a failed open-requests read fails the card (503), never "nothing open" (P1)', async () => {
    const dbh = (table) => failing(table === 'service_requests');
    await expect(jobCard._test.loadOpenIssues(dbh, 'c1')).rejects.toMatchObject({ statusCode: 503, message: 'Open requests unavailable' });
    const complaints = (table) => failing(table === 'customer_interactions');
    await expect(jobCard._test.loadOpenIssues(complaints, 'c1')).rejects.toMatchObject({ statusCode: 503 });
  });

  test('a complaint is recent history with its date, never an open issue (P2)', async () => {
    const dbh = (table) => failing(false, table === 'customer_interactions' ? [{ subject: 'Ants came back', created_at: new Date('2026-08-20T15:00:00Z') }] : []);
    const out = await jobCard._test.loadOpenIssues(dbh, 'c1');
    expect(out).toEqual({ issues: [], recentComplaints: [{ date: '2026-08-20', text: 'Ants came back' }] });
    const text = jobCard.buildTemplateParagraph({ ...baseFacts(), ...out });
    expect(text).toBe('First visit on record, recent complaints: 2026-08-20 Ants came back.');
    expect(text).not.toContain('open:');
  });

  test('calls come from the canonical reader, since the last visit; a failed read is said, not "no calls" (P1)', async () => {
    const getRecentCalls = jest.fn(async () => [
      { call_summary: 'Asked about ants', direction: 'inbound', created_at: new Date('2026-08-20T15:00:00Z') },
      // Same calendar day as the visit but BEFORE its start (r5 P2): not "since".
      { call_summary: 'Morning call', direction: 'inbound', created_at: new Date('2026-08-12T13:00:00Z') },
      { call_summary: 'Old call', direction: 'inbound', created_at: new Date('2026-08-01T15:00:00Z') },
    ]);
    const calls = await jobCard._test.loadCallsSince('c1', new Date('2026-08-12T14:30:00Z'), { getRecentCalls });
    // A historical card caps at its own start: later calls are not its pre-visit context (Codex r12 P2).
    const later = [{ created_at: new Date('2026-09-20T10:00:00Z'), call_summary: 'after the visit', direction: 'inbound' }, { created_at: new Date('2026-09-01T10:00:00Z'), call_summary: 'before the visit', direction: 'inbound' }];
    expect((await jobCard._test.loadCallsSince('c1', new Date('2026-08-12T14:30:00Z'), { getRecentCalls: async () => later }, new Date('2026-09-04T16:00:00Z'))).map((c) => c.summary)).toEqual(['before the visit']);
    expect(getRecentCalls).toHaveBeenCalledWith('c1', { sentinelOnError: true });
    expect(calls).toEqual([{ summary: 'Asked about ants', direction: 'inbound', date: '2026-08-20' }]);
    expect(await jobCard._test.loadCallsSince('c1', null, { getRecentCalls: async () => null })).toBeNull();
    expect(jobCard.buildTemplateParagraph({ ...baseFacts(), calls: null })).toBe('First visit on record, call history unavailable right now.');
  });

  test('the template is bounded to 60 words and keeps the safety-critical facts (P2)', () => {
    const long = (w) => Array.from({ length: 14 }, (_, i) => `${w}${i}`).join(' ');
    const facts = {
      ...baseFacts(),
      pets: 'two dogs',
      petsSecured: 'crated in garage',
      chemicalSensitivity: 'asthma',
      entry: long('entry'),
      parking: long('park'),
      instructions: long('inst'),
      visitNotes: long('note'),
      lastVisit: { date: '2026-08-12', summary: long('sum'), callback: true },
      issues: [{ text: 'Ants in kitchen', urgent: true }, { text: long('issue'), urgent: false }],
      recentComplaints: [{ date: '2026-08-20', text: long('cmp') }],
      calls: [{ date: '2026-08-21', summary: long('call') }],
    };
    const text = jobCard.buildTemplateParagraph(facts, { isLawn: true });
    expect(text.split(/\s+/).length).toBeLessThanOrEqual(60);
    expect(text).toContain('Pets: two dogs (crated in garage)');
    expect(text).toContain('chemical sensitivity: asthma');
    expect(text).toContain('open: URGENT Ants in kitchen');
    expect(text).toContain('Last visit 2026-08-12 (callback)');
    expect(text).toContain('No irrigation on file');
    expect(text).not.toContain('park0');
    // Short facts are untouched.
    expect(jobCard.buildTemplateParagraph({ ...baseFacts(), pets: 'dog' })).toBe('Pets: dog. First visit on record.');
  });

  test('a failed catalog read is an outage (503), not an empty protocol (P2)', async () => {
    const dbh = () => failing(true);
    await expect(jobCard._test.loadCatalog(dbh)).rejects.toMatchObject({ statusCode: 503, message: 'Product catalog unavailable' });
  });

  test('precautions include the product-specific pet / child guidance (P2)', () => {
    const text = jobCard._test.precautionText({ customer_safety_summary: 'Keep off until dry.', pet_kid_guidance_text: 'Do not disturb bait stations.', reentry_text: 'Re-entry 2 h.' });
    expect(text).toBe('Keep off until dry. Do not disturb bait stations. Re-entry 2 h.');
  });

  test('PPE comes from the label-derived ppe_text, with the legacy ppe_required list only as the fallback (hook P1)', () => {
    expect(jobCard._test.precautionText({ ppe_text: 'Long sleeves, chemical-resistant gloves, protective eyewear', ppe_required: '["gloves"]' })).toBe('PPE: Long sleeves, chemical-resistant gloves, protective eyewear');
    expect(jobCard._test.precautionText({ ppe_text: null, ppe_required: '["gloves","eye protection"]' })).toBe('PPE: gloves, eye protection');
  });

  test('the cached best price is owner-only: absent unless the viewer may see pricing (P1)', () => {
    const product = { inventory_unit: 'gal', best_price_amount_cached: '129.5' };
    expect(jobCard._test.orderFor(product, null, null)).not.toHaveProperty('lastPrice');
    expect(jobCard._test.orderFor(product, null, null, { includePricing: true }).lastPrice).toBe(129.5);
  });
});

describe('PR review r5', () => {
  test('a lapsed away-mode date is not "customer away" (hook P1)', () => {
    const now = new Date('2026-09-04T16:00:00Z');
    expect(jobCard._test.awayUntil({ away_mode_until: '2026-08-01' }, now)).toBeNull();
    expect(jobCard._test.awayUntil({ away_mode_until: '2026-09-04' }, now)).toBe('2026-09-04');
    expect(jobCard._test.awayUntil({ away_mode_until: '2026-09-10' }, now)).toBe('2026-09-10');
    expect(jobCard._test.awayUntil({}, now)).toBeNull();
  });

  test('a month-keyed program resolves by the appointment month; "Any" programs keep the matcher pick (P1)', async () => {
    const program = { visits: [{ visit: 1, month: 'Jan', primary: 'Celsius WG 1 oz' }, { visit: 9, month: 'Sep', primary: 'Speedzone Southern 1 fl oz' }] };
    expect(jobCard._test.seasonalVisit(program, '2026-09-04').visit).toBe(9);
    expect(jobCard._test.seasonalVisit(program, '2026-01-15').visit).toBe(1);
    expect(jobCard._test.seasonalVisit({ visits: [{ visit: 1, month: 'Any' }] }, '2026-09-04')).toBeNull();
    expect(jobCard._test.seasonalVisit(program, null)).toBeNull();
    const catalog = [{ id: 'c', name: 'Celsius WG' }, { id: 's', name: 'Speedzone Southern' }];
    const out = await jobCard.resolveVisitProducts({ facts: { isLawn: false, serviceType: 'Tree & Shrub Care', scheduledDate: '2026-09-04' }, protocols: { tree_shrub: program }, catalog, dbh: () => ({}) });
    expect(out.visit.visit).toBe(9);
    expect(out.lines.map((l) => l.product.id)).toEqual(['s']);
  });

  test('a lawn card keeps the plan amount for an unverified label rate and warns beside it (P1, owner 2026-11-26)', async () => {
    const line = (product) => ({ raw: 'x', role: 'base', selected: true, product, planMix: { amount: 12.4, amountUnit: 'fl oz' } });
    const facts = { customerId: 'c1', scheduledDate: '2026-09-04' };
    const [unverified] = await jobCard._test.buildProductCards({ facts, lines: [line({ id: 'p', name: 'P', rate_unit: 'fl oz', label_verified_at: null })], verdicts: [], packSizes: {} });
    expect(unverified.planned).toEqual({ amount: 12.4, unit: 'fl oz' });
    expect(unverified.amountNote).toBe('Label rate not yet verified');
    const [verified] = await jobCard._test.buildProductCards({ facts, lines: [line({ id: 'p', name: 'P', rate_unit: 'fl oz', label_verified_at: '2026-08-01' })], verdicts: [], packSizes: {} });
    expect(verified.planned).toEqual({ amount: 12.4, unit: 'fl oz' });
    expect(verified.amountNote).toBeNull();
  });

  // Owner 2026-11-27: every lawn granular card shows its LESCO spreader number (spreader-settings.js) at the plan's rate.
  test('a lawn granular card shows its spreader number; a sprayed card and a pest granular with no row show none', async () => {
    const build = (facts, line) => jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04', ...facts }, lines: [line], verdicts: [], packSizes: {} });
    const bag = { id: 'f', name: 'LESCO 10-0-22 50% PolyPlus OPTI45 Turfgrass Granular Fertilizer', rate_unit: 'lb', default_rate_per_1000: 4, label_verified_at: '2026-08-01' };
    const raw = 'LESCO 10-0-22 50% PolyPlus OPTI45 Turfgrass Granular Fertilizer — 4.5 lb per 1,000 sq ft (0.45 lb N), spreader';
    const [planned] = await build({ isLawn: true }, { raw, role: 'base', selected: true, product: bag, planMix: { amount: 45, amountUnit: 'lb', ratePer1000: 4.5, rateUnit: 'lb' } });
    expect(planned.spreader).toMatchObject({ setting: 12, text: 'Spreader: LESCO #12 (field tested)' });
    // No plan mix: the line's own 4.5 lb, not the catalog's 4 lb.
    const [unplanned] = await build({ isLawn: true }, { raw, role: 'base', selected: true, product: bag });
    expect(unplanned.spreader.setting).toBe(12);
    // A rate the rows do not cover: no number, a weigh test; the amount stays.
    const [halved] = await build({ isLawn: true }, { raw, role: 'base', selected: true, product: bag, planMix: { amount: 22.5, amountUnit: 'lb', ratePer1000: 2.25, rateUnit: 'lb' } });
    expect(halved).toMatchObject({ spreader: { setting: null, text: 'No spreader number for this rate: weigh test.' }, planned: { amount: 22.5 } });
    const [sprayed] = await build({ isLawn: true }, { raw: 'Celsius WG — weed spots', role: 'base', selected: true, product: { id: 'c', name: 'Celsius WG', rate_unit: 'oz', label_verified_at: '2026-08-01' } });
    expect(sprayed.spreader).toBeNull();
    // The card never withholds a dose (owner 2026-11-26: every reason is a warning beside the amount), so a spray-check hold
    // or an unverified label keeps the amount and its spreader number.
    const verdicts = [{ productId: 'f', verdict: 'hold', reason: 'Synthetic hold' }];
    const [heldCard] = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04', isLawn: true }, lines: [{ raw, role: 'base', selected: true, product: bag, planMix: { amount: 45, amountUnit: 'lb', ratePer1000: 4.5, rateUnit: 'lb' } }], verdicts, packSizes: {} });
    expect(heldCard).toMatchObject({ planned: { amount: 45, unit: 'lb' }, spreader: { setting: 12 } });
    const [unverifiedCard] = await build({ isLawn: true }, { raw, role: 'base', selected: true, product: { ...bag, label_verified_at: null }, planMix: { amount: 45, amountUnit: 'lb', ratePer1000: 4.5, rateUnit: 'lb' } });
    expect(unverifiedCard.spreader).toMatchObject({ setting: 12 });
    // A ranged line with no plan rate never takes the catalog rate's number.
    const [ranged] = await build({ isLawn: true }, { raw: 'Topchoice Granular Insecticide — 1-2 lb per 1,000 sq ft', role: 'base', selected: true, product: { id: 't', name: 'Topchoice Granular Insecticide', rate_unit: 'lb', default_rate_per_1000: 2, label_verified_at: '2026-08-01' } });
    expect(ranged.spreader).toMatchObject({ setting: null });
    // The compact range ("1–2 lb/1,000 sq ft") is a range too: never the catalog rate's number.
    const [compactRange] = await build({ isLawn: true }, { raw: 'Topchoice Granular Insecticide — 1–2 lb/1,000 sq ft', role: 'base', selected: true, product: { id: 't2', name: 'Topchoice Granular Insecticide', rate_unit: 'lb', default_rate_per_1000: 2, label_verified_at: '2026-08-01' } });
    expect(compactRange.spreader).toMatchObject({ setting: null });
    // A catalog row with no unit still gets its number when the line states the lb rate.
    const [noUnit] = await build({ isLawn: true }, { raw, role: 'base', selected: true, product: { ...bag, id: 'f2', rate_unit: null, default_rate_per_1000: null } });
    expect(noUnit.spreader).toMatchObject({ setting: 12 });
    // An approved swap: the swapped-in bag's identity only.
    const [swapped] = await build({ isLawn: true }, { raw, role: 'base', selected: true, substitutedFor: bag.name, product: { id: 's', name: 'Synthetic swap bag', rate_unit: 'lb', default_rate_per_1000: 4.5, label_verified_at: '2026-08-01' } });
    expect(swapped.spreader).toMatchObject({ setting: null, text: 'No spreader number for this product: weigh test.' });
    // An unverified label with no plan mix: the number comes from the line's own stated rate.
    const [noMix] = await build({ isLawn: true }, { raw, role: 'base', selected: true, product: { ...bag, label_verified_at: null } });
    expect(noMix.spreader).toMatchObject({ setting: 12 });
    // A line the plan marks unavailable (a v13 line with no linked row) carries that state to the card: no number.
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { month: 'Dec', visit: 12, blocks: [] }, mixCalculator: { items: [
      { raw, role: 'base', conditional: false, selected: true, product: { id: 'f' }, mix: null, unavailable: { kind: 'no_protocol_row', reason: 'Synthetic' } },
    ], conditionalOptions: [] } });
    const resolved = await jobCard.resolveVisitLines({ facts: { serviceId: 'svc1', isLawn: true, strip: { program: 'Lawn Care' } }, protocols: {}, catalog: [bag], dbh: () => ({}), deps: { buildPlan } });
    expect(resolved.lines[0]).toMatchObject({ planUnavailable: true });
    const [unavailableCard] = await build({ isLawn: true }, resolved.lines[0]);
    expect(unavailableCard.spreader).toBeNull();
    // A sold add-on with no plan mix (the fire-ant yard add-on): its governed 2 lb rate, not the catalog's; a hold keeps it.
    const topchoice = { id: 'tc', name: 'Topchoice Granular Insecticide', rate_unit: 'lb', default_rate_per_1000: 1.5, label_verified_at: '2026-08-01' };
    const governedLine = { raw: 'Topchoice Granular Insecticide — broadcast the granules', role: 'base', selected: true, product: topchoice, governed: { rate: '2 lb per 1,000 sq ft', ratePer1000: 2, rateUnit: 'lb' } };
    const [governed] = await build({ isLawn: true }, governedLine);
    expect(governed.spreader).toMatchObject({ setting: 8, text: 'Spreader: LESCO #8, start number. Weigh test at first use.' });
    const [governedHeld] = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04', isLawn: true }, lines: [governedLine], verdicts: [{ productId: 'tc', verdict: 'hold', reason: 'Synthetic hold' }], packSizes: {} });
    expect(governedHeld.spreader).toMatchObject({ setting: 8 });
    // A product not spread by spreader (a gel, a station, an injection) or not rated in lb gets no spreader line on a lawn visit.
    for (const product of [{ ...topchoice, id: 'g', name: 'Synthetic gel', application_method: 'gel bait' }, { ...topchoice, id: 'st', name: 'Synthetic station', rate_unit: 'each' }]) {
      const [card] = await build({ isLawn: true }, { raw: `${product.name} — as labeled`, role: 'base', selected: true, product });
      expect(card.spreader).toBeNull();
    }
    // A spot row's staged rate rides through resolution to the lookup, ahead of the line text and the catalog rate.
    const spotPlan = jest.fn().mockResolvedValue({ propertyGate: { month: 'Oct', visit: 10, blocks: [] }, mixCalculator: { items: [
      { raw: 'Topchoice Granular Insecticide — 1 lb per 1,000 sq ft', role: 'conditional', conditional: true, selected: true, product: { id: 'tc' }, mix: null, spot: { ratePer1000: 2, rateUnit: 'lb' } },
    ], conditionalOptions: [] } });
    const spotLines = await jobCard.resolveVisitLines({ facts: { serviceId: 'svc1', isLawn: true, strip: { program: 'Lawn Care' } }, protocols: {}, catalog: [topchoice], dbh: () => ({}), deps: { buildPlan: spotPlan } });
    const [spotCard] = await build({ isLawn: true }, spotLines.lines[0]);
    expect(spotCard.spreader).toMatchObject({ setting: 8 });
    const [pest] = await build({ isLawn: false }, { raw: 'Synthetic ant bait granule', role: 'base', selected: true, product: { id: 'a', name: 'Synthetic ant bait granule', rate_unit: 'lb', label_verified_at: '2026-08-01' } });
    expect(pest.spreader).toBeNull();
  });

  test('rotation history covers MOA-only products (P2)', async () => {
    const seen = [];
    const dbh = (table) => {
      seen.push(table);
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'modify', 'orderBy', 'select', 'limit']) chain[m] = () => chain;
      chain.then = (resolve, reject) => Promise.resolve([{ service_date: '2026-06-10', product_name: 'Bifen IT' }]).then(resolve, reject);
      chain.catch = (fn) => chain.then(undefined, fn);
      return chain;
    };
    const note = await jobCard._test.rotationNote(dbh, { customerId: 'c1', scheduledDate: '2026-09-04' }, { name: 'Talstar P', moa_group: '3A' });
    expect(note).toBe('MOA 3A last used 2026-06-10 (Bifen IT)');
    expect(seen).toContain('service_products as sp');
  });

  test('a failed history read is said on the card, never "no history" (Codex r10 P2)', async () => {
    const dbh = () => {
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'modify', 'orderBy', 'select', 'limit']) chain[m] = () => chain;
      chain.then = (resolve, reject) => Promise.reject(new Error('db down')).then(resolve, reject);
      chain.catch = (fn) => chain.then(undefined, fn);
      return chain;
    };
    await expect(jobCard._test.rotationNote(dbh, { customerId: 'c1', scheduledDate: '2026-09-04' }, { name: 'Talstar P', moa_group: '3A' })).resolves.toBe('MOA 3A rotation check unavailable — verify before applying');
  });
});

describe('PR review r6', () => {
  test('a blocked plan still computes the shortage and the order quantity (hook P1)', async () => {
    const product = { id: 'p', name: 'P', rate_unit: 'fl oz', inventory_on_hand: 1, inventory_unit: 'fl oz', label_verified_at: '2026-08-01' };
    const line = { raw: 'x', role: 'base', selected: true, product, planMix: { amount: 12.4, amountUnit: 'fl oz' } };
    const [card] = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: [line], verdicts: [], packSizes: {}, blocked: true });
    // Owner 2026-11-26: a plan block warns beside the amount, it never hides it.
    expect(card.planned).toEqual({ amount: 12.4, unit: 'fl oz' });
    expect(card.amountNote).toBe('Plan blocked, see the plan blocks');
    expect(card.short).toBe(true);
    expect(card.order.quantity).toBe(12); // 11.4 short, asked for in whole units
  });

  test('no usable rig warns with the tank reason beside the card amounts (hook P1; expiry retired by #3935; owner 2026-11-26)', async () => {
    const line = { raw: 'x', role: 'base', selected: true, product: { id: 'p', name: 'P', rate_unit: 'fl oz', label_verified_at: '2026-08-01' }, planMix: { amount: 12.4, amountUnit: 'fl oz' } };
    const facts = { customerId: 'c1', scheduledDate: '2026-09-04' };
    const [card] = await jobCard._test.buildProductCards({ facts, lines: [line], verdicts: [], packSizes: {}, tankReason: 'No carrier rate on file' });
    expect(card.planned).toEqual({ amount: 12.4, unit: 'fl oz' });
    expect(card.amountNote).toBe('No carrier rate on file');
    const [ok] = await jobCard._test.buildProductCards({ facts, lines: [line], verdicts: [], packSizes: {}, tankReason: null });
    expect(ok.planned).toEqual({ amount: 12.4, unit: 'fl oz' });
  });

  test('the lawn plan is built strict so a catalog outage is a plan block, not an empty card (P2)', async () => {
    const buildPlan = jest.fn().mockRejectedValue(new Error('products_catalog down'));
    const out = await jobCard.resolveVisitProducts({ facts: { isLawn: true, serviceId: 'svc1' }, protocols: {}, catalog: [], dbh: () => ({}), deps: { buildPlan } });
    expect(buildPlan.mock.calls[0][1]).toMatchObject({ strict: true });
    expect(out.blocks[0].code).toBe('plan_unavailable');
  });

  test('a failed findings read makes the history unavailable, never "no findings" (P2)', async () => {
    const dbh = (table) => {
      const chain = {};
      for (const m of ['where', 'modify', 'orderBy', 'select']) chain[m] = () => chain;
      chain.first = () => ({ catch: async () => ({ id: 'r1', service_date: '2026-08-12', technician_notes: 'fine' }) });
      chain.catch = (fn) => (table === 'service_findings' ? Promise.resolve(fn(new Error('db down'))) : Promise.resolve([]));
      return chain;
    };
    expect(await jobCard._test.loadLastVisit(dbh, 'c1', 'lawn')).toEqual({ unavailable: true });
  });

  test('a failed pack-size read withholds ordering (P2)', async () => {
    const dbh = () => { const chain = {}; for (const m of ['whereIn', 'whereNotNull', 'where', 'orderBy', 'select']) chain[m] = () => chain; chain.catch = (fn) => Promise.resolve(fn(new Error('db down'))); return chain; };
    expect(await jobCard._test.loadPackSizes(dbh, ['p'])).toBeNull();
    const line = { raw: 'x', role: 'base', selected: true, product: { id: 'p', name: 'P', rate_unit: 'fl oz', label_verified_at: '2026-08-01' } };
    const [card] = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: [line], verdicts: [], packSizes: null });
    expect(card.order).toBeNull();
    const [ok] = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: [line], verdicts: [], packSizes: {} });
    expect(ok.order.quantity).toBe(1);
  });

  test('a current away date is always in the paragraph (P2)', () => {
    const facts = { ...baseFacts(), awayUntil: '2026-09-10' };
    expect(jobCard.buildTemplateParagraph(facts)).toContain('ustomer away until 2026-09-10');
  });
});

describe('PR review r7 (Adam-authorized r8 for the small guards)', () => {
  const factsDb = (rows) => {
    const dbh = (table) => {
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereNotIn', 'whereIn', 'modify', 'orderBy', 'orderByRaw', 'select', 'limit', 'whereNotNull']) chain[m] = () => chain;
      const value = rows[table];
      chain.first = () => Object.assign(Promise.resolve(value ?? null), { catch: async () => value ?? null });
      chain.catch = async () => (Array.isArray(value) ? value : []);
      if (table === 'products_catalog') chain.then = (ok, fail) => chain.catch().then(ok, fail);
      return chain;
    };
    dbh.raw = (sql) => sql;
    return dbh;
  };
  const prefs = { property_gate_code: '4545#', access_notes: 'Side gate', parking_notes: 'Driveway', pet_details: 'dog', pets_secured_plan: 'crated in garage', special_instructions: 'Enter from the north side', away_mode_until: '2099-01-01', watering_days: '["Mon"]', chemical_sensitivities: true, chemical_sensitivity_details: 'asthma, no pyrethroids' };
  const visit = (address_diverges) => ({ id: 'svc1', customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Quarterly Pest Control', first_name: 'A', last_name: 'B', address_diverges, notes: 'Try 4545# first' });

  test('the scheduled T&S guide keeps the mix and warns beside it for an unverified product label (owner 2026-11-26)', async () => {
    const base = factsDb({ 'scheduled_services as ss': { ...visit(false), service_type: 'Tree & Shrub Care', scheduled_date: '2028-01-10' },
      products_catalog: [{ id: 'oil', name: 'TriTek Spray Oil Emulsion (OMRI)', epa_reg_number: '48813-1', default_rate: '1.28-2.56', default_unit: 'fl_oz/gal', label_verified_at: null }] });
    const dbh = Object.assign(table => Object.assign(base(table), { update: () => ({ catch: async () => null }) }), { raw: base.raw });
    const card = await jobCard.buildJobCard('svc1', { dbh, deps: { getRecentCalls: async () => [], getHourly: async () => null }, now: new Date('2028-01-10T15:00:00Z') });
    expect(card.protocol.procedure.fieldGuide.month).toBe('Jan');
    // The stop has the step card of the same month.
    expect(card.protocol.procedure.treeShrub).toMatchObject({ month: 'Jan', spread: [{ key: 'snapshot' }, { key: 'f8012' }] });
    expect(card.protocol.procedure.fieldGuide.products.tritek.mix).toEqual([1.28, 1.28]);
    expect(card.protocol.procedure.fieldGuide.products.tritek.mixWarning).toBe('Label rate not yet verified');
    expect(card.protocol.procedure.fieldGuide.products.tritek.summary).not.toMatch(/Mix withheld/);
    expect(card.protocol.procedure.fieldGuide.products.tritek.url).toMatch(/brandt/);
    // Holding a job must not mutate the shared admin reference.
    expect(require('../config/tree-shrub-field-guide.json').products.tritek.mix).toEqual([1.28, 1.28]);
  });

  // Owner 2026-10-29 ("i just want to warn techs"): weather never withholds a guide
  // mix. A missing forecast shows it with no warning; an open label review (the label, not the weather) shows it with a
  // warning (owner 2026-11-26: warned, never blocked).
  test('the T&S guide shows a mix when only the forecast is missing, and a mix with a warning when a label review is open', async () => {
    const sourceCheck = require('../services/epa-product-label').checkEpaSource;
    try {
      const guide = async (oil) => {
        const base = factsDb({ 'scheduled_services as ss': { ...visit(false), service_type: 'Tree & Shrub Care', scheduled_date: '2028-01-10' }, products_catalog: [oil] });
        const dbh = Object.assign(table => Object.assign(base(table), { update: () => ({ catch: async () => null }) }), { raw: base.raw });
        const card = await jobCard.buildJobCard('svc1', { dbh, deps: { getRecentCalls: async () => [], getHourly: async () => null, recordSprayRainShadow: async () => null }, now: new Date('2028-01-10T15:00:00Z') });
        return card.protocol.procedure.fieldGuide.products.tritek;
      };
      const oil = { id: 'oil', name: 'TriTek Spray Oil Emulsion (OMRI)', epa_reg_number: '48813-1', default_rate: '1.28-2.56', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01' };
      const shown = await guide(oil);
      expect(shown.mix).toEqual([1.28, 1.28]);
      expect(shown.summary).not.toMatch(/Mix withheld/);
      expect(shown.mixWarning).toBeUndefined();
      // An approved review whose facts are conditional stays open: it warns beside the mix whatever the forecast.
      sourceCheck.mockReset().mockResolvedValue({ status: 'current', checkedAt: 0 });
      process.env.GATE_LABEL_PIPELINE = 'true';
      const conditional = { status: 'conditional', value: null, quote: 'Do not apply if rain is expected (sites vary).', page: 3 };
      const reviewed = { ...oil };
      reviewed.label_weather_review = { active: { status: 'approved', source: { registration: '48813-1' }, productSnapshot: require('../services/product-label-weather').labelProductSnapshot(reviewed),
        facts: { minTempF: conditional, maxTempF: conditional, maxWindMph: conditional, rainFreeHours: conditional } } };
      const held = await guide(reviewed);
      expect(held.mix).toEqual([1.28, 1.28]);
      expect(held.mixWarning).toBe('Label weather review still open, see product checks');
    } finally {
      delete process.env.GATE_LABEL_PIPELINE;
    }
  });

  test('a plan block never masks the product-specific guide warnings (owner 2026-11-26)', () => {
    const { fieldGuideMixWarning } = jobCard._test;
    const verdict = { verdict: 'unknown', forecastGap: false, reason: 'No limit on file' };
    expect(fieldGuideMixWarning({ blocks: [{ code: 'x' }], row: { label_verified_at: null }, verdict, labelSource: null }))
      .toBe('Plan blocked, see the plan blocks · Label rate not yet verified · Spray check: No limit on file');
    expect(fieldGuideMixWarning({ blocks: [], row: { label_verified_at: '2027-12-01' }, verdict: { verdict: 'ok' }, labelSource: null })).toBeNull();
    // An active rain warning shows beside the guide's mix too (owner 2026-11-26).
    expect(fieldGuideMixWarning({ blocks: [], row: { label_verified_at: '2027-12-01' }, verdict: { verdict: 'caution', level: 'warning', reason: '80% chance of rain at 2 PM' }, labelSource: null })).toBe('Spray check: 80% chance of rain at 2 PM');
    expect(fieldGuideMixWarning({ blocks: [{ code: 'x' }], row: null, verdict: undefined, labelSource: null }))
      .toBe('Plan blocked, see the plan blocks · Label rate not yet verified · No spray check for this product');
  });

  test('a visit stamped at a divergent address shows none of the primary home\'s codes, entry, parking (P1)', async () => {
    const deps = { getRecentCalls: async () => [] };
    const away = await jobCard.loadJobCardFacts('svc1', factsDb({ 'scheduled_services as ss': visit(true), property_preferences: prefs }), deps);
    expect(away.access.codes).toEqual([]);
    // Pets and the securing plan are the primary home's as well (Codex r9 P1).
    // The household's chemical sensitivity is the primary home's as well (Codex r15 P1): unknown here, said so.
    expect(away.facts).toMatchObject({ gates: [], entry: '', parking: '', alternateAddress: true, pets: '', petsSecured: '', instructions: '', awayUntil: null, chemicalSensitivity: '' });
    expect(away.notes.chemicalSensitivity).toBeNull();
    const awayText = jobCard.buildTemplateParagraph(away.facts);
    expect(awayText).toMatch(/visit at a non-primary address — the home's pets, sensitivities and access details are not shown/i);
    expect(awayText).not.toMatch(/dog|crated|north side|away|pyrethroid/);
    // The primary home's code is still scrubbed from notes and still a leak check for the rewrite (hook P1).
    expect(away.facts.visitNotes).toBe('Try [code] first');
    expect(away.knownCodes).toEqual([{ label: 'Property gate', code: '4545#' }]);
    const home = await jobCard.loadJobCardFacts('svc1', factsDb({ 'scheduled_services as ss': visit(false), property_preferences: prefs }), deps);
    expect(home.access.codes).toEqual([{ label: 'Property gate', code: '4545#' }]);
    expect(home.facts).toMatchObject({ gates: ['Property gate'], entry: 'Side gate', parking: 'Driveway', alternateAddress: false, pets: 'dog', petsSecured: 'crated in garage', instructions: 'Enter from the north side', awayUntil: '2099-01-01', chemicalSensitivity: 'asthma, no pyrethroids' });
    expect(home.notes.chemicalSensitivity).toBe('asthma, no pyrethroids');
  });

  test('the property pin is one complete pair — never the visit\'s latitude with the customer\'s longitude (Codex r15 P1)', () => {
    const lat = jobCard._test.visitPinSql('lat', 'latitude');
    const lng = jobCard._test.visitPinSql('lng', 'longitude');
    for (const sql of [lat, lng]) expect(sql).toMatch(/^CASE WHEN ss\.lat IS NOT NULL AND ss\.lng IS NOT NULL THEN ss\.(lat|lng) WHEN NOT \(/);
    expect(lat).toMatch(/THEN ss\.lat WHEN/); expect(lat).toMatch(/THEN c\.latitude END$/);
    expect(lng).toMatch(/THEN ss\.lng WHEN/); expect(lng).toMatch(/THEN c\.longitude END$/);
    expect(lat).not.toMatch(/^COALESCE\(ss\./);
  });

  test('a failed calibration read is "check unavailable", not "no rig on file" (Codex r15 P2)', async () => {
    const failing = (table) => {
      const chain = {};
      for (const m of ['join', 'where', 'select', 'orderBy']) chain[m] = () => chain;
      chain.then = (resolve, reject) => Promise.reject(new Error('relation missing')).then(resolve, reject);
      chain.catch = (fn) => chain.then(undefined, fn);
      return chain;
    };
    // A failed read is "no rig": the carrier falls back to the protocol default.
    expect(await jobCard._test.loadRigCalibrations(failing, null)).toEqual([]);
    expect(jobCard._test.tankFromCalibrations([], 2)).toMatchObject({ calibrated: true, source: 'protocol_default', carrierGalPer1000: 2 });
    // The Lawn plan's own read keeps its empty-list default.
    expect(await require('../services/waveguard-plan-engine').getActiveCalibrations(failing, {})).toEqual([]);
  });

  describe('the card\'s mixing order is what the card stands behind', () => {
    const lawn = { ...visit(false), service_type: 'WaveGuard Lawn Care' };
    const rows = [
      { id: 'a', name: 'Alpha', rate_unit: 'fl oz', label_verified_at: '2026-08-01' },
      { id: 'b', name: 'Bravo', rate_unit: 'fl oz', label_verified_at: '2026-08-01' },
      { id: 'u', name: 'Unverified', rate_unit: 'fl oz', label_verified_at: null },
    ];
    const item = (id, extra = {}) => ({ raw: `${id} line`, role: 'base', selected: true, product: { id }, mix: { amount: 3, amountUnit: 'fl oz' }, ...extra });
    const steps = (...ids) => ids.map((id, i) => ({ step: i + 1, productId: id, productName: id, instruction: `Add ${id}.` }));
    const planWith = (over = {}) => ({
      propertyGate: { month: 'Sep', visit: 9, blocks: [] },
      mixCalculator: { carrierGalPer1000: 2, items: [item('a'), item('b'), item('u')], conditionalOptions: [] },
      mixingOrder: steps('a', 'b', 'u'),
      bermudaMixingOrder: [{ step: 1, productId: null, productName: 'Water', instruction: 'Half fill.' }, ...steps('a', 'b').map((s, i) => ({ ...s, step: i + 2 }))],
      ...over,
    });
    const card = async (plan, svc = lawn, verdictOver = {}) => {
      const base = factsDb({ 'scheduled_services as ss': svc, products_catalog: rows, property_preferences: prefs });
      const dbh = Object.assign((table) => Object.assign(base(table), { update: () => ({ catch: async () => null }) }), { raw: base.raw });
      const buildPlan = jest.fn().mockResolvedValue(plan);
      const out = await jobCard.buildJobCard('svc1', { dbh, deps: { buildPlan, getRecentCalls: async () => [], getHourly: async () => null, protocols: { programs: [] }, ...verdictOver }, now: new Date('2026-09-04T12:00:00Z') });
      return { out, buildPlan };
    };

    test('steps for products that show an amount stay, renumbered; an unverified label warns and stays (owner 2026-11-26)', async () => {
      const { out } = await card(planWith());
      expect(out.products.map((c) => [c.id, c.planned != null])).toEqual([['a', true], ['b', true], ['u', true]]);
      expect(out.products.find((c) => c.id === 'u').amountNote).toBe('Label rate not yet verified');
      expect(out.mixingOrder.map((s) => [s.step, s.productId])).toEqual([[1, 'a'], [2, 'b'], [3, 'u']]);
      // The bermuda mix is the engine's whole order (its rows carry no amount): all step products have primary cards, none on hold.
      expect(out.bermudaMixingOrder.map((s) => [s.step, s.productId])).toEqual([[1, null], [2, 'a'], [3, 'b']]);
    });

    test('each mix carries its planned products\' required conditions once: the same notes the plan warns about', async () => {
      const engine = require('../services/waveguard-plan-engine');
      const bermudaRemoval = require('../services/lawn-bermuda-removal');
      const named = (id, gates, extra = {}) => item(id, { product: { id, name: rows.find((r) => r.id === id).name }, gateNotes: engine.v13GateNotes(gates), ...extra });
      const step = { activelyGrowingOnly: true, morningUnderF: 85, noMowDaysBeforeAfter: 3 };
      const items = [
        named('a', { minDistanceFromWaterFt: 25, noWaterIn: true }),
        ...bermudaRemoval.addTestPatchNote([named('b', step, { bermudaStep: true }), named('u', step, { bermudaStep: true })]),
      ];
      const { out } = await card(planWith({ mixCalculator: { carrierGalPer1000: 2, items, conditionalOptions: [] } }));
      expect(out.mixRequired).toEqual([{ text: 'Keep 25 ft from ponds, lakes and canals; skip that strip.', products: ['Alpha'] }]);
      // An unverified label warns beside its amount and keeps its conditions.
      const both = ['Bravo', 'Unverified'];
      expect(out.bermudaRequired).toEqual([
        { text: 'Spray only when the bermuda is actively growing.', products: both },
        { text: 'Spray in the morning, with the temperature under 85°F.', products: both },
        { text: bermudaRemoval.TEST_PATCH_NOTE, products: both },
      ]);
      // One line per product is the plan's own warning list; a plain note (watering in, mowing) is not on it.
      const shown = [...out.mixRequired, ...out.bermudaRequired].flatMap((n) => n.products.map((name) => `${name}: ${n.text}`));
      expect(shown.sort()).toEqual(engine.v13SelectedGateWarnings(items).map((w) => w.message).sort());
    });

    test('no step instruction carries a price or a rate, for a technician card or an owner card', async () => {
      const raw = 'Stonewall 4FL 0.5 fl oz per 1,000 ($3.51)';
      // The August bermuda protocol's compound price tag: an instruction falls back to this raw line.
      const compound = require('../config/protocols.json').lawn.bermuda.visits.find((v) => v.month === 'Aug').primary.split('\n').find((l) => /\+\s*\$/.test(l));
      expect(compound).toBe('Premium: Primo Maxx + Anuew EZ ($1.91+$21.79)');
      const plan = planWith({
        mixingOrder: [{ step: 1, productId: 'a', productName: 'Alpha', instruction: raw }, { step: 2, productId: 'b', productName: 'Bravo', instruction: compound }],
        bermudaMixingOrder: [{ step: 1, productId: null, productName: 'Water', instruction: 'Half fill.' }, { step: 2, productId: 'a', productName: 'Alpha', instruction: raw }, { step: 3, productId: 'b', productName: 'Bravo', instruction: compound }],
      });
      for (const includePricing of [false, true]) {
        const base = factsDb({ 'scheduled_services as ss': lawn, products_catalog: rows, property_preferences: prefs });
        const dbh = Object.assign((table) => Object.assign(base(table), { update: () => ({ catch: async () => null }) }), { raw: base.raw });
        const out = await jobCard.buildJobCard('svc1', { dbh, includePricing, deps: { buildPlan: jest.fn().mockResolvedValue(plan), getRecentCalls: async () => [], getHourly: async () => null, protocols: { programs: [] } }, now: new Date('2026-09-04T12:00:00Z') });
        for (const step of [...out.mixingOrder, ...out.bermudaMixingOrder]) {
          expect(step.instruction).not.toMatch(/\$|3\.51|1\.91|21\.79|0\.5|fl oz|1,000/);
        }
        expect(out.mixingOrder.map((s) => s.instruction)).toEqual(['Stonewall 4FL', 'Premium: Primo Maxx + Anuew EZ']);
        expect(out.bermudaMixingOrder).toHaveLength(3);
      }
    });

    test('a plan block keeps the steps (a warning, owner 2026-11-26); a plan outage and an alternate address leave no steps (and an alternate address reads no plan)', async () => {
      const blocked = (await card(planWith({ propertyGate: { month: 'Sep', visit: 9, blocks: [{ code: 'nitrogen_blackout', message: 'Blackout.' }] } }))).out;
      expect(blocked.mixingOrder.map((s) => s.productId)).toEqual(['a', 'b', 'u']);
      expect(blocked.bermudaMixingOrder).toHaveLength(3);
      expect(blocked.products.every((c) => c.planned != null && c.amountNote.includes('Plan blocked'))).toBe(true);
      const base = factsDb({ 'scheduled_services as ss': lawn, products_catalog: rows, property_preferences: prefs });
      const dbh = Object.assign((table) => Object.assign(base(table), { update: () => ({ catch: async () => null }) }), { raw: base.raw });
      const down = await jobCard.buildJobCard('svc1', { dbh, deps: { buildPlan: jest.fn().mockRejectedValue(new Error('down')), getRecentCalls: async () => [], getHourly: async () => null, protocols: { programs: [] } }, now: new Date('2026-09-04T12:00:00Z') });
      expect([down.mixingOrder, down.bermudaMixingOrder, down.mixRequired, down.bermudaRequired]).toEqual([[], [], [], []]);
      const away = await card(planWith(), { ...lawn, address_diverges: true });
      expect([away.out.mixingOrder, away.out.bermudaMixingOrder, away.out.mixRequired, away.out.bermudaRequired]).toEqual([[], [], [], []]);
      expect(away.buildPlan).not.toHaveBeenCalled();
    });

    test('a product on a spray-check hold stays in the order with a warning (owner 2026-11-26)', async () => {
      const facts = { customerId: 'c1', scheduledDate: '2026-09-04' };
      const line = (id) => ({ raw: id, role: 'base', selected: true, product: rows.find((r) => r.id === id), planMix: { amount: 3, amountUnit: 'fl oz' } });
      const cards = await jobCard._test.buildProductCards({ facts, lines: [line('a'), line('b')], verdicts: [{ productId: 'b', verdict: 'hold', reason: 'wind' }], packSizes: {} });
      expect(cards.find((c) => c.id === 'b').amountNote).toBe('Spray check: wind');
      expect(jobCard._test.mixingOrderForCards(steps('a', 'b'), cards).map((s) => [s.step, s.productId])).toEqual([[1, 'a'], [2, 'b']]);
    });

    test('a hosted add-on card is not a mixing step', () => {
      const cards = [{ id: 'a', planned: null }, { id: 'b', planned: { amount: 1 }, addOnKey: 'area_addon_x' }];
      expect(jobCard._test.mixingOrderForCards(steps('b'), cards)).toEqual([]);
      expect(jobCard._test.mixingOrderForCards(undefined, cards)).toEqual([]);
    });

    describe('the bermuda backpack mix is all or none', () => {
      const water = { step: 1, productId: null, productName: 'Water', instruction: 'Fill about half full.' };
      const bermuda = [water, ...steps('r', 'f', 'n').map((st, i) => ({ ...st, step: i + 2 }))];
      const card = (id, extra = {}) => ({ id, planned: null, verdict: 'ok', ...extra });
      const cards = ['r', 'f', 'n'].map((id) => card(id));
      const order = (c, blocks = []) => jobCard._test.bermudaMixOrderForCards(bermuda, c, blocks);

      test('the engine\'s whole order stands while every step product has a primary card, even with no amount on any', () => {
        expect(order(cards).map((st) => [st.step, st.productId])).toEqual([[1, null], [2, 'r'], [3, 'f'], [4, 'n']]);
      });
      test('a spray hold or a plan block no longer hides it (owner 2026-11-26); a step product with no primary card gives none', () => {
        expect(order([card('r'), card('f', { verdict: 'hold' }), card('n')])).toHaveLength(4);
        expect(order(cards, [{ code: 'x', message: 'Blocked.' }])).toHaveLength(4);
        expect(order([card('r'), card('f')])).toEqual([]);
        expect(order([card('r'), card('f'), card('n', { addOnKey: 'area_addon_x' })])).toEqual([]);
      });
      test('a lone water step, or no order, gives none', () => {
        expect(jobCard._test.bermudaMixOrderForCards([water], cards, [])).toEqual([]);
        expect(jobCard._test.bermudaMixOrderForCards(undefined, cards, [])).toEqual([]);
      });
    });
  });

  test('special instructions and the visit note reach the card verbatim, outside the paragraph budget (hook P1)', async () => {
    const deps = { getRecentCalls: async () => [], getHourly: async () => null, protocols: { programs: [] } };
    const instructions = 'Enter through the side gate, knock first, keep the pool cage door closed, spray the lanai screens only from outside, and do not treat the vegetable garden by the shed — gate 4545#';
    const sensitivity = 'Asthma — no pyrethroids anywhere on the property, no fogging, and please text before arriving so the windows can be closed; the daughter reacts to strong fragrances too';
    const base = factsDb({ 'scheduled_services as ss': visit(false), property_preferences: { ...prefs, special_instructions: instructions, chemical_sensitivities: true, chemical_sensitivity_details: sensitivity } });
    const dbh = Object.assign((table) => Object.assign(base(table), { update: () => ({ catch: async () => null }) }), { raw: base.raw });
    const card = await jobCard.buildJobCard('svc1', { dbh, deps, now: new Date('2026-09-04T12:00:00Z') });
    // Complete (the grounding copy is bounded to 120 chars) and code-scrubbed.
    expect(instructions.length).toBeGreaterThan(120);
    expect(card.notes.visitNotes).toBe('Try [code] first');
    expect(card.notes.instructions).toMatch(/^Enter through the side gate/);
    expect(card.notes.instructions).not.toContain('4545');
    // Chemical sensitivity and the pet plan get the same complete copies (hook P1).
    expect(sensitivity.length).toBeGreaterThan(80);
    expect(card.notes.chemicalSensitivity).toBe(sensitivity);
    expect(card.notes.petsSecured).toBe('crated in garage');
    expect(card.notes.instructions).toContain('do not treat the vegetable garden');
  });

  test('December tree & shrub lists the guide’s Zylam as if needed with its rate, and no T-Zone', async () => {
    const products = [
      { id: 'zylam', name: 'Zylam Insecticide', epa_reg_number: '2217-937', active: true, inventory_unit: 'fl_oz' },
      { id: 'tzone', name: 'T-Zone SE', active: true, inventory_unit: 'fl_oz' },
      { id: 'sequestar', name: 'Sequestar 6% Fe EDDHA Soluble Micronutrient', active: true, inventory_unit: 'oz' },
    ];
    const base = factsDb({ 'scheduled_services as ss': { ...visit(false), service_type: 'Bi-Monthly Tree & Shrub Care Service', scheduled_date: '2026-12-26' }, products_catalog: products });
    const dbh = Object.assign((table) => Object.assign(base(table), { update: () => ({ catch: async () => null }) }), { raw: base.raw });
    const card = await jobCard.buildJobCard('svc1', { dbh, deps: { getRecentCalls: async () => [], getHourly: async () => null }, now: new Date('2026-12-26T15:00:00Z') });
    expect(card.products.map((p) => p.id).sort()).toEqual(['sequestar', 'zylam']);
    expect(card.products.find((p) => p.id === 'zylam').conditional).toBe(true);
    const rows = card.protocol.procedure.fieldGuide.mixRates.filter((row) => row.productId === 'zylam');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.flatMap((row) => row.sprayers || [])).not.toContain('rig');
  });

  test('the card scopes rigs and default carrier by service line and keeps an explicitly assigned rig', async () => {
    const deps = { getRecentCalls: async () => [], getHourly: async () => null, protocols: { programs: [] } };
    const rigs = [
      { id: 'cal-3', equipment_system_id: 'sys-3', system_type: 'backpack', system_name: 'FlowZone Typhoon 3.0 #1', carrier_gal_per_1000: 2, calibration_status: 'estimated_not_field_verified', tank_capacity_gal: '4.00' },
      { id: 'cal-1', equipment_system_id: 'sys-1', system_type: 'tank', system_name: '110-Gallon Spray Tank #1', carrier_gal_per_1000: 2, calibration_status: 'field_verified', tank_capacity_gal: '110.00' },
      { id: 'cal-2', equipment_system_id: 'sys-2', system_type: 'tank', system_name: 'Udor KAPPA-18/12V-HP + 110-gal tank #2 - Lawn Gun', carrier_gal_per_1000: 4, calibration_status: 'estimated_not_field_verified', tank_capacity_gal: '110.00' },
    ];
    const systems = [
      { id: 'sys-3', name: 'FlowZone Typhoon 3.0 #1', system_type: 'backpack', tank_capacity_gal: '4.00' },
      { id: 'sys-1', name: '110-Gallon Spray Tank #1', system_type: 'tank', tank_capacity_gal: '110.00' },
      { id: 'sys-2', name: 'Udor KAPPA-18/12V-HP + 110-gal tank #2 - Lawn Gun', system_type: 'tank', tank_capacity_gal: '110.00' },
    ];
    const runCard = async (rowOverride, calRows = rigs) => {
      const base = factsDb({ 'scheduled_services as ss': { ...visit(false), ...rowOverride }, property_preferences: prefs });
      const lists = { 'equipment_calibrations as ec': calRows, equipment_systems: systems };
      const dbh = Object.assign((table) => Object.assign(base(table), {
        update: () => ({ catch: async () => null }),
        ...(lists[table] ? { then: (res, rej) => Promise.resolve(lists[table]).then(res, rej) } : {}),
      }), { raw: base.raw });
      return jobCard.buildJobCard('svc1', { dbh, deps, now: new Date('2026-09-04T12:00:00Z') });
    };

    // Unassigned Pest visit: hides 110-gal tanks, uses FlowZone 2.0 gal/1k (no false NO CARRIER).
    const pest = await runCard({ service_type: 'Quarterly Pest Control' });
    expect(pest.tank).toMatchObject({ calibrated: true, source: 'rig', carrierGalPer1000: 2, tankCapacityGal: 4, systemName: 'FlowZone Typhoon 3.0 #1' });
    expect(pest.tank.rigs).toEqual([{ equipmentSystemId: 'sys-3', name: 'FlowZone Typhoon 3.0 #1', tankCapacityGal: 4 }]);
    expect(pest.hideTank).toBe(false);
    expect(pest.hideSprayCheck).toBe(false);

    // Explicitly assigned rig on Pest still uses that rig and keeps it in the rig list.
    const assigned = await runCard({ assigned_equipment_system_id: 'sys-2', assigned_calibration_id: 'cal-2' }, rigs.filter((r) => r.id !== 'cal-1'));
    expect(assigned.tank).toMatchObject({ calibrated: true, source: 'rig', carrierGalPer1000: 4, tankCapacityGal: 110 });
    expect(assigned.tank.rigs.map((r) => r.equipmentSystemId)).toEqual(['sys-2', 'sys-3']);

    // Tree & Shrub visit (owner 2026-12-26, "no tank"): FlowZone #2, never a 110-gal tank or the weed killer's #1, still mixed at 4 gal/1k.
    systems.push({ id: 'sys-5', name: 'FlowZone Typhoon 3.0 #3', system_type: 'backpack', tank_capacity_gal: '4.00' }, { id: 'sys-4', name: 'FlowZone Typhoon 3.0 #2', system_type: 'backpack', tank_capacity_gal: '4.00' });
    const spare = (id, n) => ({ id: `cal-${id}`, equipment_system_id: `sys-${id}`, system_type: 'backpack', system_name: `FlowZone Typhoon 3.0 #${n}`, carrier_gal_per_1000: 2, calibration_status: 'owner_estimate', tank_capacity_gal: '4.00' });
    const ts = await runCard({ service_type: 'Tree & Shrub Care' }, [...rigs, spare(5, 3), spare(4, 2)]);
    expect(ts.tank).toMatchObject({ calibrated: true, source: 'rig', carrierGalPer1000: 4, tankCapacityGal: 4, systemName: 'FlowZone Typhoon 3.0 #2' });
    expect(ts.tank.rigs.map((r) => r.equipmentSystemId)).toEqual(['sys-5', 'sys-4']);
    // Two tested backpacks that disagree: neither is guessed, the tech picks the one in hand.
    const tested = { ...spare(5, 3), calibration_status: 'field_verified' };
    expect((await runCard({ service_type: 'Tree & Shrub Care' }, [tested, spare(4, 2)])).tank).toMatchObject({ calibrated: false, carrierGalPer1000: null });
    systems.splice(-2);

    // With #2 and #3 off, a tree & shrub visit never falls back to a tank or to #1.
    const tsNoSpare = await runCard({ service_type: 'Tree & Shrub Care' });
    expect(tsNoSpare.tank).toMatchObject({ calibrated: false, carrierGalPer1000: null, reason: 'No carrier rate on file' });
    expect(tsNoSpare.tank.rigs).toEqual([]);

    // Lawn visit: defaults to Tank #1 (2.0 gal/1k), hides Tank #2, keeps FlowZone backpack.
    const lawn = await runCard({ service_type: 'Lawn Care' });
    expect(lawn.tank).toMatchObject({ calibrated: true, source: 'rig', carrierGalPer1000: 2, tankCapacityGal: 110, systemName: '110-Gallon Spray Tank #1' });
    expect(lawn.tank.rigs.map((r) => r.equipmentSystemId)).toEqual(['sys-1', 'sys-3']);
  });

  test('word-boundary call summary, no duplicate Visit note in paragraph, and hidden Tank/Spray check on assessments', async () => {
    const longCall = 'Adam called back regarding her request for a pest control estimate for wasp nest removal. He let her know he would send over the estimate shortly after checking.';
    const deps = {
      getRecentCalls: async () => [{ call_summary: longCall, direction: 'outbound', created_at: new Date('2026-09-03T15:00:00Z') }],
      getHourly: async () => null,
      protocols: { programs: [] },
    };
    const base = factsDb({
      'scheduled_services as ss': {
        ...visit(false),
        service_type: 'Waves Assessment',
        service_category: 'inspection',
        service_key: 'lawn_inspection',
        notes: 'Self-booked via portal',
      },
      property_preferences: { ...prefs, special_instructions: null, access_notes: null, parking_notes: null, pet_details: null, pets_secured_plan: null, chemical_sensitivities: false, away_mode_until: null, property_gate_code: null },
    });
    const dbh = Object.assign((table) => Object.assign(base(table), { update: () => ({ catch: async () => null }) }), { raw: base.raw });
    const card = await jobCard.buildJobCard('svc1', { dbh, deps, now: new Date('2026-09-04T12:00:00Z') });

    // Call summary truncates at a word boundary with an ellipsis (never mid-word "estima").
    expect(card.paragraph.text).not.toMatch(/\bestima\b/);
    expect(card.paragraph.text).toContain('estimate…');
    expect(card.paragraph.text).not.toContain('….');
    // Visit note renders under notes.visitNotes and is NOT duplicated inside paragraph.text.
    expect(card.notes.visitNotes).toBe('Self-booked via portal');
    expect(card.paragraph.text).not.toContain('note: Self-booked via portal');
    // Assessment stop hides Tank and Spray check.
    expect(card.hideTank).toBe(true);
    expect(card.hideSprayCheck).toBe(true);
  });

  describe('why they booked', () => {
    const deps = { getRecentCalls: async () => [], getHourly: async () => null, protocols: { programs: [] } };
    const booked = { customer_request: 'Still seeing roaches under the sink, try 4545# at the gate', customer_request_source: 'picker', customer_request_pests: '["german_roach","ant"]' };
    const load = (row) => jobCard.loadJobCardFacts('svc1', factsDb({ 'scheduled_services as ss': { ...visit(false), ...row }, property_preferences: prefs }), deps);

    test('the words, their source and the picked pests are code-scrubbed and never enter the paragraph', async () => {
      const plain = await load({});
      const out = await load(booked);
      expect(jobCard.buildTemplateParagraph(out.facts)).toBe(jobCard.buildTemplateParagraph(plain.facts));
      expect(out.facts).not.toHaveProperty('customerRequest');
      expect(out.notes.customerRequest).toEqual({ text: expect.stringMatching(/^Still seeing roaches under the sink/), source: 'picker', pests: ['german roach', 'ant'] });
      expect(out.notes.customerRequest.text).not.toContain('4545');
    });

    test('nothing recorded is null; an unknown source is not trusted', async () => {
      expect((await load({})).notes.customerRequest).toBeNull();
      expect((await load({ customer_request: 'Ants by the pool', customer_request_source: 'email' })).notes.customerRequest).toEqual({ text: 'Ants by the pool', source: null, pests: [] });
    });

    // factsDb's chain is not awaitable as a list; sms_log gets one that is.
    const onSite = { status: 'on_site' };
    const smsReads = { count: 0, until: null, since: null, grouped: [] };
    beforeEach(() => { smsReads.count = 0; smsReads.until = null; smsReads.since = null; smsReads.grouped = []; });
    const withTexts = (row, texts) => {
      const base = factsDb({ 'scheduled_services as ss': { ...visit(false), ...row }, property_preferences: prefs });
      return Object.assign((table) => {
        if (table !== 'sms_log') return base(table);
        const chain = {};
        for (const m of ['whereRaw', 'select', 'orderBy']) chain[m] = () => chain;
        let size = Infinity; let skip = 0; let before = Infinity; let after = -Infinity;
        chain.offset = (n) => { skip = n; return chain; };
        chain.where = (...args) => {
          // excludeRecruitingSmsLog's grouped predicate: record that it was applied.
          if (typeof args[0] === 'function') { smsReads.grouped.push(args[0].name); return chain; }
          if (args[0] === 'created_at' && args[1] === '<') { before = new Date(args[2]).getTime(); smsReads.until = new Date(args[2]); }
          if (args[0] === 'created_at' && args[1] === '>=') { after = new Date(args[2]).getTime(); smsReads.since = new Date(args[2]); }
          return chain;
        };
        chain.limit = (n) => { size = n; return chain; };
        const page = () => texts.map((t, i) => ({ id: `sms-${i}`, ...t })).filter((t) => { const at = Date.parse(t.created_at); return at < before && at >= after; }).slice(skip, skip + size);
        chain.then = (res, rej) => (texts instanceof Error ? Promise.reject(texts) : Promise.resolve(page())).then(res, rej);
        smsReads.count += 1;
        return chain;
      }, { raw: base.raw });
    };

    test('the customer\'s texts, newest three, tapbacks dropped, codes scrubbed', async () => {
      const texts = [
        { created_at: '2026-09-03T15:00:00Z', message_body: 'Liked "Your visit is confirmed"', message_type: 'sms' },
        { created_at: '2026-09-02T15:00:00Z', message_body: 'Ants are back by the pool, gate is 4545#', message_type: 'sms' },
        { created_at: '2026-09-01T15:00:00Z', message_body: 'Thanks', message_type: 'sms_reaction' },
        { created_at: '2026-08-30T15:00:00Z', message_body: 'Also wasps by the lanai', message_type: 'sms' },
        { created_at: '2026-08-29T15:00:00Z', message_body: 'See you Thursday', message_type: 'sms' },
        { created_at: '2026-08-28T15:00:00Z', message_body: 'Fourth one', message_type: 'sms' },
      ];
      const out = await jobCard.loadJobCardFacts('svc1', withTexts(onSite, texts), deps);
      expect(out.notes.customerTexts.map((t) => t.date)).toEqual(['2026-09-02', '2026-08-30', '2026-08-29']);
      expect(out.notes.customerTexts[0].text).toMatch(/^Ants are back by the pool/);
      expect(out.notes.customerTexts[0].text).not.toContain('4545');
      // Texts stay display-only: the paragraph never reads them.
      expect(JSON.stringify(out.facts)).not.toContain('pool');
    });

    test('a text from before the last completed service never shows (owner 2026-12-23)', async () => {
      const spy = jest.spyOn(require('../services/tech-visit-texts'), 'lastServiceDay').mockResolvedValue('2026-08-31');
      try {
        const out = await jobCard.loadJobCardFacts('svc1', withTexts(onSite, [
          { created_at: '2026-09-02T15:00:00Z', message_body: 'Ants are back by the pool', message_type: 'sms' },
          { created_at: '2026-08-30T15:00:00Z', message_body: 'Also wasps by the lanai', message_type: 'sms' },
        ]), deps);
        expect(out.notes.customerTexts.map((t) => t.date)).toEqual(['2026-09-02']);
      } finally {
        spy.mockRestore();
      }
    });

    test('a long run of tapbacks never hides the real text before it (Codex r1)', async () => {
      // 300 tapbacks only their body gives away: more than any fixed page cap (Codex r2).
      const tapbacks = Array.from({ length: 300 }, (_, i) => ({ created_at: new Date(Date.parse('2026-09-03T15:00:00Z') - i * 60000).toISOString(), message_body: 'Liked "Your visit is confirmed"', message_type: 'sms' }));
      const out = await jobCard.loadJobCardFacts('svc1', withTexts(onSite, [...tapbacks, { created_at: '2026-09-01T15:00:00Z', message_body: 'Ants are back by the pool', message_type: 'sms' }]), deps);
      expect(out.notes.customerTexts).toEqual([{ date: '2026-09-01', text: 'Ants are back by the pool' }]);
    });

    test('rows sharing one timestamp across a page edge are never skipped (Codex r6)', async () => {
      // 30 rows at the SAME instant: 29 tapbacks, then the real text — past the first page of 25.
      const same = '2026-09-03T15:00:00Z';
      const rows = [...Array.from({ length: 29 }, () => ({ created_at: same, message_body: 'Liked "Your visit is confirmed"', message_type: 'sms' })), { created_at: same, message_body: 'Wasps by the lanai door', message_type: 'sms' }];
      const out = await jobCard.loadJobCardFacts('svc1', withTexts(onSite, rows), deps);
      expect(out.notes.customerTexts).toEqual([{ date: '2026-09-03', text: 'Wasps by the lanai door' }]);
    });

    test('recruiting rows are excluded by the shared sms_log predicate (Codex r4)', async () => {
      await jobCard.loadJobCardFacts('svc1', withTexts(onSite, []), deps);
      expect(smsReads.grouped).toContain('recruitingSmsLogFilter');
      // The real predicate drops job_* rows and keeps the rest.
      const { excludeRecruitingSmsLog } = require('../utils/recruiting-thread-scope');
      const sql = excludeRecruitingSmsLog(require('knex')({ client: 'pg' })('sms_log')).toString();
      expect(sql).toContain('"message_type" is null or "sms_log"."message_type" not like');
      expect(sql).toContain('job');
    });

    test('the texts window is the 14 ET days up to the visit day, never past now (owner 2026-10-03)', async () => {
      const { textsWindow } = jobCard._test;
      // A past visit: its own day closes the window.
      const past = textsWindow('2026-09-04', new Date('2026-10-03T12:00:00Z'));
      expect(past.since.toISOString()).toBe('2026-08-22T04:00:00.000Z');
      expect(past.until.toISOString()).toBe('2026-09-05T04:00:00.000Z');
      // Today's visit: up to this read, so a text sent inside the arrival window shows.
      const now = new Date('2026-09-04T13:30:00Z');
      expect(textsWindow('2026-09-04', now).until).toEqual(now);
      // A future visit: still the 14 days before it, ending now.
      const ahead = textsWindow('2026-09-10', now);
      expect(ahead.since.toISOString()).toBe('2026-08-28T04:00:00.000Z');
      expect(ahead.until).toEqual(now);
      // The read uses exactly that window, whatever the visit's status or stamps.
      await jobCard.loadJobCardFacts('svc1', withTexts({ status: 'rescheduled', actual_start_time: '2026-08-20T14:00:00Z' }, []), deps);
      expect(smsReads.since.toISOString()).toBe('2026-08-22T04:00:00.000Z');
      expect(smsReads.until.toISOString()).toBe('2026-09-05T04:00:00.000Z');
    });

    test('visitDryNeed reads the card\'s products, asks for no forecast and records nothing (owner 2026-12-26)', async () => {
      const getHourly = jest.fn();
      const recordSprayRainShadow = jest.fn();
      const need = await jobCard.visitDryNeed('svc1', { dbh: withTexts({}, []), deps: { ...deps, protocols: {}, getHourly, recordSprayRainShadow }, now: new Date('2026-09-04T12:00:00Z') });
      expect(need === null || need.hours > 0).toBe(true);
      expect(smsReads.count).toBe(0);
      expect(getHourly).not.toHaveBeenCalled();
      expect(recordSprayRainShadow).not.toHaveBeenCalled();
    });

    test('readiness builds never read texts or photos (Codex r1)', async () => {
      process.env.GATE_VISIT_PREP_PHOTOS = 'true';
      const spy = jest.spyOn(require('../services/visit-prep'), 'customerFlaggedFacts').mockResolvedValue(null);
      try {
        await jobCard.buildJobCard('svc1', { dbh: withTexts({}, []), readinessOnly: true, deps: { ...deps, protocols: {} }, now: new Date('2026-09-04T12:00:00Z') });
        expect(smsReads.count).toBe(0);
        expect(spy).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); delete process.env.GATE_VISIT_PREP_PHOTOS; }
    });

    // Truck kit (docs/tool-inventory-tracker-scope.md PR 2): the readiness
    // poll carries the tools exception, keyed on the visit's technician and
    // service line.
    test('readiness adds the truck tool gap', async () => {
      const truckKit = require('../services/truck-kit');
      const spy = jest.spyOn(truckKit, 'toolGapIssue').mockResolvedValue({ kind: 'tools', status: 'hold', label: 'Truck lacks Moisture meter', tools: ['moisture_meter'] });
      try {
        const lit = await jobCard.buildJobCard('svc1', { dbh: withTexts({}, []), readinessOnly: true, deps: { ...deps, protocols: {} }, now: new Date('2026-09-04T12:00:00Z') });
        expect(spy).toHaveBeenCalledWith(expect.objectContaining({ serviceLine: expect.any(String), serviceType: expect.any(String), addons: expect.any(Array) }), expect.anything());
        expect(lit.issues).toContainEqual({ kind: 'tools', status: 'hold', label: 'Truck lacks Moisture meter', tools: ['moisture_meter'] });
        // A failed kit read never takes the poll down: the other holds stand.
        spy.mockRejectedValueOnce(new Error('kit_key column missing'));
        const degraded = await jobCard.buildJobCard('svc1', { dbh: withTexts({}, []), readinessOnly: true, deps: { ...deps, protocols: {} }, now: new Date('2026-09-04T12:00:00Z') });
        expect(degraded.issues.some((issue) => issue.kind === 'tools')).toBe(false);
        expect(Array.isArray(degraded.issues)).toBe(true);
      } finally { spy.mockRestore(); }
    });

    test('an unreadable text history is null, not an empty list', async () => {
      const out = await jobCard.loadJobCardFacts('svc1', withTexts({}, new Error('down')), deps);
      expect(out.notes.customerTexts).toBeNull();
    });

    test('photos: only with GATE_VISIT_PREP_PHOTOS, from the Visit Brief reader; ids and dates never scrubbed', async () => {
      const visitPrep = require('../services/visit-prep');
      const flagged = [{ id: 'sub1', sentAt: '2026-09-03T12:00:00.000Z', topic: 'pest', locationOnProperty: 'back_yard', note: 'Nest by gate 4545#', photoIds: ['aaaa-4545-bbbb'] }];
      const spy = jest.spyOn(visitPrep, 'customerFlaggedFacts').mockResolvedValue(flagged);
      try {
        expect((await load({})).notes).not.toHaveProperty('prepPhotos');
        expect(spy).not.toHaveBeenCalled();
        process.env.GATE_VISIT_PREP_PHOTOS = 'true';
        const out = await load({});
        expect(out.notes.prepPhotos).toEqual([{ sentAt: '2026-09-03T12:00:00.000Z', topic: 'pest', locationOnProperty: 'back_yard', note: expect.not.stringContaining('4545'), photoIds: ['aaaa-4545-bbbb'] }]);
        spy.mockRejectedValueOnce(new Error('down'));
        expect((await load({})).notes).not.toHaveProperty('prepPhotos');
        spy.mockResolvedValueOnce(null);
        expect((await load({})).notes.prepPhotos).toBeNull();
      } finally {
        spy.mockRestore();
        delete process.env.GATE_VISIT_PREP_PHOTOS;
      }
    });
  });

  test('the full card is the template paragraph and writes nothing (model rewrite and cache removed 2026-10-03)', async () => {
    const update = jest.fn();
    const base = factsDb({ 'scheduled_services as ss': { ...visit(false), job_card: JSON.stringify({ source: 'model', text: 'An old cached model paragraph.' }) }, property_preferences: prefs });
    const dbh = Object.assign(table => Object.assign(base(table), { update }), { raw: base.raw });
    const card = await jobCard.buildJobCard('svc1', { dbh, deps: { getRecentCalls: async () => [], getHourly: async () => null, protocols: { programs: [] } }, now: new Date('2026-09-04T12:00:00Z') });
    expect(card.paragraph.source).toBe('template');
    expect(card.paragraph.text).toMatch(/^Pets: dog \(crated in garage\)/);
    expect(card.paragraph.text).not.toContain('old cached');
    expect(update).not.toHaveBeenCalled();
    expect(jobCard).not.toHaveProperty('writeParagraph');
    expect(jobCard).not.toHaveProperty('validateParagraph');
  });

  test('buildJobCard exposes scheduledDate and visitTexts flag only when GATE_TECH_VISIT_TEXTS is on', async () => {
    const baseDb = factsDb({
      'scheduled_services as ss': { ...visit(false), scheduled_date: '2026-09-04' },
      property_preferences: prefs,
    });
    const prev = process.env.GATE_TECH_VISIT_TEXTS;
    try {
      delete process.env.GATE_TECH_VISIT_TEXTS;
      const offCard = await jobCard.buildJobCard('svc1', {
        dbh: baseDb,
        deps: { getRecentCalls: async () => [], getHourly: async () => null, protocols: { programs: [] } },
        now: new Date('2026-09-04T12:00:00Z'),
      });
      expect(offCard.scheduledDate).toBe('2026-09-04');
      expect(offCard).not.toHaveProperty('visitTexts');

      process.env.GATE_TECH_VISIT_TEXTS = 'true';
      const onCard = await jobCard.buildJobCard('svc1', {
        dbh: baseDb,
        deps: { getRecentCalls: async () => [], getHourly: async () => null, protocols: { programs: [] } },
        now: new Date('2026-09-04T12:00:00Z'),
      });
      expect(onCard.scheduledDate).toBe('2026-09-04');
      expect(onCard.visitTexts).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.GATE_TECH_VISIT_TEXTS;
      else process.env.GATE_TECH_VISIT_TEXTS = prev;
    }
  });

  test('schedule readiness uses the resolver without building a paragraph, or returning private facts', async () => {
    const update = jest.fn();
    const base = factsDb({ 'scheduled_services as ss': visit(false), property_preferences: prefs });
    const dbh = Object.assign(table => Object.assign(base(table), { update }), { raw: base.raw });
    const result = await jobCard.buildJobCard('svc1', {
      dbh, readinessOnly: true,
      deps: { getRecentCalls: async () => [], getHourly: async () => null, protocols: {} },
      now: new Date('2026-09-04T12:00:00Z'),
    });
    expect(result).toEqual({ serviceId: 'svc1', checkedAt: '2026-09-04T12:00:00.000Z', issues: [{ kind: 'protocol', status: 'unknown', label: 'No products resolved' }], stock: [], products: [], tanks: [], dryNeed: null, gear: null });
    expect(update).not.toHaveBeenCalled();
  });

  // Owner 2026-12-21: a jug that cannot fill one 4-gallon tank is short, read from the visit's own mix rows.
  test('a quarterly pest visit is short of the first tank, on the strip and on the card, and still orders a pack', async () => {
    const crosscheck = { id: 'cc', name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120', category: 'insecticide', active: true, label_verified_at: '2026-07-12', default_rate: '0.33-1', default_unit: 'fl_oz/gal', inventory_unit: 'fl_oz', low_stock_threshold: 128 };
    const read = (onHand, options = {}, stock = {}) => {
      const base = factsDb({ 'scheduled_services as ss': { ...visit(false), scheduled_date: '2026-09-05', service_key: 'pest_general_quarterly', service_category: 'pest_control' }, property_preferences: prefs, products_catalog: [{ ...crosscheck, ...stock, inventory_on_hand: onHand }], product_aliases: [] });
      const dbh = Object.assign((table) => Object.assign(base(table), { update: () => ({ catch: async () => null }) }), { raw: base.raw });
      return jobCard.buildJobCard('svc1', { dbh, deps: { getRecentCalls: async () => [], getHourly: async () => null }, now: new Date('2026-09-04T12:00:00Z'), ...options });
    };
    const strip = async (onHand, stock) => (await read(onHand, { readinessOnly: true }, stock)).issues;
    expect(await strip(1)).toEqual([{ kind: 'stock', status: 'hold', label: 'Short: LESCO Crosscheck Plus, 1 fl oz left, needs 2.5' }]);
    expect(await strip(128)).toEqual([{ kind: 'stock', status: 'low', label: 'Low stock: LESCO Crosscheck Plus, 128 fl oz left' }]);
    // Stock kept by weight does not compare with a mix by volume: only the low mark speaks.
    expect(await strip(1, { inventory_unit: 'lb' })).toEqual([{ kind: 'stock', status: 'low', label: 'Low stock: LESCO Crosscheck Plus, 1 lb left' }]);
    const row = async (onHand) => (await read(onHand)).products.find((p) => p.id === 'cc');
    const short = await row(1);
    expect(short).toMatchObject({ short: true, tankNeed: { amount: 2.5, unit: 'fl_oz' }, demand: null, planned: null, stockNote: null });
    // The order is the pack rule's, as for any product with no planned amount: never the few ounces the tank misses.
    const low = await row(128);
    expect(low).toMatchObject({ short: false, lowStock: true });
    expect(low.tankNeed).toBeNull();
    expect(short.order).toEqual(low.order);
  });

  // Spray rain rules (owner 2026-10-26, plan page "Visit-Day Rain Rule"): the strip shows the rain-rule verdict
  // and records it. Owner 2026-10-29: the rain rules warn and never hold.
  describe('rain rules on the readiness poll', () => {
    const talstar = { id: 't', name: 'Talstar P', category: 'insecticide', epa_reg_number: '91234-145', label_verified_at: '2026-07-12', active: true };
    const protocols = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Talstar P 1 fl oz/gal' }] } };
    // A 10:00 ET start (14:00Z) read at 8:00 ET.
    const hourly = (pop) => [14, 15, 16, 17, 18].map((h) => ({ startTime: `2026-09-04T${h}:00:00Z`, temperatureF: 85, windMph: 5, rainChance: pop }));
    const poll = (pop, extra = {}) => jobCard.buildJobCard('svc1', {
      dbh: factsDb({ 'scheduled_services as ss': { ...visit(false), window_start: '10:00', latitude: 27.4, longitude: -82.5 }, property_preferences: prefs, products_catalog: [talstar], product_aliases: [] }),
      readinessOnly: true,
      deps: { getRecentCalls: async () => [], getHourly: async () => hourly(pop), protocols, ...extra },
      now: new Date('2026-09-04T12:00:00Z'),
    });
    const weather = (result) => result.issues.find((issue) => issue.kind === 'weather') || null;

    test('above 60% at the start is a caution, above 80% the Warning level, 60% or less no chip', async () => {
        const recordSprayRainShadow = jest.fn(async () => null);
      expect(weather(await poll(65, { recordSprayRainShadow }))).toEqual({ kind: 'weather', status: 'caution', label: 'Rain likely 10 AM · Talstar P', product: 'Talstar P', words: '65% chance of rain at 10 AM. No spraying during rain.' });
      expect(weather(await poll(85, { recordSprayRainShadow }))).toEqual({ kind: 'weather', status: 'caution', label: 'Rain very likely 10 AM · Talstar P', product: 'Talstar P', words: '85% chance of rain at 10 AM. No spraying during rain.' });
      expect(weather(await poll(60, { recordSprayRainShadow }))).toBeNull();
    });

    test('the record keeps counting, with the live check on both sides and nothing held', async () => {
        const recordSprayRainShadow = jest.fn(async () => null);
      await poll(85, { recordSprayRainShadow });
      await new Promise((resolve) => setImmediate(resolve));
      expect(recordSprayRainShadow).toHaveBeenCalledTimes(1);
      const [arg] = recordSprayRainShadow.mock.calls[0];
      const issue = { kind: 'weather', status: 'caution', label: 'Rain very likely 10 AM · Talstar P', product: 'Talstar P', words: '85% chance of rain at 10 AM. No spraying during rain.' };
      expect(arg.live).toEqual({ hold: false, issue });
      expect(arg.shadow.issue).toEqual(issue);
      expect(arg.shadow.verdicts).toEqual([expect.objectContaining({ productId: 't', verdict: 'caution', reason: '85% chance of rain at 10 AM. No spraying during rain.' })]);
      expect(arg.serviceInstant.toISOString()).toBe('2026-09-04T14:00:00.000Z');
      // A failed record never takes the poll down.
      const failing = jest.fn(async () => { throw new Error('relation does not exist'); });
      expect(weather(await poll(85, { recordSprayRainShadow: failing }))).toEqual(issue);
    });

    test('an add-on\'s product takes its add-on\'s Waves rule, not the visit\'s (Codex P2)', async () => {
        const talus = { id: 'u', name: 'Talus IGR', category: 'insecticide', default_rate: '0.5', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12', active: true };
      // Rain at noon: inside the Tree & Shrub 3 h from a 10:00 start, outside the pest visit's 2 h.
      const getHourly = async () => [0, 0, 95, 0, 0].map((rainChance, i) => ({ startTime: `2026-09-04T${14 + i}:00:00Z`, temperatureF: 85, windMph: 5, rainChance }));
      const card = (rows, cardProtocols) => jobCard.buildJobCard('svc1', {
        dbh: factsDb({ 'scheduled_services as ss': { ...visit(false), window_start: '10:00', latitude: 27.4, longitude: -82.5 }, property_preferences: prefs, products_catalog: [talstar, talus], product_aliases: [], ...rows }),
        readinessOnly: true,
        deps: { getRecentCalls: async () => [], getHourly, protocols: cardProtocols },
        now: new Date('2026-09-04T12:00:00Z'),
      });
      const onHost = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Talstar P 1 fl oz/gal\nTalus IGR 0.5 fl oz/gal' }] } };
      expect(weather(await card({}, onHost))).toBeNull();
      const viaAddon = { ...protocols, tree_shrub: { visits: [{ visit: 9, month: 'Sep', primary: 'Talus IGR 0.5 fl oz/gal for whitefly/scale nymphs' }] } };
      expect(weather(await card({ 'scheduled_service_addons as a': [{ service_name: 'Tree & Shrub Care', category: 'tree_shrub' }] }, viaAddon)))
        .toEqual({ kind: 'weather', status: 'caution', label: 'Rain warning · Talus IGR', product: 'Talus IGR', words: '95% chance of rain at 12 PM. Needs 3 hours to dry.' });
    });
  });

  test('the rain window ends on the viewed visit date, today at the latest (Codex r14 P2)', async () => {
    const getAreaRainfall = jest.fn(async () => 0.4);
    const today = new Date();
    const past = await jobCard._test.loadRain7d(null, { lawn_water_area_id: 'a1' }, '2026-06-20', { getAreaRainfall });
    expect(past).toBe(0.4);
    expect(getAreaRainfall).toHaveBeenLastCalledWith('a1', '2026-06-14', '2026-06-20', null);
    // A future-dated visit is bounded at today.
    await jobCard._test.loadRain7d(null, { lawn_water_area_id: 'a1' }, '2099-01-01', { getAreaRainfall });
    expect(getAreaRainfall.mock.calls[1][2] <= today.toISOString().slice(0, 10)).toBe(true);
    expect(await jobCard._test.loadRain7d(null, {}, '2026-06-20', { getAreaRainfall })).toBeNull();
  });

  test('pet presence is in the paragraph even without a securing plan (P1)', () => {
    expect(jobCard.buildTemplateParagraph({ ...baseFacts(), pets: 'dog' })).toContain('Pets: dog');
  });
});

describe('PR review r8', () => {
  test('a failed product_aliases read is the catalog outage (P2)', async () => {
    const dbh = (table) => {
      const chain = {};
      for (const m of ['where', 'whereIn', 'select']) chain[m] = () => chain;
      chain.catch = (fn) => (table === 'product_aliases' ? Promise.resolve(fn(new Error('db down'))) : Promise.resolve([{ id: 'p', name: 'P' }]));
      return chain;
    };
    await expect(jobCard._test.loadCatalog(dbh)).rejects.toMatchObject({ statusCode: 503, message: 'Product catalog unavailable' });
  });

  test('pack sizes come from the active verified mapping, highest confidence first; case_quantity is never a pack (P2 + hook P1)', async () => {
    const seen = [];
    const dbh = () => {
      const chain = {};
      for (const m of ['whereIn', 'whereNotNull', 'orderBy', 'select']) chain[m] = () => chain;
      chain.where = (arg) => { seen.push(arg); return chain; };
      chain.catch = async () => [
        { product_id: 'a', pack_size: '2.5 gal', case_quantity: '2', uom: 'gal' },
        { product_id: 'a', pack_size: '1 gal' },
        { product_id: 'b', pack_size: '32 fl_oz' },
      ];
      return chain;
    };
    expect(await jobCard._test.loadPackSizes(dbh, ['a', 'b', 'c'])).toEqual({ a: '2.5 gal', b: '32 fl_oz' });
    expect(seen).toContainEqual({ active: true, mapping_status: 'verified' });
  });
});

describe('follow-up PR: add-on lines + tank-search spray check', () => {
  test('the primary line is gated by catalog identity too; legacy rows keep the name match (hook P1)', async () => {
    const protocols = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Demand CS 0.4 fl oz/gal' }] }, cockroach: { visits: [{ visit: 1, month: 'Any', primary: 'Advion Gel 1 tube' }] }, bed_bug: { visits: [{ visit: 1, month: 'Any', primary: 'CrossFire 13 fl oz/gal' }] }, termite: { visits: [{ visit: 1, month: 'Any', primary: 'Termidor SC trench' }, { visit: 2, month: 'Any', primary: 'Recruit HD bait cartridges' }] } };
    const catalog = [{ id: 'd', name: 'Demand CS' }, { id: 'a', name: 'Advion Gel' }, { id: 'x', name: 'CrossFire' }, { id: 'r', name: 'Recruit HD' }, { id: 'td', name: 'Termidor SC' }];
    const run = (serviceType, serviceCategory) => jobCard.resolveVisitLines({ facts: { isLawn: false, serviceType, serviceCategory, scheduledDate: '2026-09-04', addons: [] }, protocols, catalog, dbh: () => ({}) });
    const inspection = await run('Pest Inspection Service', 'inspection');
    expect(inspection.lines).toEqual([]);
    expect(inspection.note).toBe('No treatment protocol for this service (inspection)');
    // Specialty (r3 P2): the bed-bug treatment's catalog category is
    // `specialty`; its name resolves the bed-bug program, while the rest of
    // the grab-bag (wildlife, tick, the general appointment) has no default.
    expect((await run('Bed Bug Treatment', 'specialty')).lines.map((l) => l.product.id)).toEqual(['x']);
    const wildlife = await run('Wildlife Trapping Service', 'specialty');
    expect(wildlife.lines).toEqual([]);
    expect(wildlife.note).toBe('No treatment protocol for this service (specialty)');
    expect((await run('Bed Bug Inspection', 'inspection')).lines).toEqual([]);
    expect((await run('Initial German Roach Knockdown', 'pest_control')).lines.map((l) => l.product.id)).toEqual(['a']);
    expect((await run('Quarterly Pest Control', 'pest_control')).lines.map((l) => l.product.id)).toEqual(['d']);
    // The composite pest + termite-bait service (r4 P1): the matcher's
    // deliberate termite pick (visit 2, the station steps) is honoured
    // inside pest_control's set, never replaced by general pest.
    const composite = await run('Quarterly Pest + Termite Bait Station', 'pest_control');
    expect(composite.visit.visit).toBe(2);
    expect(composite.lines.map((l) => l.product.id)).toEqual(['r']);
    // No identity (legacy row) → the name match as before.
    expect((await run('Quarterly Pest Control', null)).lines.map((l) => l.product.id)).toEqual(['d']);
    // A lawn-named inspection never builds the lawn plan (hook P1).
    const buildPlan = jest.fn();
    const lawnInspection = await jobCard.resolveVisitLines({ facts: { isLawn: true, serviceId: 'svc1', serviceType: 'Lawn Assessment Service', serviceCategory: 'inspection', scheduledDate: '2026-09-04', addons: [] }, protocols, catalog, dbh: () => ({}), deps: { buildPlan } });
    expect(buildPlan).not.toHaveBeenCalled();
    expect(lawnInspection.lines).toEqual([]);
    expect(lawnInspection.note).toBe('No treatment protocol for this service (inspection)');
  });

  test('card line text keeps the instruction, never the dosing value (hook P1)', () => {
    const { describeLine } = jobCard._test;
    expect(describeLine('Celsius WG 0.113 oz per 1,000 sq ft if rotation calls for IRAC 7C')).toBe('Celsius WG if rotation calls for IRAC 7C');
    expect(describeLine('Distance IGR 6 fl oz/100 gal foliar, only if crawlers are present')).toBe('Distance IGR foliar, only if crawlers are present');
    expect(describeLine('Headway G 3 lbs/1000 broadcast')).toBe('Headway G broadcast');
    expect(describeLine('IMA-jet or Propizol only when diagnosis supports it')).toBe('IMA-jet or Propizol only when diagnosis supports it');
    // Real protocol formats (hook P1): percentages, ranges, per-100-gal, tsp/gal, and owner prices.
    expect(describeLine('TriTek spray oil: 1.0% standard, 1.5% only with active scale/mites and safe weather ($6.08)')).toBe('TriTek spray oil: standard, only with active scale/mites and safe weather');
    expect(describeLine('TriTek spray oil: 1.0-1.5% only if safe ($6.08)')).toBe('TriTek spray oil: only if safe');
    expect(describeLine('KPHITE 7LP: 1-2 qt/100 gal, FRAC P07 where root/oomycete risk is justified ($4.68)')).toBe('KPHITE 7LP: FRAC P07 where root/oomycete risk is justified');
    expect(describeLine('Liquid copper (Southern Ag 27.15%): 1-2 tsp/gal for labeled leaf spot, separate from oil ($11.35)')).toBe('Liquid copper (Southern Ag): for labeled leaf spot, separate from oil');
    expect(describeLine('Mainspring GNL: 4-8 fl oz/100 gal, IRAC 28 where target pest fits ($26.98)')).toBe('Mainspring GNL: IRAC 28 where target pest fits');
    expect(describeLine('LESCO 24-0-11 75% PolyPlus fert ($8.68)')).toBe('LESCO 24-0-11 PolyPlus fert');
  });

  test('a lineMeta line phrased "if …" stays conditional too (hook P1)', () => {
    const catalog = [{ id: 't', name: 'TriTek' }, { id: 'c', name: 'Celsius WG' }];
    const visit = {
      primary: 'Celsius WG 1 oz\nTriTek 1 gal only if crawlers are present',
      secondary: '',
      lineMeta: { 'Celsius WG 1 oz': { catalogProductHints: ['Celsius WG'] }, 'TriTek 1 gal only if crawlers are present': { catalogProductHints: ['TriTek'] } },
    };
    expect(jobCard._test.linesFromLineMeta(visit, catalog).map((l) => [l.product.id, l.role, l.selected])).toEqual([['c', 'base', true], ['t', 'conditional', false]]);
  });

  test('non-"if" conditions on primary lines are conditional too; placement and legality phrasing is not (r3 P2)', () => {
    const { isConditionalLine, linesFromProtocolText, linesFromLineMeta } = jobCard._test;
    for (const raw of [
      'KPHITE 7LP: 1-2 qt/100 gal, FRAC P07 where root/oomycete risk is justified ($4.68)',
      'Liquid copper (Southern Ag 27.15%): 1-2 tsp/gal for labeled leaf spot/bacterial disease, separate from oil ($11.35)',
      'TriTek spray oil: 1.0% early morning only when plant/weather safe ($6.08)',
      'Fe/Mn micros: label rate where deficiency symptoms justify ($2.85)',
      'Mainspring GNL: 4-8 fl oz/100 gal, IRAC 28 where target pest fits ($26.98)',
      'Kelp/humates via NutriRoot drench — premium/stressed accounts only ($5.65)',
      '13-0-13 ornamental fertilizer: 0.25-0.50 lb N/1,000 sq ft equivalent where needed ($4.32)',
      'Floramite for confirmed mites ($6.02)',
      'Spot treat cracks, crevices, or harborages as needed',
    ]) expect([raw, isConditionalLine(raw)]).toEqual([raw, true]);
    for (const raw of [
      'Talus IGR: label rate for whitefly/scale nymphs, IRAC 16 ($4.69)',
      'Kontos: 1.7-3.4 fl oz/100 gal, IRAC 23 ($13.52)',
      'IGR where label allows',
      '8-2-12 palm fertilizer: 1.5 lb/100 sq ft canopy/root-zone where ordinance allows ($5.31)',
      'Interior crack/edge treatment where pets rest',
      'Snapshot 2.5TG Q3: 2.3-3.45 lb/1,000 sq ft beds; water in ($17.16)',
    ]) expect([raw, isConditionalLine(raw)]).toEqual([raw, false]);
    const catalog = [{ id: 'k', name: 'KPHITE 7LP' }, { id: 'l', name: 'Liquid copper' }, { id: 't', name: 'Talus IGR' }];
    const visit = { primary: 'Talus IGR: label rate for whitefly/scale nymphs\nKPHITE 7LP: 1-2 qt/100 gal, FRAC P07 where root/oomycete risk is justified\nLiquid copper: 1-2 tsp/gal for labeled leaf spot', secondary: '' };
    expect(linesFromProtocolText(visit, catalog).map((l) => [l.product.id, l.role, l.selected])).toEqual([['t', 'base', true], ['k', 'conditional', false], ['l', 'conditional', false]]);
    const meta = { ...visit, lineMeta: { 'KPHITE 7LP: 1-2 qt/100 gal, FRAC P07 where root/oomycete risk is justified': { catalogProductHints: ['KPHITE 7LP'] }, 'Talus IGR: label rate for whitefly/scale nymphs': { catalogProductHints: ['Talus IGR'] } } };
    expect(linesFromLineMeta(meta, catalog).map((l) => [l.product.id, l.selected])).toEqual([['k', false], ['t', true]]);
  });

  test('a primary protocol line phrased "if …" stays conditional (hook P1)', () => {
    const catalog = [{ id: 'd', name: 'Distance IGR' }, { id: 't', name: 'TriTek' }, { id: 'c', name: 'Celsius WG' }];
    const visit = { primary: 'Celsius WG 1 oz\nDistance IGR 6 fl oz if rotation calls for IRAC 7C\nTriTek 1 gal only if crawlers are present', secondary: '' };
    const lines = jobCard._test.linesFromProtocolText(visit, catalog);
    expect(lines.map((l) => [l.product.id, l.role, l.selected])).toEqual([['c', 'base', true], ['d', 'conditional', false], ['t', 'conditional', false]]);
  });

  test('a spray-check Hold warns beside the card amount like the tank search (hook P1, owner 2026-11-26)', async () => {
    const line = { raw: 'x', role: 'base', selected: true, product: { id: 'p', name: 'P', rate_unit: 'fl oz', inventory_on_hand: 1, inventory_unit: 'fl oz', label_verified_at: '2026-08-01' }, planMix: { amount: 12.4, amountUnit: 'fl oz' } };
    const facts = { customerId: 'c1', scheduledDate: '2026-09-04' };
    const [held] = await jobCard._test.buildProductCards({ facts, lines: [line], verdicts: [{ productId: 'p', verdict: 'hold', reason: 'wind over 10 mph' }], packSizes: {} });
    expect(held.planned).toEqual({ amount: 12.4, unit: 'fl oz' });
    expect(held.amountNote).toBe('Spray check: wind over 10 mph');
    // Demand (shortage, order quantity) is unaffected by the hold.
    expect(held.short).toBe(true);
    const [ok] = await jobCard._test.buildProductCards({ facts, lines: [line], verdicts: [{ productId: 'p', verdict: 'ok', reason: null }], packSizes: {} });
    expect(ok.planned).toEqual({ amount: 12.4, unit: 'fl oz' });
  });

  const program = { visits: [{ visit: 9, month: 'Sep', primary: 'Speedzone Southern 1 fl oz' }] };
  const catalog = [{ id: 'c', name: 'Celsius WG', rate_unit: 'oz' }, { id: 's', name: 'Speedzone Southern', rate_unit: 'fl oz' }];

  test('add-on lines resolve onto the card with their source and visit; unmatched, lawn and pest-default add-ons are reported, not dosed', async () => {
    const facts = {
      isLawn: false,
      serviceType: 'Quarterly Pest Control',
      scheduledDate: '2026-09-04',
      addons: [
        { name: 'Tree & Shrub Care', category: 'tree_shrub' },
        { name: 'Lawn Care', category: 'lawn_care' },
        { name: 'Mosquito', category: 'mosquito' },
        // Identity, not name (r2 P1): an inspection is never a treatment, and
        // a name the matcher would classify as pest resolves nothing without
        // a treatment category.
        { name: 'Pest Inspection Service', category: 'inspection' },
        { name: 'Bee/Wasp removal', category: null },
        // A specialized program inside the category (hook P1): the matcher's
        // cockroach pick is honoured because it is in pest_control's set.
        { name: 'Initial German Roach Knockdown', category: 'pest_control' },
      ],
    };
    const protocols = {
      pest: { visits: [{ visit: 1, month: 'Any', primary: 'Celsius WG 1 oz' }] },
      tree_shrub: program,
      cockroach: { visits: [{ visit: 1, month: 'Any', primary: 'Advion Gel 1 tube' }] },
    };
    const out = await jobCard.resolveVisitLines({ facts, protocols, catalog: [...catalog, { id: 'a', name: 'Advion Gel' }], dbh: () => ({}) });
    expect(out.lines.map((l) => [l.product.id, l.source || null])).toEqual([['c', null], ['s', 'Tree & Shrub Care'], ['a', 'Initial German Roach Knockdown']]);
    expect(out.addons).toMatchObject([
      { name: 'Tree & Shrub Care', products: 1, visit: { number: 9, month: 'Sep' }, note: null },
      { name: 'Lawn Care', products: 0, visit: null, note: 'Lawn add-on — no plan for this line on the card' },
      { name: 'Mosquito', products: 0, visit: null, note: 'No protocol matched this add-on' },
      { name: 'Pest Inspection Service', products: 0, visit: null, note: 'No treatment protocol for this add-on (inspection)' },
      { name: 'Bee/Wasp removal', products: 0, visit: null, note: 'No treatment protocol for this add-on (no catalog identity)' },
      { name: 'Initial German Roach Knockdown', products: 1, visit: { number: 1, month: 'Any' }, note: null },
    ]);
    const [, card] = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: out.lines, verdicts: [], packSizes: {} });
    expect(card.line).toBe('Tree & Shrub Care: Speedzone Southern');
  });

  test('an add-on that selects a product the primary lists as conditional wins the card through the merger (r1 P1)', async () => {
    const facts = { isLawn: false, serviceType: 'Quarterly Pest Control', scheduledDate: '2026-09-04', addons: [{ name: 'Tree & Shrub Care', category: 'tree_shrub' }] };
    const protocols = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Speedzone Southern 1 fl oz', secondary: 'Celsius WG 1 oz' }] }, tree_shrub: { visits: [{ visit: 9, month: 'Sep', primary: 'Celsius WG 1 oz' }] } };
    const out = await jobCard.resolveVisitLines({ facts, protocols, catalog, dbh: () => ({}) });
    expect(out.lines.filter((l) => l.product.id === 'c').map((l) => [l.selected, l.source || null])).toEqual([[false, null], [true, 'Tree & Shrub Care']]);
    const cards = await jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: out.lines, verdicts: [], packSizes: {} });
    const celsius = cards.find((c) => c.id === 'c');
    expect(cards).toHaveLength(2);
    expect(celsius.conditional).toBe(false);
    expect(celsius.line).toBe('Tree & Shrub Care: Celsius WG · Celsius WG');
    // Each card names the added service it is from; the visit's own products name none.
    expect(cards.map((c) => c.service)).toEqual([null, 'Tree & Shrub Care']);
  });

  test('a failed add-on read fails the card (503); rows carry the catalog category', async () => {
    const dbh = () => { const chain = {}; for (const m of ['leftJoin', 'where', 'orderBy', 'select']) chain[m] = () => chain; chain.catch = (fn) => Promise.resolve(fn(new Error('db down'))); return chain; };
    dbh.raw = (sql) => sql;
    await expect(jobCard._test.loadAddons(dbh, 'svc1')).rejects.toMatchObject({ statusCode: 503 });
    const ok = () => { const chain = {}; for (const m of ['leftJoin', 'where', 'orderBy', 'select']) chain[m] = () => chain; chain.catch = async () => [{ service_name: 'Tree & Shrub Care', category: 'tree_shrub' }, { service_name: 'Bee/Wasp removal', category: null }]; return chain; };
    ok.raw = (sql) => sql;
    // The booking's service key rides along (null when neither snapshot nor catalog row has one).
    expect(await jobCard._test.loadAddons(ok, 'svc1')).toEqual([{ name: 'Tree & Shrub Care', category: 'tree_shrub', serviceKey: null }, { name: 'Bee/Wasp removal', category: null, serviceKey: null }]);
  });

  test('a searched product booked through a non-lawn add-on is judged under that add-on, not the lawn plan (r2 P2)', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    const product = { id: 'd', name: 'Demand CS', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const visit = { customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'WaveGuard Lawn Care' };
    const rows = { scheduled_services: [visit], products_catalog: [product], equipment_calibrations: [live], scheduled_service_addons: [{ service_name: 'Quarterly Pest Control', category: 'pest_control' }], product_aliases: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [{ code: 'nitrogen_blackout', message: 'Nitrogen blackout is active.' }] }, mixCalculator: { items: [] } });
    const protocols = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Demand CS 0.4 fl oz/gal' }] } };
    const out = await jobCard.mixForProduct('d', 1, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-09-03T14:00:00Z') });
    // The plan is read (it governs a product it names — hook P1) but it does not name Demand CS, so its blackout says nothing here.
    expect(buildPlan).toHaveBeenCalled();
    expect(out.context).toEqual({ line: 'Quarterly Pest Control', conditional: false });
    expect(out.planBlocks).toEqual([]);
    // The protocol line's 0.4 fl oz/gal narrows the 0.2-0.8 label band (r5 P1).
    expect(out).toMatchObject({ amount: 0.4, amountMax: null, rateSource: 'protocol' });
  });

  test('an area add-on product is never dosed off the catalog default in the tank search: the label rate on the card governs (Codex round 6)', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    // A per-gallon catalog default that would dose 110 gal x 2 fl oz if the search were open.
    const product = { id: 'r', name: 'Roundup QuikPro SC', default_rate: '2', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const visit = { customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly' };
    const rows = { scheduled_services: [visit], products_catalog: [product], equipment_calibrations: [live], scheduled_service_addons: [{ service_name: 'Shell, Rock & Paver Weed Control', category: 'lawn_care', service_key: 'area_addon_hardscape_weed' }], product_aliases: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const protocols = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Demand CS 0.4 fl oz/gal' }] }, area_addon: require('../config/protocols.json').area_addon };
    const out = await jobCard.mixForProduct('r', 1, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-09-03T14:00:00Z') });
    expect(out.context).toEqual({ line: 'Shell, Rock & Paver Weed Control', conditional: false });
    // Owner 2026-11-26: no number exists here (the dose is the card's rate over the area sold), so the warning stands alone.
    expect(out.amount).toBeNull();
    expect(out.reason).toBe('Area add-on — apply the label rate on the card over the area sold; no tank amount');
    expect(out.warnings).toContain('Area add-on — apply the label rate on the card over the area sold; no tank amount');
  });

  // Owner 2026-11-26: the tank search carries the booked rate's own words and its grass restriction, as the card does.
  test('the Arena lawn insect spot add-on in the tank search keeps its St. Augustine restriction and carrier words', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    const arena = { id: 'ar', name: 'Arena 50 WDG', default_rate_per_1000: 0.3, rate_unit: 'oz', label_verified_at: '2026-07-12' };
    const visit = { customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly' };
    const run = async (scope) => {
      const rows = { scheduled_services: [visit], products_catalog: [arena], equipment_calibrations: [live], product_aliases: [],
        scheduled_service_addons: [{ service_name: 'Lawn Insect Spot Treatment', category: 'lawn_care', service_key: 'area_addon_lawn_insect_spot', ...(scope ? { area_addon_scope: JSON.stringify(scope) } : {}) }] };
      const dbh = (t) => {
        const table = String(t).split(' as ')[0];
        const chain = {};
        for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
        chain.first = async () => (rows[table] || [])[0] ?? null;
        chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
        chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
        return chain;
      };
      dbh.raw = (sql) => sql;
      const protocols = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Demand CS 0.4 fl oz/gal' }] }, area_addon: require('../config/protocols.json').area_addon };
      return jobCard.mixForProduct('ar', 1, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-09-03T14:00:00Z') });
    };
    const bermuda = await run({ tierSqFt: 1000, grassType: 'bermuda' });
    expect(bermuda).toMatchObject({ amount: null, ratePer1000: 0.2203, unit: 'oz', rateSource: 'governed' });
    expect(bermuda.governedRates[0].text).toContain('4 gal of water per 1,000 sq ft');
    // The label's own area basis, limit and safety line ride beside the rate, as on the card.
    expect(bermuda.governedRates).toEqual([expect.objectContaining({ service: 'Lawn Insect Spot Treatment', area: expect.any(String), limit: expect.any(String), safety: expect.stringContaining('blooming plants') })]);
    expect(bermuda.warnings).toContain('Grass on the estimate is bermuda, not St. Augustine (this rate is St. Augustine only)');
    expect((await run(null)).warnings).toContain('Grass on the estimate is not on this visit (the rate is St. Augustine only)');
    const ok = await run({ tierSqFt: 1000, grassType: 'st_augustine' });
    expect(ok.warnings.join(' ')).not.toMatch(/Grass on the estimate/);
  });

  // Owner 2026-11-26: a granular area add-on has no tank amount, and the rate beside the warning is the BOOKED add-on rate, not the catalog default.
  test('a granular area add-on shows its booked rate and unit in the tank search, never the catalog default', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    const snapshot = { id: 'sn', name: 'Snapshot 2.5TG', default_rate_per_1000: 9, rate_unit: 'oz', application_method: 'granular', label_verified_at: '2026-07-12' };
    const visit = { customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly' };
    const rows = { scheduled_services: [visit], products_catalog: [snapshot], equipment_calibrations: [live], scheduled_service_addons: [{ service_name: 'Bed Pre-Emergent Treatment', category: 'lawn_care', service_key: 'area_addon_bed_pre_emergent' }], product_aliases: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const protocols = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Demand CS 0.4 fl oz/gal' }] }, area_addon: require('../config/protocols.json').area_addon };
    const out = await jobCard.mixForProduct('sn', 1, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-09-03T14:00:00Z') });
    expect(out).toMatchObject({ amount: null, tankMixable: false, ratePer1000: 3.4, unit: 'lb', rateSource: 'governed' });
    expect(out.warnings.join(' ')).toMatch(/Not a tank mix/);
  });

  test('a product the add-on protocol lists as "if needed" gets its catalog dose with a warning in the tank search (r3 P1, owner 2026-11-26)', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    const product = { id: 'h', name: 'Headway', default_rate: '0.5-1', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const visit = { customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'WaveGuard Lawn Care' };
    const rows = { scheduled_services: [visit], products_catalog: [product], equipment_calibrations: [live], scheduled_service_addons: [{ service_name: 'Tree & Shrub Care', category: 'tree_shrub' }], product_aliases: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const buildPlan = jest.fn();
    // September's Headway line is secondary: "only for labeled ornamental disease and only if FRAC history allows".
    const protocols = { tree_shrub: { visits: [{ visit: 9, month: 'Sep', primary: 'Talus IGR: label rate for whitefly/scale nymphs', secondary: 'Headway only for labeled ornamental disease and only if FRAC history allows' }] } };
    const out = await jobCard.mixForProduct('h', 1, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-09-03T14:00:00Z') });
    // The lawn plan is read (it would govern a product it names — hook P1); it names nothing here.
    expect(buildPlan).toHaveBeenCalled();
    buildPlan.mockClear();
    expect(out.context).toEqual({ line: 'Tree & Shrub Care', conditional: true });
    expect(out.amount).toBe(0.5);
    expect(out.warnings).toEqual(['Listed as "if needed" on Tree & Shrub Care — confirm the call before mixing', 'Applies to: Headway only for labeled ornamental disease and only if FRAC history allows']);
    expect(out.useNotes.join(' ')).toMatch(/Listed as "if needed".*Applies to: Headway/);
    // The same product as a selected primary line doses normally.
    protocols.tree_shrub.visits[0] = { visit: 9, month: 'Sep', primary: 'Headway 0.75 fl oz/gal foliar', secondary: '' };
    const selected = await jobCard.mixForProduct('h', 1, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-09-03T14:00:00Z') });
    expect(selected.context).toEqual({ line: 'Tree & Shrub Care', conditional: false });
    // The line's 0.75 fl oz/gal inside the 0.5-1 label band is the dose (r5 P1).
    expect(selected).toMatchObject({ amount: 0.75, rateSource: 'protocol' });
    // The same guard on the PRIMARY non-lawn visit (hook P1): a Tree & Shrub
    // visit's own "if needed" Headway is warned, its selected Talus doses.
    rows.scheduled_services = [{ ...visit, service_type: 'Tree & Shrub Care', service_category: 'tree_shrub' }];
    rows.scheduled_service_addons = [];
    protocols.tree_shrub.visits[0] = { visit: 9, month: 'Sep', primary: 'Talus IGR 0.5 fl oz/gal for whitefly/scale nymphs', secondary: 'Headway only for labeled ornamental disease and only if FRAC history allows' };
    const primary = await jobCard.mixForProduct('h', 1, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-09-03T14:00:00Z') });
    expect(primary.context).toEqual({ line: null, conditional: true });
    expect(primary.amount).toBe(0.5);
    expect(primary.warnings[0]).toBe('Listed as "if needed" on this visit\'s protocol — confirm the call before mixing');
    expect(primary.warnings[1]).toMatch(/^Applies to: Headway only for labeled ornamental disease/);
    rows.products_catalog = [{ ...product, id: 't', name: 'Talus IGR' }];
    const talus = await jobCard.mixForProduct('t', 1, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-09-03T14:00:00Z') });
    expect(talus.context).toEqual({ line: null, conditional: false });
    expect(talus.amount).toBe(0.5);
    // An inspection by identity never doses (hook P1) — not even a
    // lawn-named one through the lawn plan — unless a booked add-on's
    // protocol names the product.
    rows.scheduled_services = [{ ...visit, service_type: 'Lawn Assessment Service', service_category: 'inspection' }];
    buildPlan.mockClear();
    const inspection = await jobCard.mixForProduct('t', 1, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-09-03T14:00:00Z') });
    expect(inspection.context).toEqual({ line: null });
    expect(inspection.amount).toBe(0.5);
    expect(inspection.warnings).toEqual(['No treatment protocol for this visit (inspection)']);
    expect(inspection.useNotes).toEqual(inspection.warnings);
    expect(buildPlan).not.toHaveBeenCalled();
    rows.scheduled_service_addons = [{ service_name: 'Tree & Shrub Care', category: 'tree_shrub' }];
    const viaAddon = await jobCard.mixForProduct('t', 1, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-09-03T14:00:00Z') });
    expect(viaAddon.context).toEqual({ line: 'Tree & Shrub Care', conditional: false });
    expect(viaAddon.amount).toBe(0.5);
  });

  test('the tank search runs the spray check at the property: a wind caution keeps the dose', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    const product = { id: 'p1', name: 'Celsius WG', default_rate_per_1000: 0.113, rate_unit: 'oz', label_verified_at: '2026-07-12', max_wind_mph: 10 };
    // Judged from the appointment start (10:00 ET = 14:00Z), as on the card.
    const visit = { customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Quarterly Pest Control', window_start: '10:00', latitude: 27.4, longitude: -82.5 };
    const dbh = (table) => {
      const rows = { scheduled_services: [visit], products_catalog: [product], equipment_calibrations: [live] }[String(table).split(' as ')[0]] ?? [];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => rows[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const now = new Date('2026-09-04T14:00:00Z');
    const windy = [{ startTime: '2026-09-04T14:00:00Z', temperatureF: 88, windMph: 14, rainChance: 10 }, { startTime: '2026-09-04T15:00:00Z', temperatureF: 88, windMph: 14, rainChance: 10 }, { startTime: '2026-09-04T16:00:00Z', temperatureF: 88, windMph: 14, rainChance: 10 }, { startTime: '2026-09-04T17:00:00Z', temperatureF: 88, windMph: 14, rainChance: 10 }];
    const getHourly = jest.fn(async () => windy);
    const caution = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { getHourly }, now });
    expect(getHourly).toHaveBeenCalledWith(27.4, -82.5);
    expect(caution.sprayCheck).toMatchObject({ verdict: 'caution', reason: '14 mph wind at 10 AM. No spraying above 10 mph.' });
    expect(caution.amount).toBe(6.215);
    const calm = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { getHourly: async () => windy.map((h) => ({ ...h, windMph: 5 })) }, now });
    expect(calm.sprayCheck.verdict).toBe('ok');
    expect(calm.amount).toBe(6.215);
    // Not today → judged on the visit day, dose allowed.
    const later = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { getHourly }, now: new Date('2026-09-03T14:00:00Z') });
    expect(later.sprayCheck).toEqual({ verdict: 'unknown', reason: 'Judged on the visit day' });
    expect(later.amount).toBe(6.215);
  });

  test('a termite add-on resolves the visit its catalog service key names, never the inspection its name falls to (r5 P1)', async () => {
    const protocols = {
      pest: { visits: [{ visit: 1, month: 'Any', primary: 'Demand CS 0.4 fl oz/gal' }] },
      termite: { visits: [
        { visit: 1, month: 'Any', primary: 'Inspect foundation, plumbing penetrations and moisture areas' },
        { visit: 2, month: 'Any', primary: 'Recruit HD bait cartridges per station' },
        { visit: 3, month: 'Any', primary: 'Termidor SC trench and rod per label' },
        { visit: 4, month: 'Any', primary: 'Termidor Foam into active galleries' },
        { visit: 7, month: 'Any', primary: 'Termidor SC pre-slab soil pretreatment per label' },
      ] },
    };
    const catalog = [{ id: 'd', name: 'Demand CS' }, { id: 'r', name: 'Recruit HD' }, { id: 'sc', name: 'Termidor SC' }, { id: 'foam', name: 'Termidor Foam' }];
    const facts = {
      isLawn: false, serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', scheduledDate: '2026-09-04',
      addons: [
        { name: 'Termite Spot Treatment Service', category: 'termite', serviceKey: 'termite_spot_treatment' },
        { name: 'Termite Pretreatment Service', category: 'termite', serviceKey: 'termite_pretreatment' },
        { name: 'Termite Installation Setup', category: 'termite', serviceKey: 'termite_installation_setup' },
      ],
    };
    const out = await jobCard.resolveVisitLines({ facts, protocols, catalog, dbh: () => ({}) });
    expect(out.addons).toMatchObject([
      { name: 'Termite Spot Treatment Service', products: 1, visit: { number: 4, month: 'Any' }, note: null },
      { name: 'Termite Pretreatment Service', products: 1, visit: { number: 7, month: 'Any' }, note: null },
      { name: 'Termite Installation Setup', products: 1, visit: { number: 2, month: 'Any' }, note: null },
    ]);
    expect(out.lines.map((l) => [l.product.id, l.source || null])).toEqual([['d', null], ['foam', 'Termite Spot Treatment Service'], ['sc', 'Termite Pretreatment Service'], ['r', 'Termite Installation Setup']]);
    // A legacy add-on row without a key keeps the name path: visit 1, no products.
    const legacy = await jobCard.resolveVisitLines({ facts: { ...facts, addons: [{ name: 'Termite Spot Treatment Service', category: 'termite' }] }, protocols, catalog, dbh: () => ({}) });
    expect(legacy.addons).toMatchObject([{ name: 'Termite Spot Treatment Service', products: 0, visit: { number: 1, month: 'Any' }, note: null }]);
    // The primary line follows its own key the same way.
    const primary = await jobCard.resolveVisitLines({ facts: { isLawn: false, serviceType: 'Termite Spot Treatment Service', serviceCategory: 'termite', serviceKey: 'termite_spot_treatment', scheduledDate: '2026-09-04', addons: [] }, protocols, catalog, dbh: () => ({}) });
    expect(primary.visit.visit).toBe(4);
    expect(primary.lines.map((l) => l.product.id)).toEqual(['foam']);
  });

  test('a protocol line\'s rate band is read from its unconditional clauses; a standard portion beside a condition is base work (r5 P1 + P2)', () => {
    const { lineRate, isConditionalLine, linesFromProtocolText } = jobCard._test;
    expect(lineRate('Distance IGR: 6-8 fl oz/100 gal for whitefly/scale nymphs or crawlers ($16.52)')).toEqual({ lo: 0.06, hi: 0.08, unit: 'fl_oz' });
    expect(lineRate('Conserve SC 0.1-0.2 fl oz/gal for caterpillars where labeled ($4.05)')).toEqual({ lo: 0.1, hi: 0.2, unit: 'fl_oz' });
    expect(lineRate('Kontos: 1.7-3.4 fl oz/100 gal, IRAC 23 non-neonic systemic ($13.52)')).toEqual({ lo: 0.017, hi: 0.034, unit: 'fl_oz' });
    expect(lineRate('KPHITE 7LP: 1-2 qt/100 gal foliar')).toEqual({ lo: 0.32, hi: 0.64, unit: 'fl_oz' });
    expect(lineRate('Liquid copper (Southern Ag 27.15%): 1-2 tsp/gal, separate from oil ($11.35)')).toEqual({ lo: 0.16667, hi: 0.33333, unit: 'fl_oz' });
    expect(lineRate('Headway 0.75 fl oz/gal foliar')).toEqual({ lo: 0.75, hi: 0.75, unit: 'fl_oz' });
    // The standard portion, never the conditional step-up.
    const tritek = 'TriTek spray oil: 1.0% standard, 1.5% only with active scale/mites and safe weather ($6.08)';
    expect(lineRate(tritek)).toEqual({ lo: 1.28, hi: 1.28, unit: 'fl_oz' });
    expect(isConditionalLine(tritek)).toBe(false);
    expect(linesFromProtocolText({ primary: tritek, secondary: '' }, [{ id: 't', name: 'TriTek' }]).map((l) => [l.product.id, l.role, l.selected])).toEqual([['t', 'base', true]]);
    // "standard" inside the conditional clause itself does not lift the condition.
    expect(isConditionalLine('TriTek spray oil: 1.0% only if safe ($6.08)')).toBe(true);
    expect(isConditionalLine('Escalate structural or wildlife issue if evidence does not match standard rodent pressure')).toBe(true);
    // No per-gallon rate on the line → nothing to narrow with.
    for (const raw of [
      'Talus IGR: label rate for whitefly/scale nymphs, IRAC 16 ($4.69)',
      'Celsius WG 1 oz',
      'Celsius WG 0.113 oz per 1,000 sq ft',
      'Headway G 3 lbs/1000 broadcast',
      'Snapshot 2.5TG Q3: 2.3-3.45 lb/1,000 sq ft beds; water in ($17.16)',
      '8-2-12 palm fertilizer: 1.5 lb/100 sq ft canopy/root-zone where ordinance allows ($5.31)',
    ]) expect([raw, lineRate(raw)]).toEqual([raw, null]);
  });

  test('the tank search doses inside the matched protocol line\'s band, never the wider catalog band (r5 P1)', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    // Catalog label band 0.06-0.12 fl oz/gal; March's protocol says 6-8 fl oz/100 gal.
    const product = { id: 'dist', name: 'Distance IGR', default_rate: '0.06-0.12', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const visit = { customer_id: 'c1', scheduled_date: '2026-03-10', service_type: 'WaveGuard Lawn Care' };
    const rows = { scheduled_services: [visit], products_catalog: [product], equipment_calibrations: [live], scheduled_service_addons: [{ service_name: 'Tree & Shrub Care', category: 'tree_shrub' }], product_aliases: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const buildPlan = jest.fn();
    const protocols = { tree_shrub: { visits: [{ visit: 3, month: 'Mar', primary: 'Distance IGR: 6-8 fl oz/100 gal for whitefly/scale nymphs or crawlers ($16.52)', secondary: '' }] } };
    const run = () => jobCard.mixForProduct('dist', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-03-09T14:00:00Z') });
    const out = await run();
    // The lawn plan is read (it governs a product it names — hook P1); it does not name Distance IGR.
    expect(buildPlan).toHaveBeenCalled();
    expect(out).toMatchObject({ amount: 6.6, amountMax: 8.8, unit: 'fl_oz', ratePerGallon: { lo: 0.06, hi: 0.08, unit: 'fl_oz' }, rateSource: 'protocol', context: { line: 'Tree & Shrub Care', conditional: false } });
    // A protocol band outside the verified label band leaves the label band standing.
    protocols.tree_shrub.visits[0].primary = 'Distance IGR: 20-30 fl oz/100 gal for whitefly/scale nymphs';
    expect(await run()).toMatchObject({ amount: 6.6, amountMax: 13.2, rateSource: 'catalog' });
    // "label rate" on the line → the label band.
    protocols.tree_shrub.visits[0].primary = 'Distance IGR: label rate for whitefly/scale nymphs';
    expect(await run()).toMatchObject({ amount: 6.6, amountMax: 13.2, rateSource: 'catalog' });
    // The standard portion of a standard-plus-conditional line doses; the step-up does not (P2).
    rows.products_catalog = [{ id: 'tri', name: 'TriTek', default_rate: '1-2', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' }];
    protocols.tree_shrub.visits[0].primary = 'TriTek spray oil: 1.0% standard, 1.5% only with active scale/mites and safe weather ($6.08)';
    const tritek = await jobCard.mixForProduct('tri', 1, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-03-09T14:00:00Z') });
    expect(tritek).toMatchObject({ amount: 1.28, amountMax: null, rateSource: 'protocol', context: { line: 'Tree & Shrub Care', conditional: false } });
  });

  test('a flea service gets the flea card as the main service and as an add-on; a booked follow-up gets treatment 2', async () => {
    const protocols = require('../config/protocols.json');
    const catalog = [{ id: 'antapex', name: 'Atticus Antapex WSG' }, { id: 'tekko', name: 'Tekko Pro IGR' }, { id: 'fastcap', name: 'Onslaught Fastcap' }, { id: 'house', name: 'LESCO Crosscheck Plus' }];
    const run = (facts) => jobCard.resolveVisitLines({ facts: { isLawn: false, scheduledDate: '2026-12-09', addons: [], ...facts }, protocols, catalog, dbh: () => ({}) });
    const flea = { serviceType: 'Flea Control Service', serviceCategory: 'specialty', serviceKey: 'flea_tick' };
    const first = await run(flea);
    expect([first.procedure.name, first.visit.visit]).toEqual([protocols.flea.name, 1]);
    expect(first.lines.map((l) => l.product.id)).toEqual(expect.arrayContaining(['antapex', 'tekko']));
    expect(first.lines.map((l) => l.product.id)).not.toContain('house');
    // The follow-up carries the first visit's name and key; it is marked only by followup_source_service_id (facts.isFollowup).
    const second = await run({ ...flea, isFollowup: true });
    expect(second.visit.visit).toBe(2);
    expect(second.lines.map((l) => l.product.id)).not.toContain('tekko');
    // As an add-on of a pest visit, the flea line is the flea card too, not general perimeter work.
    const withAddon = await run({ serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', addons: [{ name: 'Flea Control Service', category: 'specialty', serviceKey: 'flea_tick' }] });
    expect(withAddon.addons).toMatchObject([{ name: 'Flea Control Service', visit: { number: 1 }, note: null }]);
    expect(withAddon.addons[0].products).toBeGreaterThanOrEqual(2);
    // Indoor spray jobs show their safety rules on the card (people and pets out until dry, fish tanks covered, no fogging).
    expect(first.procedure.safety).toEqual(protocols.flea.safety_rules);
    const bedBug = await run({ serviceType: 'Bed Bug Treatment Service', serviceCategory: 'specialty', serviceKey: 'bed_bug_treatment' });
    expect(bedBug.procedure.safety).toEqual(protocols.bed_bug.safety_rules);
    // General Pest now surfaces its inline safety rules (25 ft Crosscheck setback, Trelona buffer, Taurus counter); a program without safety_rules keeps none.
    expect((await run({ serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control' })).procedure.safety).toEqual(protocols.pest.safety_rules);
    expect((await run({ serviceType: 'Waves Assessment', serviceCategory: 'inspection', serviceKey: 'lawn_inspection' })).procedure.safety).toBeUndefined();
  });

  test('the tank search gives the flea card\'s own amounts, never a stronger mix', async () => {
    const protocols = require('../config/protocols.json');
    // The live catalog rows: Antapex 10-30 g per gallon; the growth regulator 1 fl oz per gallon (its label mix, sprayed at 1 gallon per 1,500 sq ft).
    const antapex = { id: 'antapex', name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal', label_verified_at: '2026-07-12' };
    // The card's 0.66 is the label rate of this registration (lineMeta.labelRatePerGallon), so the row carries its EPA number as live.
    const tekko = { id: 'tekko', name: 'Tekko Pro IGR', default_rate: '1', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12', epa_reg_number: '53883-335' };
    const visit = { customer_id: 'c1', scheduled_date: '2026-12-09', service_type: 'Flea Control Service', service_category: 'specialty', service_key: 'flea_tick' };
    const mix = (first, second, tank = 2) => {
      const rows = { scheduled_services: [visit], products_catalog: [first, second], equipment_calibrations: [], scheduled_service_addons: [], product_aliases: [] };
      const dbh = (t) => {
        const table = String(t).split(' as ')[0];
        const chain = {};
        for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
        chain.first = async () => (rows[table] || [])[0] ?? null;
        chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
        chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
        return chain;
      };
      dbh.raw = (sql) => sql;
      return jobCard.mixForProduct(first.id, tank, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-12-08T14:00:00Z') });
    };
    // The card shares one tank at the Antapex volume (1 gallon per 1,000 sq ft), so the growth regulator is 0.66 fl oz per gallon.
    expect(await mix(tekko, antapex)).toMatchObject({ amount: 1.32, amountMax: null, unit: 'fl_oz', ratePerGallon: { lo: 0.66, hi: 0.66 }, rateSource: 'protocol' });
    // Never above the label amount (1 fl oz per 1,500 sq ft), at any tank size: N gallons cover N x 1,000 sq ft.
    for (const gallons of [1, 3, 5, 25, 110]) {
      const out = await mix(tekko, antapex, gallons);
      expect(out.amount).toBeLessThanOrEqual((gallons * 1000) / 1500);
    }
    // Antapex is the card's 10 g per gallon, not the catalog's 10 to 30.
    expect(await mix(antapex, tekko)).toMatchObject({ amount: 20, amountMax: null, unit: 'g', ratePerGallon: { lo: 10, hi: 10 }, rateSource: 'protocol' });
    // The card's rate is a label rate for one registration (each amount is pinned to its label in protocol-label-rate-lines.test.js).
    // A plain declared tank rate above the label's top never governs: the label band stands.
    const strong = JSON.parse(JSON.stringify(protocols));
    const line = Object.values(strong.flea.visits[0].lineMeta).find((meta) => meta.catalogProductHints[0] === 'Tekko Pro IGR');
    delete line.labelRatePerGallon;
    line.tankRatePerGallon = { amount: 1.5, unit: 'fl_oz' };
    const rows = await jobCard.mixForProduct('tekko', 2, {
      serviceId: 'svc1',
      dbh: Object.assign((t) => {
        const table = String(t).split(' as ')[0];
        const data = { scheduled_services: [visit], products_catalog: [tekko, antapex] }[table] || [];
        const chain = {};
        for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
        chain.first = async () => data[0] ?? null;
        chain.catch = (fn) => Promise.resolve(data).catch(fn);
        chain.then = (res, rej) => Promise.resolve(data).then(res, rej);
        return chain;
      }, { raw: (sql) => sql }),
      deps: { buildPlan: jest.fn(), protocols: strong },
      now: new Date('2026-12-08T14:00:00Z'),
    });
    expect(rows).toMatchObject({ amount: 2, ratePerGallon: { lo: 1, hi: 1 } });
    // A row with another registration number, or none, gets the catalog rate with a warning (owner 2026-11-26): not the card's 0.66.
    for (const epa of ['53883-444', null]) {
      const warned = await mix({ ...tekko, epa_reg_number: epa }, antapex);
      expect(warned.amount).not.toBeNull();
      expect(warned.rateSource).toBe('catalog');
      expect(warned.warnings.join(' ')).toContain('53883-335');
    }
    // The right registration with a weaker catalog band keeps that band.
    expect(await mix({ ...tekko, default_rate: '0.5' }, antapex)).toMatchObject({ amount: 1, ratePerGallon: { lo: 0.5, hi: 0.5 }, rateSource: 'catalog' });
  });

  // Owner 2026-11-26: two services that each declare their own tank rate (Antapex 20 g on a bed bug card, 10 g on the flea card)
  // are a conflict like two label rates: one labeled amount per service.
  test('a bed bug visit with a flea add-on shows one Antapex amount per service', async () => {
    const protocols = require('./fixtures/antapex-20g-card');
    const antapex = { id: 'antapex', name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-12-09', service_type: 'Bed Bug Treatment Service', service_category: 'specialty', service_key: 'bed_bug_treatment' }], products_catalog: [antapex], equipment_calibrations: [], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Flea Control Service', category: 'specialty', service_key: 'flea_tick' }] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('antapex', 2, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-12-08T14:00:00Z') });
    expect(out.amount).toBeNull();
    expect(out.serviceAmounts.map((row) => [row.service, row.amount, row.unit, row.fromCard])).toEqual([['Bed Bug Treatment Service', 40, 'g', true], ['Flea Control Service', 20, 'g', true]]);
    expect(out.warnings.join(' ')).toMatch(/is on more than one service on this visit/);
  });

  // Owner 2026-11-26: an "if needed" line keeps its card's exact rate; the selection warning rides beside it.
  test('an "if needed" Antapex line shows the card rate, not the whole catalog band', async () => {
    const protocols = require('./fixtures/antapex-20g-card');
    const antapex = { id: 'antapex', name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-12-09', service_type: 'Bed Bug Treatment Service', service_category: 'specialty', service_key: 'bed_bug_treatment', followup_source_service_id: 'first' }], products_catalog: [antapex], equipment_calibrations: [], product_aliases: [], scheduled_service_addons: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('antapex', 2, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-12-08T14:00:00Z') });
    expect(out).toMatchObject({ amount: 40, amountMax: null, unit: 'g', ratePerGallon: { lo: 20, hi: 20 }, rateSource: 'protocol', context: { conditional: true } });
    expect(out.warnings.join(' ')).toMatch(/Listed as "if needed"/);
  });

  // Owner 2026-11-26: a tank line that names the product keeps its tank amount; each booked area add-on's rate rides under its name.
  test('a Tree & Shrub visit with a Bed Pre-Emergent add-on keeps the booked add-on rate under its service name', async () => {
    const protocols = { tree_shrub: { visits: [{ visit: 1, month: 'Any', primary: 'Snapshot 2.5TG 3 lb per 1,000 sq ft broadcast', secondary: '' }] }, area_addon: require('../config/protocols.json').area_addon };
    const snapshot = { id: 'sn', name: 'Snapshot 2.5TG', default_rate_per_1000: 9, rate_unit: 'oz', application_method: 'granular', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-01-15', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', service_key: 'tree_shrub_care' }], products_catalog: [snapshot], equipment_calibrations: [], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Bed Pre-Emergent Treatment', category: 'lawn_care', service_key: 'area_addon_bed_pre_emergent' }] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('sn', 1, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-01-14T14:00:00Z') });
    expect(out.governedRates).toEqual([expect.objectContaining({ service: 'Bed Pre-Emergent Treatment', ratePer1000: 3.4, rateUnit: 'lb' })]);
    expect(out.governedRates[0].text).toContain('3.4 lb per 1,000 sq ft');
  });

  // Owner 2026-11-26: the real April line states its rate in the same clause as its condition; the search still reads it.
  test('the April Tree & Shrub Distance IGR "if needed" line shows its own 6-8 fl oz per 100 gal, narrowed to the label band', async () => {
    const protocols = require('../config/protocols.json');
    const distance = { id: 'di', name: 'Distance IGR', default_rate: '0.06-0.12', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-04-15', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', service_key: 'tree_shrub_care' }], products_catalog: [distance], equipment_calibrations: [], product_aliases: [], scheduled_service_addons: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('di', 100, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-04-14T14:00:00Z') });
    expect(out).toMatchObject({ amount: 6, amountMax: 8, unit: 'fl_oz', ratePerGallon: { lo: 0.06, hi: 0.08 }, rateSource: 'protocol', context: { conditional: true } });
    expect(out.warnings.join(' ')).toMatch(/Listed as "if needed"/);
  });

  // Owner 2026-11-26: the lawn plan stays the amount's source; a booked add-on's rate and grass warning ride under its service name.
  test('a lawn plan that names Arena keeps the booked Lawn Insect Spot add-on rate and grass warning beside the plan amount', async () => {
    const arena = { id: 'ar', name: 'Arena 50 WDG', default_rate_per_1000: 0.3, rate_unit: 'oz', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'WaveGuard Lawn Care' }], products_catalog: [arena], equipment_calibrations: [{ carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 }], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Lawn Insect Spot Treatment', category: 'lawn_care', service_key: 'area_addon_lawn_insect_spot', area_addon_scope: JSON.stringify({ tierSqFt: 1000, grassType: 'bermuda' }) }] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [] }, mixCalculator: { items: [{ product: { id: 'ar' }, mix: { ratePer1000: 0.2, rateUnit: 'oz' } }], conditionalOptions: [] } });
    const protocols = { area_addon: require('../config/protocols.json').area_addon };
    const out = await jobCard.mixForProduct('ar', 110, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols, evaluateApprovals: jest.fn().mockResolvedValue({ blocks: [], warnings: [] }) }, now: new Date('2026-09-03T14:00:00Z') });
    expect(out).toMatchObject({ amount: 11, rateSource: 'plan' });
    expect(out.governedRates).toEqual([expect.objectContaining({ service: 'Lawn Insect Spot Treatment', ratePer1000: 0.2203 })]);
    expect(out.warnings).toContain('Lawn Insect Spot Treatment: Grass on the estimate is bermuda, not St. Augustine (this rate is St. Augustine only)');
  });

  // Owner 2026-11-26: an "if needed" line of the same product on another booked service is a row of its own, marked for confirmation.
  test('a bed bug follow-up with a flea add-on shows the conditional Antapex row beside the flea row', async () => {
    const protocols = require('./fixtures/antapex-20g-card');
    const antapex = { id: 'antapex', name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-12-09', service_type: 'Bed Bug Treatment Service', service_category: 'specialty', service_key: 'bed_bug_treatment', followup_source_service_id: 'first' }], products_catalog: [antapex], equipment_calibrations: [], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Flea Control Service', category: 'specialty', service_key: 'flea_tick' }] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('antapex', 2, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-12-08T14:00:00Z') });
    expect(out.serviceAmounts.map((row) => [row.service, row.amount, row.conditional === true])).toEqual([['Flea Control Service', 20, false], ['Bed Bug Treatment Service', 40, true]]);
    expect(out.warnings).toContain('Bed Bug Treatment Service: Listed as "if needed" on Bed Bug Treatment Service — confirm the call before mixing');
  });

  // Owner 2026-11-26: the volume a protocol line states for its rate is compared to the rig's, like a label card's.
  test('the April Distance IGR line warns when the picked rig sprays another volume than the 5 gal per 1,000 sq ft it states', async () => {
    const protocols = require('../config/protocols.json');
    const distance = { id: 'di', name: 'Distance IGR', default_rate: '0.06-0.12', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const rig = { id: 'cal-1', equipment_system_id: 'sys-1', system_type: 'tank', system_name: 'Tank #1', carrier_gal_per_1000: 2, calibration_status: 'field_verified', tank_capacity_gal: '110.00' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-04-15', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', service_key: 'tree_shrub_care' }], products_catalog: [distance], equipment_calibrations: [rig], equipment_systems: [{ id: 'sys-1', name: 'Tank #1', system_type: 'tank', tank_capacity_gal: '110.00' }], product_aliases: [], scheduled_service_addons: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('di', null, { serviceId: 'svc1', equipmentSystemId: 'sys-1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-04-14T14:00:00Z') });
    expect(out).toMatchObject({ amount: 6.6, sprayVolumeGalPer1000: 5, coversSqft: 55000, labelCoversSqft: 22000, rigSprayGalPer1000: 2 });
    expect(out.warnings.join(' ')).toMatch(/The card's rate is for 5 gal per 1,000 sq ft\. Tank #1 sprays 2/);
  });

  // Owner 2026-11-26: the flea cards state "1 gallon per 1,000 sq ft" in their own text; a rig at another volume is compared to it.
  test('the flea Antapex line warns when the picked rig sprays another volume than the 1 gal per 1,000 sq ft it states', async () => {
    const protocols = require('../config/protocols.json');
    const antapex = { id: 'antapex', name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal', label_verified_at: '2026-07-12' };
    const rig = { id: 'cal-1', equipment_system_id: 'sys-1', system_type: 'tank', system_name: 'Tank #1', carrier_gal_per_1000: 2, calibration_status: 'field_verified', tank_capacity_gal: '110.00' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-12-09', service_type: 'Flea Control Service', service_category: 'specialty', service_key: 'flea_tick' }], products_catalog: [antapex], equipment_calibrations: [rig], equipment_systems: [{ id: 'sys-1', name: 'Tank #1', system_type: 'tank', tank_capacity_gal: '110.00' }], product_aliases: [], scheduled_service_addons: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('antapex', null, { serviceId: 'svc1', equipmentSystemId: 'sys-1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-12-08T14:00:00Z') });
    expect(out).toMatchObject({ amount: 1100, sprayVolumeGalPer1000: 1, coversSqft: 55000, labelCoversSqft: 110000, rigSprayGalPer1000: 2 });
    expect(out.warnings.join(' ')).toMatch(/The card's rate is for 1 gal per 1,000 sq ft\. Tank #1 sprays 2/);
  });

  // Owner 2026-11-26: the "if needed" amount names the use it covers, in the line's own words.
  test('the April Distance IGR "if needed" rate names the whitefly use and the scale hold', async () => {
    const protocols = require('../config/protocols.json');
    const distance = { id: 'di', name: 'Distance IGR', default_rate: '0.06-0.12', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-04-15', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', service_key: 'tree_shrub_care' }], products_catalog: [distance], equipment_calibrations: [], product_aliases: [], scheduled_service_addons: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('di', 100, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-04-14T14:00:00Z') });
    const applies = out.warnings.find((w) => w.startsWith('Applies to: '));
    expect(applies).toMatch(/live whitefly finds only/);
    expect(applies).toMatch(/scale: HOLD/);
    expect(applies).not.toMatch(/\$\d/);
  });

  // Owner 2026-11-26: with no usable carrier the known per-area rate still shows; the missing carrier is the total's reason.
  test('a per-1,000 sq ft product with no carrier keeps its rate and unit and gives the carrier reason for the total', async () => {
    const product = { id: 'p1', name: 'Celsius WG', default_rate_per_1000: 0.113, rate_unit: 'oz', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly' }], products_catalog: [product], equipment_calibrations: [], product_aliases: [], scheduled_service_addons: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols: { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Celsius WG per label' }] } } }, now: new Date('2026-09-03T14:00:00Z') });
    expect(out).toMatchObject({ amount: null, unit: 'oz', ratePer1000: 0.113, reason: 'No carrier rate on file' });
  });

  // Owner 2026-11-26: an "if needed" tank use and a booked area rate of the same product show side by side, each under its own service.
  test('a Tree & Shrub visit with conditional Acelepryn and a yearly lawn insect preventive add-on shows both', async () => {
    // The seeded catalog shape: a per-area lawn rate only, no per-gallon band.
    const acelepryn = { id: 'ac', name: 'Acelepryn Insecticide', default_rate_per_1000: 0.37, rate_unit: 'fl oz', label_verified_at: '2026-07-12' };
    const protocols = {
      tree_shrub: { visits: [{ visit: 1, month: 'Any', primary: 'Talus IGR 0.5 fl oz/gal', secondary: 'Acelepryn Insecticide: 2 fl oz/100 gal for leaf-feeding caterpillars, live finds only; no more than 0.37 fl oz per 1,000 sq ft in one spray and 0.88 fl oz per 1,000 sq ft a year; at least 1 gal of mix per 1,000 sq ft; at least 7 days between sprays ($5.66)' }] },
      area_addon: require('../config/protocols.json').area_addon,
    };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', service_key: 'tree_shrub_care' }], products_catalog: [acelepryn], equipment_calibrations: [], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Yearly Lawn Insect Preventive', category: 'lawn_care', service_key: 'area_addon_lawn_insect_preventive' }] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('ac', 100, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-09-03T14:00:00Z') });
    // The line's own 2 fl oz per 100 gal, never the lawn rate through a rig: 100 gal x 0.02.
    expect(out).toMatchObject({ amount: 2, unit: 'fl_oz', context: { line: null, conditional: true } });
    expect(out.governedRates).toEqual([expect.objectContaining({ service: 'Yearly Lawn Insect Preventive' })]);
    // The conditional use keeps its numeric limits and carrier floor; the owner-only price goes.
    const applies = out.warnings.find((w) => w.startsWith('Applies to: '));
    expect(applies).toMatch(/no more than 0\.37 fl oz per 1,000 sq ft in one spray/);
    expect(applies).toMatch(/at least 1 gal of mix per 1,000 sq ft/);
    expect(applies).not.toMatch(/\$5\.66/);
  });

  // Owner 2026-11-26: a volume stated over another area is normalized before the rig comparison.
  test('a line stating 1 gallon per 1,500 sq ft (the mosquito barrier card): a rig at 1 gal per 1,000 sq ft is compared to it', async () => {
    const protocols = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Barrier: Adjourn SC 1.1 fl oz per gallon, 1 gallon per 1,500 sq ft, with the mist blower from the ground up to 10 ft' }] } };
    const polyzone = { id: 'pz', name: 'Adjourn SC', default_rate: '0.5-1.1', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const rig = { id: 'cal-1', equipment_system_id: 'sys-1', system_type: 'backpack', system_name: 'Mist blower', carrier_gal_per_1000: 1, calibration_status: 'field_verified', tank_capacity_gal: '4.00' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-12-09', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly' }], products_catalog: [polyzone], equipment_calibrations: [rig], equipment_systems: [{ id: 'sys-1', name: 'Mist blower', system_type: 'backpack', tank_capacity_gal: '4.00' }], product_aliases: [], scheduled_service_addons: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('pz', null, { serviceId: 'svc1', equipmentSystemId: 'sys-1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-12-08T14:00:00Z') });
    expect(out).toMatchObject({ sprayVolumeGalPer1000: 0.6667, rigSprayGalPer1000: 1 });
    expect(out.warnings.join(' ')).toMatch(/The card's rate is for 0\.67 gal per 1,000 sq ft\. Mist blower sprays 1/);
    // A rig calibrated at DB precision 0.667 matches 1 gal per 1,500 sq ft cleanly in the tank calculator while keeping exact 6,000 sq ft coverage.
    rig.carrier_gal_per_1000 = 0.667;
    const matched = await jobCard.mixForProduct('pz', null, { serviceId: 'svc1', equipmentSystemId: 'sys-1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-12-08T14:00:00Z') });
    expect(matched.sprayVolumeGalPer1000).toBe(0.6667);
    expect(matched.coversSqft).toBe(6000);
    expect(matched.rigSprayGalPer1000).toBeUndefined();
    expect(matched.warnings.join(' ')).not.toMatch(/The card's rate is for/);
  });

  // Owner 2026-11-26: two services that each list the product only as "if needed" are rows of their own, with the full line text.
  test('two services that list Antapex only as "if needed" show a row each, and the use text keeps its last restriction', async () => {
    const protocols = {
      pest: { visits: [{ visit: 1, month: 'Any', primary: 'Perimeter work', secondary: `Atticus Antapex WSG 20 g per gallon on live finds only; ${'keep people and pets out until dry; '.repeat(14)}never tank-mix with oil` }] },
      flea: { visits: [{ visit: 1, month: 'Any', primary: 'Flea work', secondary: 'Atticus Antapex WSG 10 g per gallon if fleas persist', lineMeta: { 'Atticus Antapex WSG 10 g per gallon if fleas persist': { catalogProductHints: ['Atticus Antapex WSG'], tankRatePerGallon: { amount: 10, unit: 'g' } } } }] },
    };
    const antapex = { id: 'antapex', name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-12-09', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly' }], products_catalog: [antapex], equipment_calibrations: [], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Flea Control Service', category: 'specialty', service_key: 'flea_tick' }] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('antapex', 2, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-12-08T14:00:00Z') });
    const text = (out.warnings || []).join(' ');
    // Each service keeps its own row: 20 g per gallon from the pest line, 10 from the flea card, at 2 gal.
    expect(out.serviceAmounts.map((row) => [row.service, row.amount, row.conditional])).toEqual([['Quarterly Pest Control', 40, true], ['Flea Control Service', 20, true]]);
    expect(text).toMatch(/never tank-mix with oil/);
  });

  // Owner 2026-11-26 (warned, never blocked): a per-gallon range checked against the line's one-spray per-area label limit at the rig's volume.
  describe('per-area one-spray limit at the rig volume (Acelepryn Tree & Shrub range)', () => {
    const line = require('../config/protocols.json').tree_shrub.visits.flatMap((v) => String(v.secondary || '').split('\n')).find((l) => /^Acelepryn Insecticide: 2.16 fl oz\/100 gal/.test(l));
    const run = async (carrier, pickRig = true) => {
      const acelepryn = { id: 'ac', name: 'Acelepryn Insecticide', default_rate_per_1000: 0.37, rate_unit: 'fl oz', label_verified_at: '2026-07-12' };
      const protocols = { tree_shrub: { visits: [{ visit: 1, month: 'Any', primary: 'Talus IGR 0.5 fl oz/gal', secondary: line }] } };
      const rig = { id: 'cal-1', equipment_system_id: 'sys-1', system_type: 'tank', system_name: 'Spray truck', carrier_gal_per_1000: carrier, calibration_status: 'field_verified', tank_capacity_gal: '100.00' };
      const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', service_key: 'tree_shrub_care' }], products_catalog: [acelepryn], equipment_calibrations: [rig], equipment_systems: [{ id: 'sys-1', name: 'Spray truck', system_type: 'tank', tank_capacity_gal: '100.00' }], product_aliases: [], scheduled_service_addons: [] };
      const dbh = (t) => {
        const table = String(t).split(' as ')[0];
        const chain = {};
        for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
        chain.first = async () => (rows[table] || [])[0] ?? null;
        chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
        chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
        return chain;
      };
      dbh.raw = (sql) => sql;
      return jobCard.mixForProduct('ac', 100, { serviceId: 'svc1', ...(pickRig ? { equipmentSystemId: 'sys-1' } : {}), dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-09-03T14:00:00Z') });
    };

    test('the protocol line states the limit this test reads', () => {
      expect(line).toMatch(/no more than 0\.37 fl oz per 1,000 sq ft in one spray/);
    });

    test('a rig spraying 5 gal per 1,000 sq ft: the range shows in full with a warning that it passes 0.37', async () => {
      const out = await run(5);
      // The amount is never hidden: the full 2-16 fl oz per 100 gal range for a 100 gal tank.
      expect(out).toMatchObject({ amount: 2, amountMax: 16 });
      const cap = out.warnings.find((w) => /no more than 0\.37 fl oz per 1,000 sq ft in one spray/.test(w) && /sprays 5 gal per 1,000 sq ft/.test(w));
      expect(cap).toMatch(/0\.1-0\.8 fl oz per 1,000 sq ft/);
    });

    test('a rig spraying 2 gal per 1,000 sq ft keeps the range inside the limit: no warning', async () => {
      const out = await run(2);
      expect(out).toMatchObject({ amount: 2, amountMax: 16 });
      expect(out.warnings.join(' ')).not.toMatch(/The label allows no more than/);
    });

    test('no rig volume on file: no limit check, no warning', async () => {
      const out = await run(0, false);
      expect(out.warnings.join(' ')).not.toMatch(/The label allows no more than/);
    });

    // A calibration on file that no one named for this dose is not the tech's sprayer: it never makes the claim.
    test('a calibration no rig is assigned to or picked for says nothing of the limit, though the range shows', async () => {
      const out = await run(5, false);
      expect(out).toMatchObject({ amount: 2, amountMax: 16 });
      expect(out.warnings.join(' ')).not.toMatch(/The label allows no more than/);
    });
  });

  // Owner 2026-11-26: two booked services that name one product with different conditions but state no rate (both fall back to the
  // catalog dose) each keep their own condition text.
  test('two services naming one product with different conditions and no rate keep each service\'s condition', async () => {
    const protocols = {
      pest: { visits: [{ visit: 1, month: 'Any', primary: 'Perimeter work', secondary: 'Atticus Antapex WSG on live finds only; keep people and pets out until dry' }] },
      flea: { visits: [{ visit: 1, month: 'Any', primary: 'Flea work', secondary: 'Atticus Antapex WSG if fleas persist after the first pass' }] },
    };
    const antapex = { id: 'antapex', name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-12-09', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly' }], products_catalog: [antapex], equipment_calibrations: [], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Flea Control Service', category: 'specialty', service_key: 'flea_tick' }] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('antapex', 2, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-12-08T14:00:00Z') });
    // Each service has its own row on the catalog band, with its own condition.
    expect(out.serviceAmounts.map((row) => [row.service, row.fromCard, row.conditional])).toEqual([['Quarterly Pest Control', false, true], ['Flea Control Service', false, true]]);
    const text = out.warnings.join(' | ');
    expect(text).toMatch(/Quarterly Pest Control: Applies to: .*live finds only/);
    expect(text).toMatch(/Flea Control Service: Applies to: .*if fleas persist/);
    expect(text).not.toMatch(/see its card/);
  });

  // The same, for a product with no tank dose at all (a granular): the dose is "apply as labeled", and each service still keeps its condition.
  test('two services naming one granular with different conditions keep each condition though no tank amount exists', async () => {
    const protocols = {
      pest: { visits: [{ visit: 1, month: 'Any', primary: 'Perimeter work', secondary: 'Advion Fire Ant Granular on active mounds only; not within 10 ft of water' }] },
      flea: { visits: [{ visit: 1, month: 'Any', primary: 'Flea work', secondary: 'Advion Fire Ant Granular if fleas persist in shaded yard areas' }] },
    };
    const granular = { id: 'gran', name: 'Advion Fire Ant Granular', application_method: 'granular', default_rate_per_1000: 1, rate_unit: 'lb', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-12-09', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly' }], products_catalog: [granular], equipment_calibrations: [], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Flea Control Service', category: 'specialty', service_key: 'flea_tick' }] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('gran', 50, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-12-08T14:00:00Z') });
    expect(out).toMatchObject({ amount: null, reason: 'Not a tank mix — apply as labeled' });
    const text = out.warnings.join(' | ');
    expect(text).toMatch(/Quarterly Pest Control: Applies to: .*active mounds only/);
    expect(text).toMatch(/Flea Control Service: Applies to: .*shaded yard areas/);
  });

  // Owner 2026-11-26: a percentage in a product name ("6% Fe") is not a dilution; the per-area catalog rate stands.
  test('a line naming Sequestar 6% Fe does not turn the iron content into a tank dilution', async () => {
    const protocols = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Sequestar 6% Fe EDDHA per plant, drenched at the base' }] } };
    const seq = { id: 'sq', name: 'Sequestar 6% Fe EDDHA', default_rate_per_1000: 2, rate_unit: 'oz', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly' }], products_catalog: [seq], equipment_calibrations: [], product_aliases: [], scheduled_service_addons: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('sq', 110, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn(), protocols }, now: new Date('2026-09-03T14:00:00Z') });
    expect(out).toMatchObject({ amount: null, ratePerGallon: null, ratePer1000: 2, reason: 'No carrier rate on file' });
  });

  test('specialty treatments are admitted by catalog identity; mechanical lawn services resolve no chemical plan (r6 P1 ×2)', async () => {
    const protocols = {
      pest: { visits: [{ visit: 1, month: 'Any', primary: 'Demand CS 0.4 fl oz/gal' }, { visit: 2, month: 'Any', primary: 'German roach cleanout — Advion Gel per label' }, { visit: 3, month: 'Any', primary: 'Non-repellent treatment for ghost or trailing ants\nAdvion Ant Gel per label' }, { visit: 4, month: 'Any', primary: 'Bifen IT broadcast per label' }, { visit: 5, month: 'Any', primary: 'Broadcast Topchoice Granular Insecticide per label' }] },
      bee_wasp: { visits: [{ visit: 1, month: 'Any', primary: 'Delta Dust into ground nest entrance' }] },
      lawn: { visits: [{ visit: 9, month: 'Sep', primary: 'Celsius WG 1 oz' }] },
    };
    const catalog = [{ id: 'd', name: 'Demand CS' }, { id: 'ant', name: 'Advion Ant Gel' }, { id: 'bif', name: 'Bifen IT' }, { id: 'top', name: 'Topchoice Granular Insecticide' }, { id: 'dd', name: 'Delta Dust' }, { id: 'c', name: 'Celsius WG' }];
    const run = (facts) => jobCard.resolveVisitLines({ facts: { isLawn: false, serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', scheduledDate: '2026-09-04', addons: [], ...facts }, protocols, catalog, dbh: () => ({}) });
    const specialty = await run({ addons: [
      { name: 'Fire Ant Treatment', category: 'specialty', serviceKey: 'fire_ant' },
      { name: 'Tick Control Service', category: 'specialty', serviceKey: 'tick_control' },
      { name: 'Wildlife Trapping Service', category: 'specialty', serviceKey: 'wildlife_trapping' },
      { name: 'Bee / Wasp Nest Removal', category: 'specialty', serviceKey: 'bee_wasp_removal' },
      { name: 'Mud Dauber Nest Removal Service', category: 'specialty', serviceKey: 'mud_dauber_removal' },
    ] });
    expect(specialty.addons).toMatchObject([
      { name: 'Fire Ant Treatment', products: 1, visit: { number: 5, month: 'Any' }, note: null },
      { name: 'Tick Control Service', products: 1, visit: { number: 4, month: 'Any' }, note: null },
      { name: 'Wildlife Trapping Service', products: 0, visit: null, note: 'No treatment protocol for this add-on (specialty)' },
      { name: 'Bee / Wasp Nest Removal', products: 1, visit: { number: 1, month: 'Any' }, note: null },
      { name: 'Mud Dauber Nest Removal Service', products: 0, visit: null, note: 'No treatment protocol for this add-on (specialty)' },
    ]);
    // A general pest cleanout add-on follows its key to the perimeter visit, never the German-roach cleanout its name matches (r7 P1); a keyless row keeps the name path.
    const cleanout = await run({ addons: [{ name: 'Initial Pest Cleanout', category: 'pest_control', serviceKey: 'pest_initial_cleanout' }, { name: 'Initial Pest Cleanout', category: 'pest_control' }] });
    // (The pest program's German-roach copy is retired, so the keyless row is general pest work as well.)
    expect(cleanout.addons.map((a) => a.visit.number)).toEqual([1, 1]);
    // The same identity as the primary line.
    const fireAnt = await run({ serviceType: 'Fire Ant Treatment', serviceCategory: 'specialty', serviceKey: 'fire_ant' });
    expect([fireAnt.visit.visit, fireAnt.lines.map((l) => l.product.id)]).toEqual([5, ['top']]);
    // Mechanical lawn services: lawn_care by catalog, no chemical plan — the plan is never built.
    const buildPlan = jest.fn();
    for (const [serviceType, serviceKey] of [['Core Aeration', 'lawn_aeration'], ['Lawn Dethatching', 'dethatching'], ['Lawn Plugging', 'plugging'], ['Top Dressing', 'top_dressing'], ['Lawn Soil Test Service', 'lawn_soil_test']]) {
      const out = await jobCard.resolveVisitLines({ facts: { isLawn: true, serviceId: 'svc1', serviceType, serviceCategory: 'lawn_care', serviceKey, scheduledDate: '2026-09-04', addons: [] }, protocols, catalog, dbh: () => ({}), deps: { buildPlan } });
      expect([serviceType, out.lines, out.note]).toEqual([serviceType, [], 'No treatment protocol for this service (lawn_care)']);
    }
    expect(buildPlan).not.toHaveBeenCalled();
    // Rodent rows with no bait scope by catalog (r8 + r9 P1): sanitation, trapping, retainers, exclusion, bundles, inspection — no chemical program, primary or add-on.
    for (const serviceKey of [
      'rodent_sanitation_light', 'rodent_sanitation_medium', 'rodent_sanitation_standard', 'rodent_sanitation_heavy',
      'rodent_trapping', 'rodent_trapping_followup', 'rodent_trapping_followup_3pack', 'trap_only_retainer_standard', 'trap_only_retainer_plus', 'trap_only_retainer_monthly',
      'rodent_exclusion_only', 'rodent_wire_mesh', 'rodent_bird_box', 'rodent_trapping_exclusion', 'rodent_trapping_sanitation', 'rodent_trapping_exclusion_sanitation', 'rodent_inspection',
    ]) {
      const out = await run({ serviceType: 'Rodent Trapping Service', serviceCategory: 'rodent', serviceKey });
      expect([serviceKey, out.lines, out.note]).toEqual([serviceKey, [], 'No treatment protocol for this service (rodent)']);
    }
    const guarantee = await run({ serviceType: 'Rodent Guarantee Service', serviceCategory: 'rodent', serviceKey: 'rodent_guarantee' });
    expect([guarantee.lines, guarantee.note]).toEqual([[], 'Plan or warranty item — no field protocol']);
    // Mosquito misting SYSTEM (design visit / equipment service): mosquito by catalog, but no barrier chemical plan, primary or add-on. Barrier keys keep the program.
    const misting = await run({ serviceType: 'Mosquito Misting System Service', serviceCategory: 'mosquito', serviceKey: 'mosquito_misting_system' });
    expect([misting.lines, misting.note]).toEqual([[], 'No treatment protocol for this service (mosquito)']);
    const mistingAddon = await run({ addons: [{ name: 'Mosquito Misting System Service', category: 'mosquito', serviceKey: 'mosquito_misting_system' }] });
    expect(mistingAddon.addons).toMatchObject([{ name: 'Mosquito Misting System Service', products: 0, visit: null, note: 'No treatment protocol for this add-on (mosquito)' }]);
    // The bait-station services keep the program: the trap-only add-on gets no Contrac Blox line, the quarterly bait service does (r9 P1), from its own bait-station card (visit 5).
    const rodentProtocols = { ...protocols, rodent: { visits: [{ visit: 1, month: 'Any', primary: 'Inspect and assess activity' }, { visit: 2, month: 'Any', primary: 'Set snap traps in attic zones' }, { visit: 5, month: 'Any', primary: 'Install exterior bait stations — Contrac Blox' }] } };
    const rodent = await jobCard.resolveVisitLines({ facts: { isLawn: false, serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', scheduledDate: '2026-09-04', addons: [{ name: 'Rodent Trapping Service', category: 'rodent', serviceKey: 'rodent_trapping' }, { name: 'Quarterly Rodent Bait Station Service', category: 'rodent', serviceKey: 'rodent_bait_quarterly' }] }, protocols: rodentProtocols, catalog: [...catalog, { id: 'blox', name: 'Contrac Blox' }], dbh: () => ({}) });
    expect(rodent.addons).toMatchObject([
      // Trapping is steps only (owner 2026-11-23, D9): its card, no product line and no Contrac.
      { name: 'Rodent Trapping Service', products: 0, visit: { number: 2, month: 'Any' }, note: 'Trap and exclusion work: steps only, no products on this card', procedure: { steps: ['Set snap traps in attic zones'] } },
      { name: 'Quarterly Rodent Bait Station Service', products: 1, visit: { number: 5, month: 'Any' }, note: null },
    ]);
    const mechanicalAddon = await run({ addons: [{ name: 'Lawn Dethatching', category: 'lawn_care', serviceKey: 'dethatching' }, { name: 'Lawn Care', category: 'lawn_care', serviceKey: 'lawn_care_recurring' }, { name: 'Rodent Sanitation — Light', category: 'rodent', serviceKey: 'rodent_sanitation_light' }] });
    expect(mechanicalAddon.addons).toEqual([
      { name: 'Lawn Dethatching', products: 0, visit: null, note: 'No treatment protocol for this add-on (lawn_care)' },
      { name: 'Lawn Care', products: 0, visit: null, note: 'Lawn add-on — no plan for this line on the card' },
      { name: 'Rodent Sanitation — Light', products: 0, visit: null, note: 'No treatment protocol for this add-on (rodent)' },
    ]);
  });

  describe('area add-ons: the governed protocol program, never the recurring program (Codex round 5 P1, round 6 P1)', () => {
    const { AREA_ADDONS } = require('../services/pricing-engine/constants');
    // The real area_addon program (protocols.json) beside stand-in pest and lawn programs.
    const protocols = {
      pest: { visits: [{ visit: 1, month: 'Any', primary: 'Demand CS 0.4 fl oz/gal' }] },
      lawn: { visits: [{ visit: 9, month: 'Sep', primary: 'Celsius WG 1 oz' }] },
      area_addon: require('../config/protocols.json').area_addon,
    };
    const PRODUCT_BY_KEY = {
      area_addon_bed_pre_emergent: 'Snapshot 2.5TG',
      area_addon_lawn_insect_spot: 'Arena 50 WDG',
      area_addon_fire_ant_yard: 'Topchoice Granular Insecticide',
      area_addon_lawn_insect_preventive: 'Acelepryn Insecticide',
      area_addon_hardscape_weed: 'Roundup QuikPro SC',
    };
    const catalog = [
      { id: 'd', name: 'Demand CS' }, { id: 'c', name: 'Celsius WG' },
      ...Object.values(PRODUCT_BY_KEY).map((name, n) => ({ id: `gov${n}`, name, rate_unit: 'lb', label_verified_at: '2026-08-01' })),
    ];
    const chemical = Object.values(AREA_ADDONS.items).filter((cfg) => PRODUCT_BY_KEY[cfg.serviceKey]);
    // A sold scope with the grass the estimate priced: the insect spot's rate needs it to show.
    const SCOPE = { areaSqFt: 900, tierSqFt: 1000, grassType: 'st_augustine' };
    const cardsFor = (lines) => jobCard._test.buildProductCards({ facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines, verdicts: [], packSizes: {} });

    test('the five chemical keys are exactly the catalog items that are not the web sweep', () => {
      expect(chemical.map((cfg) => cfg.serviceKey).sort()).toEqual(Object.keys(PRODUCT_BY_KEY).sort());
      expect(Object.keys(AREA_ADDONS.items)).toHaveLength(6);
    });

    test.each(Object.keys(PRODUCT_BY_KEY))('%s as the booked visit: only its governed product, rate, area, limit and safety line', async (key) => {
      const cfg = chemical.find((c) => c.serviceKey === key);
      const buildPlan = jest.fn();
      const facts = { isLawn: true, serviceId: 'svc1', serviceType: cfg.name, serviceCategory: cfg.category, serviceKey: key, areaAddOnScope: SCOPE, scheduledDate: '2026-09-04', addons: [] };
      const out = await jobCard.resolveVisitLines({ facts, protocols, catalog, dbh: () => ({}), deps: { buildPlan } });
      expect(buildPlan).not.toHaveBeenCalled();
      expect(out.lines.map((l) => l.product.name)).toEqual([PRODUCT_BY_KEY[key]]);
      expect(out.lines.map((l) => l.product.id)).not.toContain('d');
      expect(out.lines.map((l) => l.product.id)).not.toContain('c');
      const [card] = await cardsFor(out.lines);
      expect(card.name).toBe(PRODUCT_BY_KEY[key]);
      expect(card.conditional).toBe(false);
      expect(card.governed).toMatchObject({ rate: expect.stringMatching(/\d/), area: expect.stringMatching(/square feet/), limit: expect.any(String), rateNote: null });
    });

    test('the text a technician reads for each chemical add-on', async () => {
      const text = {};
      for (const cfg of chemical) {
        const out = await jobCard.resolveVisitLines({ facts: { serviceType: cfg.name, serviceCategory: cfg.category, serviceKey: cfg.serviceKey, areaAddOnScope: SCOPE, scheduledDate: '2026-09-04', addons: [] }, protocols, catalog, dbh: () => ({}) });
        const [card] = await cardsFor(out.lines);
        // The completion form's numbers (ratePer1000, rateUnit) are not card text.
        expect(Object.keys(card.governed)).not.toEqual(expect.arrayContaining(['ratePer1000']));
        expect(card.governed).not.toHaveProperty('rateUnit');
        text[cfg.serviceKey] = [card.name, card.line, card.governed.rate, card.governed.area, card.governed.limit, card.governed.safety];
      }
      expect(text).toEqual({
        area_addon_bed_pre_emergent: ['Snapshot 2.5TG', 'Granular pre-emergent on the beds, then water in.', '1 cup per 100 sq ft of bed, about 3.4 lb per 1,000 sq ft of bed (label range 2.3 to 4.6). Granular; water in.', 'Bed square feet treated.', 'Label limit 600 lb per acre (13.8 lb per 1,000 sq ft) in 12 months: 4 applications, counting any lawn or Tree & Shrub program application. At least 60 days between applications.', 'Technician instruction: clear existing weeds from the beds before you apply. Snapshot does not kill weeds that are already up.'],
        area_addon_lawn_insect_spot: ['Arena 50 WDG', 'Spray the damaged area and the green edge into the thatch.', '6.2 g per 1,000 sq ft in 4 gal of water per 1,000 sq ft. St. Augustine only.', 'Treated square feet: the damaged area plus the green edge.', 'Once a year on each lawn. The label\'s yearly limit is 8.3 g per 1,000 sq ft (12.8 oz per acre).', 'Keep it off blooming plants. Children and pets off until the spray has dried.'],
        area_addon_fire_ant_yard: ['Topchoice Granular Insecticide', 'Broadcast the granules over the lawn.', '2 lb per 1,000 sq ft (87 lb per acre), broadcast.', 'Lawn square feet treated.', 'Once per 12 months.', 'Restricted-use product: only a certified applicator applies it. Closeout checks the technician\'s license after the visit.'],
        area_addon_lawn_insect_preventive: ['Acelepryn Insecticide', 'Yearly preventive spray over the lawn.', '0.184 fl oz per 1,000 sq ft (8 fl oz per acre).', 'Lawn square feet treated.', 'Once in 12 months.', null],
        area_addon_hardscape_weed: ['Roundup QuikPro SC', 'Spray weeds on hard surfaces and bare ground.', '16 fl oz in 1 gal of water per 1,000 sq ft.', 'Hard-surface and bare-ground square feet treated.', 'Label limit 32 fl oz per 1,000 sq ft in 12 months: 2 applications.', 'Carries indaziflam, up to 6 months of soil residual. Technician instruction: apply to hard surfaces and bare ground only, and keep it off lawn, planted beds and the root zones of trees and shrubs. Do not walk on it until dry.'],
      });
    });

    test.each(Object.keys(PRODUCT_BY_KEY))('%s as an add-on on a pest visit: the pest program keeps its own lines, the add-on adds only its recipe product', async (key) => {
      const cfg = chemical.find((c) => c.serviceKey === key);
      const out = await jobCard.resolveVisitLines({
        facts: { isLawn: false, serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', scheduledDate: '2026-09-04', addons: [{ name: cfg.name, category: cfg.category, serviceKey: key }] },
        protocols, catalog, dbh: () => ({}),
      });
      expect(out.lines.filter((l) => l.source === cfg.name).map((l) => l.product.name)).toEqual([PRODUCT_BY_KEY[key]]);
      expect(out.lines.filter((l) => l.source !== cfg.name).map((l) => l.product.name)).toEqual(['Demand CS']);
      expect(out.addons).toMatchObject([{ name: cfg.name, products: 1, visit: { month: 'Any' }, note: null }]);
    });

    test('a multi-add-on visit shows EVERY add-on\'s own recipe: the visit is a web sweep, the others are rows the accept wrote', async () => {
      const keys = ['area_addon_bed_pre_emergent', 'area_addon_fire_ant_yard', 'area_addon_hardscape_weed'];
      const rows = keys.map((key) => {
        const cfg = chemical.find((c) => c.serviceKey === key);
        return { service_name: cfg.name, category: cfg.category, service_key: key };
      });
      const ok = () => { const chain = {}; for (const m of ['leftJoin', 'where', 'orderBy', 'select']) chain[m] = () => chain; chain.catch = async () => rows; return chain; };
      ok.raw = (sql) => sql;
      const addons = await jobCard._test.loadAddons(ok, 'svc1');
      expect(addons.map((a) => a.serviceKey)).toEqual(keys);
      const webSweep = AREA_ADDONS.items.web_sweep;
      const out = await jobCard.resolveVisitLines({
        facts: { isLawn: false, serviceId: 'svc1', serviceType: webSweep.name, serviceCategory: webSweep.category, serviceKey: webSweep.serviceKey, scheduledDate: '2026-09-04', addons },
        protocols, catalog, dbh: () => ({}),
      });
      // One recipe product per add-on row, none from the pest or lawn programs.
      expect(out.lines.map((l) => l.product.name).sort()).toEqual([PRODUCT_BY_KEY.area_addon_bed_pre_emergent, PRODUCT_BY_KEY.area_addon_fire_ant_yard, PRODUCT_BY_KEY.area_addon_hardscape_weed].sort());
      expect(out.addons.map((a) => [a.name, a.products, a.note])).toEqual(addons.map((a) => [a.name, 1, null]));
      const cards = await cardsFor(out.lines);
      expect(cards).toHaveLength(3);
      for (const card of cards) expect(card.governed).toMatchObject({ rate: expect.stringMatching(/\d/), area: expect.any(String), limit: expect.any(String) });
    });

    test('the web sweep applies no product: no program lines, no recipe, as primary or add-on', async () => {
      const cfg = AREA_ADDONS.items.web_sweep;
      const buildPlan = jest.fn();
      const primary = await jobCard.resolveVisitLines({ facts: { isLawn: false, serviceId: 'svc1', serviceType: cfg.name, serviceCategory: cfg.category, serviceKey: cfg.serviceKey, scheduledDate: '2026-09-04', addons: [] }, protocols, catalog, dbh: () => ({}), deps: { buildPlan } });
      expect(primary.lines).toEqual([]);
      expect(primary.note).toBe('No treatment protocol for this service (pest_control)');
      const hosted = await jobCard.resolveVisitLines({
        facts: { isLawn: false, serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', scheduledDate: '2026-09-04', addons: [{ name: cfg.name, category: cfg.category, serviceKey: cfg.serviceKey }] },
        protocols, catalog, dbh: () => ({}),
      });
      expect(hosted.lines.map((l) => l.product.name)).toEqual(['Demand CS']);
      expect(hosted.addons).toMatchObject([{ name: cfg.name, products: 0, visit: null, note: 'No treatment protocol for this add-on (pest_control)' }]);
      expect(buildPlan).not.toHaveBeenCalled();
    });

    test('an unverified catalog label warns beside the rate and keeps area, limit and safety (owner 2026-11-26)', async () => {
      const key = 'area_addon_lawn_insect_preventive';
      const unverified = catalog.map((row) => (row.name === PRODUCT_BY_KEY[key] ? { ...row, label_verified_at: null } : row));
      const out = await jobCard.resolveVisitLines({ facts: { serviceType: 'x', serviceCategory: 'lawn_care', serviceKey: key, scheduledDate: '2026-09-04', addons: [] }, protocols, catalog: unverified, dbh: () => ({}) });
      const [card] = await cardsFor(out.lines);
      expect(card.governed).toMatchObject({ rate: expect.stringMatching(/\d/), rateNote: 'Label rate not yet verified', area: expect.any(String), limit: expect.any(String) });
      // A Hold on an unverified label reports both, and the rate still shows.
      const [held] = await jobCard._test.buildProductCards({
        facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: out.lines, packSizes: {},
        verdicts: [{ productId: out.lines[0].product.id, verdict: 'hold', reason: 'wind over 10 mph' }],
      });
      expect(held.governed).toMatchObject({ rate: expect.stringMatching(/\d/), rateNote: 'Spray check: wind over 10 mph · Label rate not yet verified' });
    });

    test('every failed check shows beside the governed rate, not just the first (owner 2026-11-26)', async () => {
      const key = 'area_addon_lawn_insect_spot';
      const unverified = catalog.map((row) => (row.name === PRODUCT_BY_KEY[key] ? { ...row, label_verified_at: null } : row));
      const out = await jobCard.resolveVisitLines({ facts: { serviceType: 'x', serviceCategory: 'lawn_care', serviceKey: key, areaAddOnScope: { tierSqFt: 1000, grassType: 'bermuda' }, scheduledDate: '2026-09-04', addons: [] }, protocols, catalog: unverified, dbh: () => ({}) });
      const [card] = await jobCard._test.buildProductCards({
        facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: out.lines, packSizes: {},
        verdicts: [{ productId: out.lines[0].product.id, verdict: 'hold', reason: 'wind over 10 mph' }],
      });
      expect(card.governed.rateNote).toBe('Spray check: wind over 10 mph · Label rate not yet verified · Grass on the estimate is bermuda, not St. Augustine (this rate is St. Augustine only)');
    });

    test('a spray-check Hold warns beside the rate and keeps area, limit and safety (owner 2026-11-26)', async () => {
      const key = 'area_addon_hardscape_weed';
      const out = await jobCard.resolveVisitLines({ facts: { serviceType: 'x', serviceCategory: 'lawn_care', serviceKey: key, scheduledDate: '2026-09-04', addons: [] }, protocols, catalog, dbh: () => ({}) });
      const [card] = await jobCard._test.buildProductCards({
        facts: { customerId: 'c1', scheduledDate: '2026-09-04' }, lines: out.lines, packSizes: {},
        verdicts: [{ productId: out.lines[0].product.id, verdict: 'hold', reason: 'wind over 10 mph' }],
      });
      expect(card.governed).toMatchObject({ rate: expect.stringMatching(/\d/), rateNote: 'Spray check: wind over 10 mph', area: expect.any(String), limit: expect.any(String), safety: expect.stringContaining('indaziflam') });
    });

    test('a protocol product missing from the catalog adds no line (the card reports no products resolved)', async () => {
      const out = await jobCard.resolveVisitLines({ facts: { serviceType: 'x', serviceCategory: 'lawn_care', serviceKey: 'area_addon_fire_ant_yard', scheduledDate: '2026-09-04', addons: [] }, protocols, catalog: [{ id: 'd', name: 'Demand CS' }], dbh: () => ({}) });
      expect(out.lines).toEqual([]);
      expect(out.visit).toMatchObject({ visit: 3 });
    });

    // What the estimate sold rides on the visit (area_addon_scope) and shows on the card; the
    // rate never shows without the grass evidence (Codex round 6 P1).
    describe('the sold scope on the card', () => {
      const spot = 'area_addon_lawn_insect_spot';
      const cardFor = async (key, scope) => {
        const out = await jobCard.resolveVisitLines({ facts: { serviceType: 'x', serviceCategory: 'lawn_care', serviceKey: key, areaAddOnScope: scope, scheduledDate: '2026-09-04', addons: [] }, protocols, catalog, dbh: () => ({}) });
        return (await cardsFor(out.lines))[0];
      };

      test('the card says what was sold and, for the insect spot, the grass on the estimate', async () => {
        const bed = await cardFor('area_addon_bed_pre_emergent', { areaSqFt: 1450, tierSqFt: 2000, grassType: null });
        expect(bed.governed).toMatchObject({ sold: 'Sold: up to 2,000 sq ft of bed', grass: null, rate: expect.stringMatching(/3\.4 lb/) });
        const stAug = await cardFor(spot, { areaSqFt: 800, tierSqFt: 1000, grassType: 'st_augustine' });
        expect(stAug.governed).toMatchObject({ sold: 'Sold: up to 1,000 sq ft of treated lawn', grass: 'Grass on the estimate: St. Augustine', rate: expect.stringMatching(/^6\.2 g/), rateNote: null });
      });

      test.each([
        ['no grass on the visit', { tierSqFt: 1000 }, 'Grass on the estimate is not on this visit (the rate is St. Augustine only)'],
        ['no scope at all', null, 'Grass on the estimate is not on this visit (the rate is St. Augustine only)'],
        ['another grass', { tierSqFt: 1000, grassType: 'bermuda' }, 'Grass on the estimate is bermuda, not St. Augustine (this rate is St. Augustine only)'],
        ['an unknown grass', { tierSqFt: 1000, grassType: 'unknown' }, 'Grass on the estimate is unknown, not St. Augustine (this rate is St. Augustine only)'],
      ])('the insect spot warns beside the rate (owner 2026-11-26): %s', async (_name, scope, reason) => {
        const card = await cardFor(spot, scope);
        expect(card.governed).toMatchObject({ rate: expect.stringMatching(/^6\.2 g/), rateNote: reason, grass: null, area: expect.any(String), limit: expect.any(String), safety: expect.stringContaining('blooming plants') });
      });

      test('an add-on row carries its own scope onto the same card path', async () => {
        const out = await jobCard.resolveVisitLines({
          facts: { isLawn: false, serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', scheduledDate: '2026-09-04', addons: [{ name: 'Fire Ant Yard Treatment', category: 'lawn_care', serviceKey: 'area_addon_fire_ant_yard', areaAddOnScope: { areaSqFt: 4200, tierSqFt: 5000 } }] },
          protocols, catalog, dbh: () => ({}),
        });
        const fireAnt = (await cardsFor(out.lines)).find((card) => card.name === PRODUCT_BY_KEY.area_addon_fire_ant_yard);
        expect(fireAnt.governed).toMatchObject({ sold: 'Sold: up to 5,000 sq ft of lawn', rate: expect.stringMatching(/2 lb/) });
      });

      test('a booked row stored as a JSON string reads the same (soldScopeOf)', async () => {
        const ok = () => { const chain = {}; for (const m of ['leftJoin', 'where', 'orderBy', 'select']) chain[m] = () => chain; chain.catch = async () => [{ service_name: 'Fire Ant Yard Treatment', category: 'lawn_care', service_key: 'area_addon_fire_ant_yard', area_addon_scope: '{"tierSqFt":3000}' }]; return chain; };
        ok.raw = (sql) => sql;
        expect((await jobCard._test.loadAddons(ok, 'svc1'))[0].areaAddOnScope).toEqual({ tierSqFt: 3000 });
      });
    });

    // Codex round 12 on #6135: a host and a sold add-on of the SAME product are two applications, so two cards.
    describe('a host card and an add-on card of one product are separate cards', () => {
      const all = require('../config/protocols.json');
      const fullProtocols = { tree_shrub: all.tree_shrub, pest: all.pest, area_addon: all.area_addon };
      const BED = 'area_addon_bed_pre_emergent';
      const bedAddOn = { name: 'Bed Pre-Emergent Treatment', category: 'lawn_care', serviceKey: BED, areaAddOnScope: { areaSqFt: 1450, tierSqFt: 2000 } };
      const cardsOf = async (facts, deps = {}, protocolSet = fullProtocols, cat = catalog) => {
        const out = await jobCard.resolveVisitLines({ facts, protocols: protocolSet, catalog: cat, dbh: () => ({}), deps });
        return { out, cards: await cardsFor(out.lines) };
      };

      test('Tree & Shrub host that selects Snapshot plus the Bed Pre-Emergent add-on: two cards, the add-on one governed', async () => {
        const { out, cards } = await cardsOf({ isLawn: false, serviceType: 'Tree & Shrub Care', serviceCategory: 'tree_shrub', scheduledDate: '2026-01-15', addons: [bedAddOn] });
        const snapshot = cards.filter((card) => card.id === 'gov0');
        expect(snapshot.map((card) => card.rowId)).toEqual(['gov0', `gov0::${BED}`]);
        const [host, addOn] = snapshot;
        // The host card: the plan's line, no governed block, no add-on identity.
        expect(host.governed).toBeUndefined();
        expect(host.addOnKey).toBeNull();
        expect(host.source).toBeNull();
        expect(host.line).toMatch(/^Snapshot 2\.5TG/);
        // The add-on card: its governed rate, the sold scope, its source label.
        expect(addOn.governed).toMatchObject({ sold: 'Sold: up to 2,000 sq ft of bed', rate: expect.stringMatching(/3\.4 lb/), area: expect.any(String), limit: expect.any(String) });
        expect(addOn.addOnKey).toBe(BED);
        expect(addOn.source).toBe('Bed Pre-Emergent Treatment');
        expect(addOn.line).toMatch(/^Bed Pre-Emergent Treatment: /);
        expect(out.addons).toMatchObject([{ name: 'Bed Pre-Emergent Treatment', products: 1, note: null }]);
      });

      test('lawn host that plans Arena plus the lawn insect spot: two cards, the host card keeps the plan amount', async () => {
        const spot = { name: 'Lawn Insect Spot Treatment', category: 'lawn_care', serviceKey: 'area_addon_lawn_insect_spot', areaAddOnScope: { areaSqFt: 800, tierSqFt: 1000, grassType: 'st_augustine' } };
        const buildPlan = jest.fn().mockResolvedValue({
          propertyGate: { month: 'Sep', visit: 9, blocks: [] },
          mixCalculator: { items: [{ raw: 'Arena 50 WDG', role: 'base', selected: true, product: { id: 'gov1' }, mix: { amount: 4, amountUnit: 'oz' } }], conditionalOptions: [] },
        });
        const { cards } = await cardsOf({ isLawn: true, serviceId: 'svc1', serviceType: 'WaveGuard Lawn Care', serviceCategory: 'lawn_care', scheduledDate: '2026-09-04', addons: [spot] }, { buildPlan });
        const arena = cards.filter((card) => card.id === 'gov1');
        expect(arena.map((card) => card.rowId)).toEqual(['gov1', 'gov1::area_addon_lawn_insect_spot']);
        expect(arena[0]).toMatchObject({ planned: { amount: 4, unit: 'oz' } });
        expect(arena[0].governed).toBeUndefined();
        expect(arena[1].planned).toBeNull();
        expect(arena[1].governed).toMatchObject({ sold: 'Sold: up to 1,000 sq ft of treated lawn', grass: 'Grass on the estimate: St. Augustine', rate: expect.stringMatching(/^6\.2 g/) });
      });

      test('an add-on whose product the host does not use is one card, still apart from any host card', async () => {
        const fireAnt = { name: 'Fire Ant Yard Treatment', category: 'lawn_care', serviceKey: 'area_addon_fire_ant_yard', areaAddOnScope: { tierSqFt: 5000 } };
        // The pest host's perimeter product is the LESCO Crosscheck Plus hint (owner 2026-11-19: Crosscheck + Taurus SC, no Demand CS).
        const { cards } = await cardsOf({ isLawn: false, serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', scheduledDate: '2026-09-04', addons: [fireAnt] }, {}, fullProtocols, [...catalog, { id: 't', name: 'LESCO Crosscheck Plus' }]);
        expect(cards.filter((card) => card.id === 'gov2')).toEqual([expect.objectContaining({ rowId: 'gov2::area_addon_fire_ant_yard', addOnKey: 'area_addon_fire_ant_yard' })]);
        expect(cards.find((card) => card.id === 't').rowId).toBe('t');
        expect(cards.some((card) => card.id === 'd')).toBe(false);
      });

      test('the add-on that IS the visit has no host: its card is the product alone, carrying its key', async () => {
        const { cards } = await cardsOf({ isLawn: true, serviceId: 'svc1', serviceType: 'x', serviceCategory: 'lawn_care', serviceKey: BED, areaAddOnScope: { tierSqFt: 2000 }, scheduledDate: '2026-09-04', addons: [] });
        expect(cards).toEqual([expect.objectContaining({ rowId: 'gov0', addOnKey: BED, source: null })]);
      });

      test('two base lines of one product on a plain visit still merge into one card, exactly as before', () => {
        const merged = jobCard.mergeProductLines([
          { raw: 'Alpine WSG perimeter', role: 'base', selected: true, product: { id: 'p' } },
          { raw: 'Alpine WSG interior', role: 'base', selected: true, product: { id: 'p' } },
          { raw: 'Alpine WSG if needed', role: 'conditional', selected: false, product: { id: 'p' } },
        ]);
        expect(merged).toEqual([expect.objectContaining({ raw: 'Alpine WSG perimeter', extraLines: ['Alpine WSG interior', 'Alpine WSG if needed'] })]);
      });

      test('a hosted add-on line never merges into the host line, and two lines of the same hosted add-on do', () => {
        const host = { raw: 'host', role: 'base', selected: true, product: { id: 'p' } };
        const hosted = (raw, selected) => ({ raw, role: 'base', selected, product: { id: 'p' }, governed: { rate: 'r' }, addOnKey: BED, hosted: true, source: 'Bed' });
        const merged = jobCard.mergeProductLines([host, hosted('a', false), hosted('b', true)]);
        expect(merged).toHaveLength(2);
        expect(merged[0]).toMatchObject({ raw: 'host', extraLines: [] });
        expect(merged[0].governed).toBeUndefined();
        expect(merged[1]).toMatchObject({ raw: 'b', extraLines: ['a'], addOnKey: BED });
      });

      test('a product with no selectable catalog row says so plainly, as an add-on and as the visit', async () => {
        const without = catalog.filter((row) => row.id !== 'gov0');
        const hosted = await cardsOf({ isLawn: false, serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', scheduledDate: '2026-09-04', addons: [bedAddOn] }, {}, fullProtocols, without);
        const sentence = 'Snapshot 2.5TG is not an active product in the Service Library, so no product can be chosen for this add-on. Ask the office.';
        expect(hosted.out.addons).toMatchObject([{ products: 0, note: sentence }]);
        const own = await cardsOf({ isLawn: true, serviceId: 'svc1', serviceType: 'x', serviceCategory: 'lawn_care', serviceKey: BED, scheduledDate: '2026-09-04', addons: [] }, {}, fullProtocols, without);
        expect(own.out.note).toBe(sentence);
        expect(own.cards).toEqual([]);
      });

      test('a product renamed with its old name kept as an alias is still the add-on line (the one resolver)', async () => {
        const renamed = catalog.map((row) => (row.id === 'gov0' ? { ...row, name: 'Snapshot Pro Granular', aliases: ['Snapshot 2.5TG'] } : row));
        const { cards } = await cardsOf({ isLawn: false, serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', scheduledDate: '2026-09-04', addons: [bedAddOn] }, {}, fullProtocols, renamed);
        expect(cards.find((card) => card.addOnKey === BED)).toMatchObject({ id: 'gov0', name: 'Snapshot Pro Granular', rowId: `gov0::${BED}` });
      });

      test('the readiness strip asks no carrier rate for a governed add-on line (it is never a tank amount)', () => {
        const base = { facts: { serviceId: 's' }, blocks: [], sprayCheck: { hold: false, verdicts: [] }, tank: { calibrated: false }, isToday: true, now: new Date('2026-09-04T12:00:00Z') };
        const line = (extra) => ({ raw: 'x', role: 'base', selected: true, product: { id: 'a', name: 'Arena', formulation: 'WDG', application_method: 'foliar', default_rate_per_1000: 0.29 }, ...extra });
        const kinds = (lines) => jobCard._test.dispatchReadiness({ ...base, lines }).issues.map((issue) => issue.kind);
        expect(kinds([line({ governed: { rate: 'r' }, addOnKey: BED, hosted: true })])).not.toContain('carrier');
      });
    });

    test('a card for an ordinary product carries no governed field', async () => {
      const [card] = await cardsFor([{ raw: 'x', role: 'base', selected: true, product: { id: 'p', name: 'P' } }]);
      expect(card.governed).toBeUndefined();
    });
  });

  test('the misting-system NAME alone (no serviceKey) suppresses the barrier program, primary and add-on; barrier rows are unchanged (Codex round-2 P1)', async () => {
    // Real barrier program with a real treatment line, so a suppressed
    // misting-system result and a resolved barrier result are distinguishable.
    const protocols = {
      mosquito: { visits: [{ visit: 1, month: 'Any', primary: 'Talstar P 1 fl oz/gal' }] },
      pest: { visits: [{ visit: 1, month: 'Any', primary: 'Demand CS 0.4 fl oz/gal' }] },
    };
    const catalog = [{ id: 't', name: 'Talstar P' }, { id: 'd', name: 'Demand CS' }];

    // Primary, name-only: the appointment carries no service_key_snapshot at
    // all (a pre-catalog-link booking, or a snapshot that failed to persist)
    // — the matcher already returns a null program for this name, but
    // addonProgramKey's category fallback would otherwise still hand it the
    // barrier program.
    const primary = await jobCard.resolveVisitLines({
      facts: { isLawn: false, serviceType: 'Mosquito Misting System Service', serviceCategory: 'mosquito', scheduledDate: '2026-09-04', addons: [] },
      protocols,
      catalog,
      dbh: () => ({}),
    });
    expect([primary.lines, primary.note]).toEqual([[], 'No treatment protocol for this service (mosquito)']);

    // Add-on, name-only.
    const addon = await jobCard.resolveVisitLines({
      facts: {
        isLawn: false,
        serviceType: 'Quarterly Pest Control',
        serviceCategory: 'pest_control',
        scheduledDate: '2026-09-04',
        addons: [{ name: 'Mosquito Misting System Service', category: 'mosquito' }],
      },
      protocols,
      catalog,
      dbh: () => ({}),
    });
    expect(addon.addons).toMatchObject([
      { name: 'Mosquito Misting System Service', products: 0, visit: null, note: 'No treatment protocol for this add-on (mosquito)' },
    ]);

    // Barrier rows are unchanged: same category, also no key, but not the
    // misting-system name — still resolves the real barrier program.
    const barrier = await jobCard.resolveVisitLines({
      facts: { isLawn: false, serviceType: 'Mosquito Control', serviceCategory: 'mosquito', scheduledDate: '2026-09-04', addons: [] },
      protocols,
      catalog,
      dbh: () => ({}),
    });
    expect(barrier.lines.map((l) => l.product.id)).toEqual(['t']);
    expect(barrier.visit).toMatchObject({ visit: 1, month: 'Any' });
  });

  test('a keyless install/maintenance-named misting row gets the standard no-protocol note, never barrier steps; a DIFFERENT future key is not silently suppressed by the name (Codex round-3 P1)', async () => {
    const protocols = {
      mosquito: { visits: [{ visit: 1, month: 'Any', primary: 'Talstar P 1 fl oz/gal' }] },
    };
    const catalog = [{ id: 't', name: 'Talstar P' }];

    // Keyless, name says "Install" — not the design consultation (no key to
    // claim it), and there is no live install protocols.json program either
    // — must land on the standard no-protocol note, not barrier steps.
    const install = await jobCard.resolveVisitLines({
      facts: { isLawn: false, serviceType: 'Mosquito Misting System Install', serviceCategory: 'mosquito', scheduledDate: '2026-09-04', addons: [] },
      protocols,
      catalog,
      dbh: () => ({}),
    });
    expect([install.lines, install.note]).toEqual([[], 'No treatment protocol for this service (mosquito)']);

    // A DIFFERENT, not-yet-built catalog key ('mosquito_misting_install') is
    // NOT swept in by the name phrase — key-first means this predicate does
    // not apply to it, so it falls through to the ordinary name-based
    // resolution. Misting PR 2a gave this key its own protocols.json program
    // (`mosquito_misting`), so it never lands on the barrier program: with only
    // the barrier program loaded, no barrier product line is produced.
    const futureKeyed = await jobCard.resolveVisitLines({
      facts: { isLawn: false, serviceType: 'Mosquito Misting System Install', serviceCategory: 'mosquito', serviceKey: 'mosquito_misting_install', scheduledDate: '2026-09-04', addons: [] },
      protocols,
      catalog,
      dbh: () => ({}),
    });
    expect(futureKeyed.lines.map((l) => l.product.id)).not.toContain('t');
    expect(futureKeyed.lines).toEqual([]);
  });

  test('the tank search warns beside every dose on a rodent sanitation appointment (r8 P1, owner 2026-11-26)', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    const product = { id: 'p1', name: 'Celsius WG', default_rate_per_1000: 0.113, rate_unit: 'oz', label_verified_at: '2026-07-12' };
    const rows = { scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Rodent Sanitation — Standard', service_category: 'rodent', service_key: 'rodent_sanitation_standard' }], products_catalog: [product], equipment_calibrations: [live], product_aliases: [], scheduled_service_addons: [] };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const out = await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { protocols: { rodent: { visits: [{ visit: 1, month: 'Any', primary: 'Inspect and assess activity' }] } } }, now: new Date('2026-09-03T14:00:00Z') });
    expect(out).toMatchObject({ amount: 6.215, warnings: ['No treatment protocol for this visit (rodent)'], context: { line: null } });
    // The same appointment by name alone (no key) keeps the rodent program's own read, as every legacy row does.
    rows.scheduled_services = [{ ...rows.scheduled_services[0], service_key: null }];
    expect((await jobCard.mixForProduct('p1', 110, { serviceId: 'svc1', dbh, deps: { protocols: { rodent: { visits: [{ visit: 1, month: 'Any', primary: 'Inspect and assess activity' }] } } }, now: new Date('2026-09-03T14:00:00Z') })).amount).toBe(6.215);
  });

  test('a lawn add-on on a non-lawn visit warns beside the tank dose of a product no protocol names (r6 P1, owner 2026-11-26)', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    const celsius = { id: 'p1', name: 'Celsius WG', default_rate_per_1000: 0.113, rate_unit: 'oz', label_verified_at: '2026-07-12' };
    const demand = { id: 'd', name: 'Demand CS', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const rows = {
      scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Quarterly Pest Control', service_category: 'pest_control' }],
      products_catalog: [celsius], equipment_calibrations: [live], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Lawn Care', category: 'lawn_care', service_key: 'lawn_care_recurring' }],
    };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const buildPlan = jest.fn();
    const protocols = { pest: { visits: [{ visit: 1, month: 'Any', primary: 'Demand CS 0.4 fl oz/gal' }] } };
    const opts = { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-09-03T14:00:00Z') };
    const held = await jobCard.mixForProduct('p1', 110, opts);
    expect(held).toMatchObject({ amount: 6.215, warnings: ["Lawn Care has no plan on this visit — the lawn plan's checks did not run"], context: { line: null } });
    expect(buildPlan).not.toHaveBeenCalled();
    // The pest protocol's own product still doses under the pest line.
    rows.products_catalog = [demand];
    expect(await jobCard.mixForProduct('d', 1, opts)).toMatchObject({ amount: 0.4, context: { line: null, conditional: false } });
    // Without the lawn add-on the pest search is as permissive as before.
    rows.products_catalog = [celsius]; rows.scheduled_service_addons = [];
    expect((await jobCard.mixForProduct('p1', 110, opts)).amount).toBe(6.215);
    // A lawn PRIMARY with a lawn add-on stays governed by its own plan.
    rows.scheduled_services = [{ customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'WaveGuard Lawn Care', service_category: 'lawn_care', service_key: 'lawn_care_recurring' }];
    rows.scheduled_service_addons = [{ service_name: 'Lawn Care', category: 'lawn_care', service_key: 'lawn_care_recurring' }];
    buildPlan.mockResolvedValue({ propertyGate: { blocks: [] }, mixCalculator: { items: [{ product: { id: 'p1' }, mix: { ratePer1000: 0.2, rateUnit: 'oz' } }], conditionalOptions: [] } });
    const planned = await jobCard.mixForProduct('p1', 110, { ...opts, deps: { ...opts.deps, evaluateApprovals: jest.fn().mockResolvedValue({ blocks: [], warnings: [] }) } });
    expect(buildPlan).toHaveBeenCalled();
    expect(planned).toMatchObject({ amount: 11, rateSource: 'plan' });
  });

  test('account-tier and diagnosis "for" clauses are conditional; target-pest ones are not (r6 P2)', () => {
    const { isConditionalLine } = jobCard._test;
    for (const raw of [
      'Cytogro: label rate for premium/stressed accounts ($10.47)',
      'EDDHA iron (Sequestar 6% Fe): label rate for high-pH chlorosis ($1.73)',
      'EDDHA iron (Sequestar 6% Fe) for high-pH chlorosis sites ($1.73)',
      'Cytogro and NutriRoot kelp/humate support for premium/stressed accounts ($10.47)',
    ]) expect([raw, isConditionalLine(raw)]).toEqual([raw, true]);
    for (const raw of [
      'Distance IGR: 6-8 fl oz/100 gal for whitefly/scale nymphs or crawlers ($16.52)',
      'Non-repellent treatment (interior + exterior) for ghost or trailing ants',
      'Talus IGR: label rate for whitefly/scale nymphs, IRAC 16 ($4.69)',
    ]) expect([raw, isConditionalLine(raw)]).toEqual([raw, false]);
  });

  test('the tank search resolves protocol lines against the full catalog — the wrong formulation never claims the line and skips the lawn plan (hook P1)', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    const headway = { id: 'h', name: 'Headway', default_rate: '0.5-1', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const headwayG = { id: 'hg', name: 'Headway G', default_rate_per_1000: 3, rate_unit: 'lb', label_verified_at: '2026-07-12' };
    const rows = {
      scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'WaveGuard Lawn Care' }],
      // The searched product first (the stub's first() is positional); the granular formulation is the one the add-on line names.
      products_catalog: [headway, headwayG], equipment_calibrations: [live], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Tree & Shrub Care', category: 'tree_shrub' }],
    };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [{ code: 'nitrogen_blackout', message: 'Nitrogen blackout is active.' }] }, mixCalculator: { items: [] } });
    const protocols = { tree_shrub: { visits: [{ visit: 9, month: 'Sep', primary: 'Headway G 3 lbs/1000 broadcast', secondary: '' }] } };
    const out = await jobCard.mixForProduct('h', 1, { serviceId: 'svc1', dbh, deps: { buildPlan, protocols }, now: new Date('2026-09-03T14:00:00Z') });
    // The line is Headway G's, not Headway's: the lawn plan governs the search and its block warns beside the dose (owner 2026-11-26).
    expect(out.context).toEqual({ line: null });
    expect(buildPlan).toHaveBeenCalled();
    expect(out).toMatchObject({ amount: 0.5, planBlocks: [{ code: 'nitrogen_blackout' }], warnings: ['Nitrogen blackout is active.'] });
  });

  test('the lawn plan governs a product it names even when a non-lawn add-on\'s line names it too (hook P1)', async () => {
    const live = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 110 };
    const iron = { id: 'fe', name: 'Iron Plus', default_rate_per_1000: 1, rate_unit: 'oz', label_verified_at: '2026-07-12' };
    const rows = {
      scheduled_services: [{ customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'WaveGuard Lawn Care' }],
      products_catalog: [iron], equipment_calibrations: [live], product_aliases: [],
      scheduled_service_addons: [{ service_name: 'Tree & Shrub Care', category: 'tree_shrub' }],
    };
    const dbh = (t) => {
      const table = String(t).split(' as ')[0];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
      chain.first = async () => (rows[table] || [])[0] ?? null;
      chain.catch = (fn) => Promise.resolve(rows[table] || []).catch(fn);
      chain.then = (res, rej) => Promise.resolve(rows[table] || []).then(res, rej);
      return chain;
    };
    dbh.raw = (sql) => sql;
    const mix = { items: [{ product: { id: 'fe' }, mix: { ratePer1000: 0.5, rateUnit: 'oz' } }], conditionalOptions: [] };
    const buildPlan = jest.fn().mockResolvedValue({ propertyGate: { blocks: [] }, mixCalculator: mix });
    const evaluateApprovals = jest.fn().mockResolvedValue({ blocks: [], warnings: [] });
    // The add-on lists Iron Plus as "if needed" — the plan has already selected it.
    const protocols = { tree_shrub: { visits: [{ visit: 9, month: 'Sep', primary: 'Mn Combo: 1.5 fl oz/gal foliar', secondary: 'Iron Plus only if chlorosis is confirmed' }] } };
    const opts = { serviceId: 'svc1', dbh, deps: { buildPlan, evaluateApprovals, protocols }, now: new Date('2026-09-03T14:00:00Z') };
    const planned = await jobCard.mixForProduct('fe', 110, opts);
    expect(planned).toMatchObject({ amount: 27.5, rateSource: 'plan', context: { line: null }, planBlocks: [] });
    expect(evaluateApprovals).toHaveBeenCalled();
    // The plan's block warns beside it too, add-on line or not (owner 2026-11-26).
    buildPlan.mockResolvedValue({ propertyGate: { blocks: [{ code: 'nitrogen_blackout', message: 'Nitrogen blackout is active.' }] }, mixCalculator: mix });
    expect(await jobCard.mixForProduct('fe', 110, opts)).toMatchObject({ amount: 27.5, planBlocks: [{ code: 'nitrogen_blackout' }], warnings: ['Nitrogen blackout is active.'] });
    // A product the plan does not name stays under the add-on's line, and the plan's blackout says nothing about that mix.
    rows.products_catalog = [{ id: 'mn', name: 'Mn Combo', default_rate: '1-2', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' }];
    expect(await jobCard.mixForProduct('mn', 110, opts)).toMatchObject({ amount: 165, rateSource: 'protocol', context: { line: 'Tree & Shrub Care', conditional: false }, planBlocks: [] });
    // A plan that failed to load: the add-on's own known rate stays under its service name, and the outage warns beside it (owner 2026-11-26).
    buildPlan.mockRejectedValue(new Error('turf profile read failed'));
    expect(await jobCard.mixForProduct('mn', 110, opts)).toMatchObject({ amount: 165, rateSource: 'protocol', context: { line: 'Tree & Shrub Care', conditional: false }, planBlocks: [{ code: 'plan_unavailable' }], warnings: ['Lawn plan unavailable right now.'] });
    // An alternate-address visit is not an outage: the add-on line governs there.
    rows.scheduled_services = [{ ...rows.scheduled_services[0], address_diverges: true }];
    expect(await jobCard.mixForProduct('mn', 110, opts)).toMatchObject({ amount: 165, context: { line: 'Tree & Shrub Care', conditional: false }, planBlocks: [] });
  });
});

describe('field guide mix check reuses the visit line product', () => {
  const { fieldGuideLineProduct } = require('../services/job-card')._test;
  const mainspring = { id: 'ms', name: 'Mainspring GNL Insecticide' };
  const floramite = { id: 'fl', name: 'Floramite SC/LS 8 oz' };

  test('a short guide label resolves to the one visit line that begins with it', () => {
    expect(fieldGuideLineProduct('Mainspring GNL', [mainspring, floramite])).toBe(mainspring);
    expect(fieldGuideLineProduct('Floramite SC', [mainspring, floramite])).toBe(floramite);
  });

  test('no match, a mid-word prefix, or two candidates stays unresolved', () => {
    expect(fieldGuideLineProduct('Kontos', [mainspring])).toBeNull();
    expect(fieldGuideLineProduct('Mainspring G', [mainspring])).toBeNull();
    expect(fieldGuideLineProduct('Mainspring GNL', [mainspring, { id: 'ms2', name: 'Mainspring GNL 1 qt' }])).toBeNull();
  });

  test('the same row listed on two lines still counts once', () => {
    expect(fieldGuideLineProduct('Mainspring GNL', [mainspring, mainspring])).toBe(mainspring);
  });
});

// Owner 2026-11-23/25 (protocols page D9, D15a/b): rodent trap and check work is steps only on the job card, with the rodent safety rules.
describe('rodent trap work: steps only, with the safety rules', () => {
  const realProtocols = require('../config/protocols.json');
  const trapCatalog = [{ id: 'victor', name: 'Victor Expanded Trigger Rat Snap Trap' }, { id: 'tomcat', name: 'Tomcat Bait Chunx with Bromethalin' }, { id: 'blox', name: 'Contrac Blox' }];
  const card = (facts) => jobCard.resolveVisitLines({ facts: { isLawn: false, scheduledDate: '2026-11-27', addons: [], serviceCategory: 'rodent', ...facts }, protocols: realProtocols, catalog: trapCatalog, dbh: () => ({}) });

  test('a trap check and a retainer show the check card and its safety rules, with no product line', async () => {
    for (const [serviceType, serviceKey] of [['Rodent Trap Check - Additional', 'rodent_trap_check_additional'], ['Standard Retainer Service', 'trap_only_retainer_standard']]) {
      const out = await card({ serviceType, serviceKey });
      expect([serviceKey, out.visit.visit, out.lines, out.note]).toEqual([serviceKey, 4, [], 'Trap and exclusion work: steps only, no products on this card']);
      expect(out.procedure.steps[0]).toBe("Rodent Trap Check (on the customer's report or pickup request, or a retainer's scheduled check)");
      expect(out.procedure.safety.join(' ')).toMatch(/P100/);
    }
    const setup = await card({ serviceType: 'Rodent Trapping Service', serviceKey: 'rodent_trapping' });
    expect([setup.visit.visit, setup.lines]).toEqual([2, []]);
    expect(setup.procedure.steps.join(' ')).toMatch(/as many Victor M326 .* as this attic needs, 8 at most/);
    // A trapping visit places no bait: the outdoor bait is the bait-station service's own card.
    expect([...setup.procedure.steps, ...setup.procedure.conditional].join(' ')).not.toMatch(/Tomcat|bromethalin|Contrac/i);
    // The combined service seals, then traps: steps only, no Victor product line.
    const combined = await card({ serviceType: 'Rodent Exclusion & Trapping Service', serviceKey: 'rodent_exclusion' });
    expect([combined.visit.visit, combined.lines, combined.procedure.steps[0]]).toEqual([6, [], 'Rodent Exclusion & Trapping']);
    // Sanitation resolves its own biohazard steps-only card with zero rodenticide product lines.
    const sanitation = await card({ serviceType: 'Rodent Sanitation — Light', serviceKey: 'rodent_sanitation_light' });
    expect([sanitation.visit.visit, sanitation.lines, sanitation.procedure.steps[0]]).toEqual([8, [], 'Rodent Sanitation & Attic Cleanup']);
  });

  test('a follow-up keeps the trap check only after trapping; a bait-station follow-up keeps the bait card', async () => {
    const trapFollow = await card({ serviceType: 'Rodent Trapping Service', serviceKey: 'rodent_trapping', isFollowup: true });
    expect(trapFollow.visit.visit).toBe(4);
    const baitFollow = await card({ serviceType: 'Quarterly Rodent Bait Station Service', serviceKey: 'rodent_bait_quarterly', isFollowup: true });
    expect(baitFollow.visit.visit).toBe(5);
    // The bait card lists Tomcat at homes and Contrac for commercial sites as lines; the tech picks the one placed.
    // Both are "if needed" lines, never selected base work: a commercial or a monitoring-only visit must not start with Tomcat.
    expect(baitFollow.lines.map((line) => [line.product.id, line.selected]).sort()).toEqual([['blox', false], ['tomcat', false]]);
    expect(baitFollow.procedure.conditional).toContain('Activity unclear outdoors: non-toxic monitoring blocks in a locked station first, no rodenticide');
    // A follow-up booked from an exclusion visit (it keeps that name) re-inspects the seals and pulls the traps left in (owner 2026-12-24).
    const exclusionFollow = await card({ serviceType: 'Rodent Exclusion Service', serviceKey: 'rodent_exclusion_only', isFollowup: true });
    expect([exclusionFollow.visit.visit, exclusionFollow.procedure.steps[0]]).toEqual([7, 'Rodent Exclusion Re-inspection']);
    expect(exclusionFollow.procedure.steps.join('\n')).toMatch(/Traps still in, every entry closed \(new ones too\), no catches and no fresh signs: count out and remove every trap/);
    expect(exclusionFollow.procedure.steps.join('\n')).toMatch(/Otherwise leave the traps in: ask about peanut allergies/);
    // Traps stay in on sealing day: pulling them then would lock a rat inside with no trap.
    const exclusion = await card({ serviceType: 'Rodent Exclusion Service', serviceKey: 'rodent_exclusion_only' });
    expect(exclusion.visit.visit).toBe(3);
    expect(exclusion.procedure.steps.join('\n')).toMatch(/Traps already set: .*rebait[^\n]*\nAsk the customer: leave the traps in/);
    expect(exclusion.procedure.steps.join('\n')).not.toMatch(/remove every trap/i);
    // The combined service places traps: its follow-up is a trap check.
    const combinedFollow = await card({ serviceType: 'Rodent Exclusion & Trapping Service', serviceKey: 'rodent_exclusion', isFollowup: true });
    expect([combinedFollow.visit.visit, combinedFollow.lines]).toEqual([4, []]);
  });

  test('procedure.mixRates resolves unique catalog productId (with EPA disambiguation) and checks label verification and catalog band', async () => {
    const proto = {
      mosquito: {
        name: 'Mosquito Control Protocol',
        safety_rules: ['No spray above 15 mph wind.'],
        visits: [{
          visit: 1,
          month: 'Any',
          primary: 'Spray barrier',
          secondary: '',
          notes: '',
          mixRates: [
            { product: 'Adjourn SC', where: 'Shaded foliage', perGallon: { amount: 1.1, unit: 'fl oz' }, sprayers: ['flowzone_4_gal'], epa: '91234-243' },
            { product: 'Tekko Pro IGR', where: 'Same tank', perGallon: { amount: 1, unit: 'fl oz' }, sprayers: ['flowzone_4_gal'], epa: '53883-335' },
            { product: 'Demand CS', where: 'Over ceiling', perGallon: { amount: 1.5, unit: 'fl oz' }, sprayers: ['bg_1_gal'] },
            { product: 'Duplicate Item', where: 'Ambiguous', perGallon: { amount: 1, unit: 'fl oz' }, sprayers: ['bg_1_gal'] },
            { product: 'Tekko Pro IGR', where: 'Roach label rate', perGallon: { amount: 2, unit: 'fl oz' }, sprayers: ['bg_1_gal'], epa: '53883-335' },
            { product: 'Blank Epa Product', where: 'Needs exact EPA', perGallon: { amount: 1, unit: 'fl oz' }, sprayers: ['bg_1_gal'], epa: '99999-999' },
            { product: 'Antapex Mass', where: 'Compatible mass units', perGallon: { amount: 10, unit: 'g' }, sprayers: ['bg_1_gal'] },
            { product: 'Mismatched Unit Product', where: 'Mass vs volume', perGallon: { amount: 10, unit: 'g' }, sprayers: ['bg_1_gal'] },
          ],
          lineMeta: {
            'Apply growth regulator at 2 fl oz/gal': {
              scope: 'interior',
              treatmentApplied: true,
              catalogProductHints: ['Tekko Pro IGR'],
              labelRatePerGallon: { amount: 2, unit: 'fl_oz', use: 'cockroaches', epa: '53883-335', carrierGalPer1000: 1 },
            },
          },
        }],
      },
    };
    const catalog = [
      { id: 'cat-poly', name: 'Adjourn SC', label_verified_at: null, epa_reg_number: '91234-243' },
      { id: 'cat-tekko', name: 'Tekko Pro IGR', label_verified_at: '2026-08-01T00:00:00Z', default_rate: '1', default_unit: 'fl_oz/gal', epa_reg_number: '53883-335' },
      { id: 'cat-tekko-other', name: 'Tekko Pro IGR', label_verified_at: null, epa_reg_number: '99999-1' },
      { id: 'cat-demand', name: 'Demand CS', label_verified_at: '2026-08-01T00:00:00Z', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
      { id: 'cat-dup-1', name: 'Duplicate Item', label_verified_at: '2026-08-01T00:00:00Z' },
      { id: 'cat-dup-2', name: 'Duplicate Item', label_verified_at: '2026-08-01T00:00:00Z' },
      { id: 'cat-blank-epa', name: 'Blank Epa Product', label_verified_at: '2026-08-01T00:00:00Z', default_rate: '1', default_unit: 'fl_oz/gal' },
      { id: 'cat-antapex-mass', name: 'Antapex Mass', label_verified_at: '2026-08-01T00:00:00Z', default_rate: '0.35-1.05', default_unit: 'oz/gal' },
      { id: 'cat-mismatch-unit', name: 'Mismatched Unit Product', label_verified_at: '2026-08-01T00:00:00Z', default_rate: '0.5-1.0', default_unit: 'fl_oz/gal' },
    ];
    const out = await jobCard.resolveVisitProducts({
      facts: { isLawn: false, serviceType: 'Mosquito Treatment - IGR', scheduledDate: '2026-09-04' },
      protocols: proto,
      catalog,
      dbh: () => ({}),
    });
    expect(out.procedure.mixRates).toEqual([
      expect.objectContaining({ product: 'Adjourn SC', productId: 'cat-poly', labelWarning: 'Label rate not yet verified' }),
      expect.objectContaining({ product: 'Tekko Pro IGR', productId: 'cat-tekko' }),
      expect.objectContaining({ product: 'Demand CS', productId: 'cat-demand', labelWarning: 'Protocol dilution exceeds verified catalog label rate — confirm label before mixing.' }),
      expect.objectContaining({ product: 'Duplicate Item', productId: null }),
      expect.objectContaining({ product: 'Tekko Pro IGR', productId: 'cat-tekko' }),
      expect.objectContaining({ product: 'Blank Epa Product', productId: null }),
      expect.objectContaining({ product: 'Antapex Mass', productId: 'cat-antapex-mass' }),
      expect.objectContaining({ product: 'Mismatched Unit Product', productId: 'cat-mismatch-unit', labelWarning: 'Protocol and catalog rates use different units — verify against container label.' }),
    ]);
    expect(out.procedure.mixRates[1].labelWarning).toBeUndefined();
    expect(out.procedure.mixRates[4].labelWarning).toBeUndefined();
    expect(out.procedure.mixRates[6].labelWarning).toBeUndefined();

    // Assigned sprayer carrier-volume and area-cap warnings ride on each procedure's own rows:
    // shared products across primary + add-ons do not borrow each other's lineCarrier, 1,500 sq ft volumes normalize
    // to per 1,000 sq ft, and published "at most" area caps warn when the assigned rig exceeds them.
    const primaryProc = {
      mixRates: [{
        product: 'Tekko Pro IGR',
        productId: 'cat-tekko',
        perGallon: { amount: 2, unit: 'fl oz' },
        sprayVolume: '1 gal per 1,000 sq ft',
        limit: 'no more than 3 fl oz per 1,000 sq ft in one spray',
      }],
    };
    const addonMosquitoProc = {
      mixRates: [{
        product: 'Tekko Pro IGR',
        productId: 'cat-tekko',
        perGallon: { amount: 1, unit: 'fl oz' },
        sprayVolume: '1 gal per 1,500 sq ft',
      }, {
        product: 'LESCO Crosscheck Plus',
        productId: 'cat-cross',
        perGallon: { amount: 0.625, unit: 'fl oz' },
        limit: '1 fl oz per 1,000 sq ft at most',
      }],
    };
    jobCard._test.attachMixCalibrationWarnings(
      [
        { procedure: primaryProc, lines: out.lines },
        { procedure: addonMosquitoProc, lines: [] },
      ],
      { source: 'rig', systemName: 'FlowZone #2', carrierGalPer1000: 2 },
      { equipmentSystemId: 'sys-2' },
    );
    expect(primaryProc.mixRates[0].calibrationWarnings).toEqual([
      expect.stringContaining("The card's rate is for 1 gal per 1,000 sq ft"),
      expect.stringContaining('allows no more than 3 fl oz per 1,000 sq ft in one spray'),
    ]);
    expect(addonMosquitoProc.mixRates[0].calibrationWarnings).toEqual([
      expect.stringContaining("The card's rate is for 0.67 gal per 1,000 sq ft"),
    ]);
    expect(addonMosquitoProc.mixRates[1].calibrationWarnings).toEqual([
      expect.stringContaining('allows no more than 1 fl oz per 1,000 sq ft in one spray'),
    ]);

    // Database-precision 0.667 gal/1,000 matches 1 gal per 1,500 sq ft cleanly when FlowZone is compatible.
    const matchedFlowZone = {
      mixRates: [{
        product: 'Adjourn SC',
        sprayers: ['flowzone_4_gal'],
        perGallon: { amount: 1.1, unit: 'fl oz' },
        sprayVolume: '1 gal per 1,500 sq ft',
      }],
    };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: matchedFlowZone, lines: [] }],
      { source: 'rig', systemName: 'FlowZone #1', tankCapacityGal: 4, carrierGalPer1000: 0.667 },
      { equipmentSystemId: 'sys-fz' },
      [{ id: 'sys-fz', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: 4 }],
    );
    expect(matchedFlowZone.mixRates[0].calibrationWarnings).toBeUndefined();

    // Assigned truck rig skips FlowZone-only mosquito dosage check without falsely prohibiting Termidor 100-gal tank rows.
    const truckMismatch = {
      mixRates: [{
        product: 'Adjourn SC',
        sprayers: ['flowzone_4_gal'],
        perGallon: { amount: 1.1, unit: 'fl oz' },
        sprayVolume: '1 gal per 1,500 sq ft',
      }, {
        product: 'Termidor SC',
        sprayers: ['bg_1_gal', 'flowzone_4_gal'],
        perGallon: { amount: 0.8, unit: 'fl oz' },
        sprayVolume: '4 gal per 10 linear ft. 100 gal tank: 78 fl oz',
      }, {
        product: 'Explicitly Restricted Item',
        allowedSprayers: ['flowzone_4_gal'],
        perGallon: { amount: 1, unit: 'fl oz' },
      }],
    };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: truckMismatch, lines: [] }],
      { source: 'rig', systemName: 'Truck Rig #1', tankCapacityGal: 110, carrierGalPer1000: 2 },
      { equipmentSystemId: 'sys-truck' },
      [{ id: 'sys-truck', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: 110 }],
    );
    expect(truckMismatch.mixRates[0].calibrationWarnings).toBeUndefined();
    expect(truckMismatch.mixRates[1].calibrationWarnings).toBeUndefined();
    expect(truckMismatch.mixRates[2].calibrationWarnings).toEqual([
      'Truck Rig #1 is not allowed for Explicitly Restricted Item.',
    ]);

    // Catalog-matched mixRates rows join the spray check and carry their verdict back.
    const entries = [{ procedure: { mixRates: [{ product: 'Taurus SC', productId: 'cat-taurus' }] }, lines: [] }];
    const merged = jobCard._test.mergeSprayCheckProducts([], entries, [{ id: 'cat-taurus', name: 'Taurus SC' }]);
    expect(merged.map((p) => p.id)).toEqual(['cat-taurus']);
    jobCard._test.attachMixSprayVerdicts(entries, [{ productId: 'cat-taurus', verdict: 'hold', reason: 'Rain within 2 hours' }]);
    expect(entries[0].procedure.mixRates[0].sprayCheck).toEqual({ verdict: 'hold', reason: 'Rain within 2 hours' });

    // Assigned compatible sprayer with no usable calibration warns beside rows with sprayVolume or area limit.
    const uncalibratedRig = {
      mixRates: [{
        product: 'Tekko Pro IGR',
        sprayers: ['flowzone_4_gal'],
        perGallon: { amount: 2, unit: 'fl oz' },
        sprayVolume: '1 gal per 1,000 sq ft',
      }],
    };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: uncalibratedRig, lines: [] }],
      { source: 'protocol_default', reason: 'No carrier rate on file', carrierGalPer1000: 2 },
      { equipmentSystemId: 'sys-fz' },
      [{ id: 'sys-fz', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: 4 }],
    );
    expect(uncalibratedRig.mixRates[0].calibrationWarnings).toEqual([
      expect.stringContaining('No carrier rate on file'),
    ]);

    // Crossfire finished-gallon coverage falls back to line.raw ("makes 1 gallon for 1,000 sq ft"),
    // while minimum-volume floors ("at least 1 gal of mix per 1,000 sq ft") do not trigger mismatch warnings.
    const crossfireProc = {
      mixRates: [{
        product: 'MGK Crossfire Bed Bug Concentrate',
        productId: 'cat-crossfire',
        sprayers: ['bg_1_gal'],
        perGallon: { amount: 13, unit: 'fl oz' },
        sprayVolume: '13 fl oz plus 115 fl oz of water makes 1 gal',
      }, {
        product: 'Acelepryn Insecticide',
        productId: 'cat-ace',
        sprayers: ['bg_1_gal'],
        perGallon: { amount: 0.1, unit: 'fl oz' },
      }],
    };
    jobCard._test.attachMixCalibrationWarnings(
      [{
        procedure: crossfireProc,
        lines: [
          { product: { id: 'cat-crossfire' }, raw: 'Crossfire on mattress seams: 13 fl oz in 115 fl oz of water makes 1 gallon for 1,000 sq ft, damp not wet' },
          { product: { id: 'cat-ace' }, raw: 'Acelepryn: at least 1 gal of mix per 1,000 sq ft' },
        ],
      }],
      { source: 'rig', systemName: 'B&G #1', tankCapacityGal: 1, carrierGalPer1000: 2 },
      { equipmentSystemId: 'sys-bg' },
      [{ id: 'sys-bg', name: 'B&G #1', system_type: 'hand_pump', tank_capacity_gal: 1 }],
    );
    expect(crossfireProc.mixRates[0].calibrationWarnings).toEqual([
      expect.stringContaining("The card's rate is for 1 gal per 1,000 sq ft"),
    ]);
    expect(crossfireProc.mixRates[1].calibrationWarnings).toBeUndefined();

    // sprayServicesForProduct combines host lines and add-on mixRates (keeping add-on serviceKey) without duplicates.
    const combinedServices = jobCard._test.sprayServicesForProduct(
      { id: 'cat-cross' },
      [{ product: { id: 'cat-cross' }, source: null }],
      [
        { name: 'General Pest Control', serviceKey: 'pest_quarterly', procedure: { mixRates: [{ productId: 'cat-cross' }] } },
        { name: 'Custom Exterior Add-On', serviceKey: 'tree_shrub_care', procedure: { mixRates: [{ productId: 'cat-cross' }] } },
      ],
      { serviceType: 'General Pest Control', serviceKey: 'pest_quarterly', addons: [] },
    );
    expect(combinedServices).toEqual([
      { name: 'General Pest Control', serviceKey: 'pest_quarterly' },
      { name: 'Custom Exterior Add-On', serviceKey: 'tree_shrub_care' },
    ]);

    // Tree & Shrub fieldGuide.mixRates rows map short sprayer keys ('bg'/'flowzone'/'rig') and warn on Acelepryn
    // per-application limits and Distance IGR spray-volume mismatches, plus join spray-check verdicts.
    const fgEntry = {
      name: 'Tree & Shrub Care',
      serviceKey: 'tree_shrub_care',
      procedure: {
        fieldGuide: {
          mixRates: [{
            product: 'Acelepryn Insecticide',
            productId: 'cat-ace',
            sprayers: ['bg', 'flowzone', 'rig'],
            perGallon: { amount: 0.02, unit: 'fl oz', amountMax: 0.16 },
            limit: 'At 16 fl oz per 100 gal, at most 2.3 gal of mix per 1,000 sq ft (0.37 fl oz of product per 1,000 sq ft per spray).',
          }, {
            product: 'Distance IGR',
            productId: 'cat-dist',
            sprayers: ['bg', 'flowzone', 'rig'],
            perGallon: { amount: 0.06, unit: 'fl oz', amountMax: 0.08 },
            limit: '5 gal of mix per 1,000 sq ft (100 gal treats 20,000 sq ft).',
          }],
        },
      },
      lines: [],
    };
    jobCard._test.attachMixCalibrationWarnings(
      [fgEntry],
      { source: 'rig', systemName: 'Truck Rig #1', tankCapacityGal: 110, carrierGalPer1000: 3 },
      { equipmentSystemId: 'sys-truck' },
      [{ id: 'sys-truck', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: 110 }],
    );
    expect(fgEntry.procedure.fieldGuide.mixRates[0].calibrationWarnings).toEqual([
      expect.stringContaining('allows no more than 0.37 fl oz per 1,000 sq ft in one spray'),
    ]);
    expect(fgEntry.procedure.fieldGuide.mixRates[1].calibrationWarnings).toEqual([
      expect.stringContaining("The card's rate is for 5 gal per 1,000 sq ft"),
    ]);
    const fgProducts = jobCard._test.mergeSprayCheckProducts([], [fgEntry], [{ id: 'cat-ace', name: 'Acelepryn Insecticide' }]);
    expect(fgProducts.map((p) => p.id)).toEqual(['cat-ace']);
    jobCard._test.attachMixSprayVerdicts([fgEntry], [{ productId: 'cat-ace', verdict: 'caution', reason: 'Rain within 48 hours' }]);
    expect(fgEntry.procedure.fieldGuide.mixRates[0].sprayCheck).toEqual({ verdict: 'caution', reason: 'Rain within 48 hours' });

    // Decimal max/min volume bounds ("at most 4.5 gal", "at least 1.5 gal") parse complete decimals and warn only outside the bound.
    const floramiteRow = () => ({
      product: 'Floramite SC',
      sprayers: ['bg', 'flowzone', 'rig'],
      perGallon: { amount: 0.04, unit: 'fl oz', amountMax: 0.08 },
      limit: 'At most 2 sprays a year. At 8 fl oz per 100 gal, at most 4.5 gal of mix per 1,000 sq ft.',
    });
    const minRow = () => ({
      product: 'Acelepryn Insecticide',
      sprayers: ['bg', 'flowzone', 'rig'],
      perGallon: { amount: 0.02, unit: 'fl oz', amountMax: 0.16 },
      limit: 'Apply at least 1.5 gal of mix per 1,000 sq ft.',
    });
    const belowMax = { fieldGuide: { mixRates: [floramiteRow(), minRow()] } };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: belowMax, lines: [] }],
      { source: 'rig', systemName: 'Truck Rig #1', tankCapacityGal: 110, carrierGalPer1000: 4 },
      { equipmentSystemId: 'sys-truck' },
      [{ id: 'sys-truck', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: 110 }],
    );
    expect(belowMax.fieldGuide.mixRates[0].calibrationWarnings).toBeUndefined();
    expect(belowMax.fieldGuide.mixRates[1].calibrationWarnings).toBeUndefined();

    const aboveMax = { fieldGuide: { mixRates: [floramiteRow()] } };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: aboveMax, lines: [] }],
      { source: 'rig', systemName: 'Truck Rig #1', tankCapacityGal: 110, carrierGalPer1000: 5 },
      { equipmentSystemId: 'sys-truck' },
      [{ id: 'sys-truck', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: 110 }],
    );
    expect(aboveMax.fieldGuide.mixRates[0].calibrationWarnings).toEqual([
      'Truck Rig #1 sprays 5 gal per 1,000 sq ft, above the label maximum of 4.5 gal per 1,000 sq ft at 8 fl oz per 100 gal. Use a lower rate or less water per 1,000 sq ft',
    ]);

    // A lower fixed Floramite concentration (4 fl oz per 100 gal) does not trigger the 8 fl oz per 100 gal water cap at 5 gal/1,000 sq ft.
    const lowConcFloramite = { fieldGuide: { mixRates: [{ ...floramiteRow(), perGallon: { amount: 0.04, unit: 'fl oz' } }] } };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: lowConcFloramite, lines: [] }],
      { source: 'rig', systemName: 'Truck Rig #1', tankCapacityGal: 110, carrierGalPer1000: 5 },
      { equipmentSystemId: 'sys-truck' },
      [{ id: 'sys-truck', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: 110 }],
    );
    expect(lowConcFloramite.fieldGuide.mixRates[0].calibrationWarnings).toBeUndefined();

    const belowMin = { fieldGuide: { mixRates: [minRow()] } };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: belowMin, lines: [] }],
      { source: 'rig', systemName: 'B&G #1', tankCapacityGal: 1, carrierGalPer1000: 1 },
      { equipmentSystemId: 'sys-bg' },
      [{ id: 'sys-bg', name: 'B&G #1', system_type: 'hand_pump', tank_capacity_gal: 1 }],
    );
    expect(belowMin.fieldGuide.mixRates[0].calibrationWarnings).toEqual([
      expect.stringContaining('below the label minimum of 1.5 gal per 1,000 sq ft'),
    ]);

    // System-only rig assignment filters out another technician's calibration and treats an empty match as uncalibrated.
    const otherTechCals = [
      { id: 'cal-other', equipment_system_id: 'sys-fz', technician_id: 'tech-b', system_name: 'FlowZone #1', carrier_gal_per_1000: 1, tank_capacity_gal: 4 },
    ];
    const tankForTechA = jobCard._test.procedureCalibrationTank(otherTechCals, { equipmentSystemId: 'sys-fz', calibrationId: null }, 'tech-a');
    expect(tankForTechA.source).toBeNull();
    const scopedProc = { mixRates: [{ product: 'Tekko Pro IGR', sprayers: ['flowzone_4_gal'], perGallon: { amount: 2, unit: 'fl oz' }, sprayVolume: '1 gal per 1,000 sq ft' }] };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: scopedProc, lines: [] }],
      tankForTechA,
      { equipmentSystemId: 'sys-fz', calibrationId: null },
      [{ id: 'sys-fz', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: 4 }],
    );
    expect(scopedProc.mixRates[0].calibrationWarnings).toEqual([
      expect.stringContaining('No carrier rate on file'),
    ]);
    // Shared calibration and the assigned technician's own calibration are still used.
    const sharedCal = [{ id: 'cal-shared', equipment_system_id: 'sys-fz', technician_id: null, system_name: 'FlowZone #1', carrier_gal_per_1000: 1, tank_capacity_gal: 4 }];
    expect(jobCard._test.procedureCalibrationTank(sharedCal, { equipmentSystemId: 'sys-fz', calibrationId: null }, 'tech-a')).toMatchObject({ source: 'rig', carrierGalPer1000: 1 });
    expect(jobCard._test.procedureCalibrationTank(otherTechCals, { equipmentSystemId: 'sys-fz', calibrationId: null }, 'tech-b')).toMatchObject({ source: 'rig', carrierGalPer1000: 1 });

    // Approximate spray volumes ("about 1.5 gal per 1,000 sq ft") stay distinct from exact requirements:
    // 1.55 gal/1,000 under Crosscheck's 1 fl oz cap stays clean while 2.0 gal/1,000 triggers the explicit area cap.
    const crosscheckRow = () => ({
      product: 'LESCO Crosscheck Plus',
      sprayers: ['bg_1_gal', 'flowzone_4_gal'],
      perGallon: { amount: 0.625, unit: 'fl oz' },
      sprayVolume: 'about 1.5 gal per 1,000 sq ft',
      limit: '1 fl oz per 1,000 sq ft at most; 7 days between applications',
    });
    const approxOk = { mixRates: [crosscheckRow()] };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: approxOk, lines: [] }],
      { source: 'rig', systemName: 'FlowZone #1', tankCapacityGal: 4, carrierGalPer1000: 1.55 },
      { equipmentSystemId: 'sys-fz' },
      [{ id: 'sys-fz', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: 4 }],
    );
    expect(approxOk.mixRates[0].calibrationWarnings).toBeUndefined();

    const approxOverCap = { mixRates: [crosscheckRow()] };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: approxOverCap, lines: [] }],
      { source: 'rig', systemName: 'FlowZone #1', tankCapacityGal: 4, carrierGalPer1000: 2 },
      { equipmentSystemId: 'sys-fz' },
      [{ id: 'sys-fz', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: 4 }],
    );
    expect(approxOverCap.mixRates[0].calibrationWarnings).toEqual([
      expect.stringContaining('allows no more than 1 fl oz per 1,000 sq ft in one spray'),
    ]);

    // Per-acre carrier minimums (DiPel: "At least 50 gal of mix per acre" ≈ 1.148 gal/1,000 sq ft) warn below and pass above.
    const dipelRow = () => ({
      product: 'DiPel PRO DF',
      dose: '0.2 to 0.7 oz per 1,000 sq ft',
      limit: 'Measure by area, not by gallons sprayed. At least 50 gal of mix per acre.',
    });
    const dipelLow = { fieldGuide: { mixRates: [dipelRow()] } };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: dipelLow, lines: [] }],
      { source: 'rig', systemName: 'Truck Rig #1', tankCapacityGal: 110, carrierGalPer1000: 1 },
      { equipmentSystemId: 'sys-truck' },
      [{ id: 'sys-truck', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: 110 }],
    );
    expect(dipelLow.fieldGuide.mixRates[0].calibrationWarnings).toEqual([
      expect.stringContaining('below the label minimum of 1.15 gal per 1,000 sq ft'),
    ]);
    const dipelOk = { fieldGuide: { mixRates: [dipelRow()] } };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: dipelOk, lines: [] }],
      { source: 'rig', systemName: 'Truck Rig #1', tankCapacityGal: 110, carrierGalPer1000: 1.5 },
      { equipmentSystemId: 'sys-truck' },
      [{ id: 'sys-truck', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: 110 }],
    );
    expect(dipelOk.fieldGuide.mixRates[0].calibrationWarnings).toBeUndefined();

    // Reciprocal coverage limits (Bora-Care: "up to 400 sq ft per gal" => at least 2.5 gal per 1,000 sq ft)
    // warn below 2.5 gal/1,000 sq ft and pass at or above 2.5 gal/1,000 sq ft.
    const boraCareRow = () => ({
      product: 'Bora-Care',
      sprayers: ['bg_1_gal', 'flowzone_4_gal'],
      perGallon: { amount: 64, unit: 'fl oz' },
      sprayVolume: '1 part Bora-Care to 1 part water; up to 400 sq ft per gal',
    });
    const boraLow = { mixRates: [boraCareRow()] };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: boraLow, lines: [] }],
      { source: 'rig', systemName: 'FlowZone #1', tankCapacityGal: 4, carrierGalPer1000: 2 },
      { equipmentSystemId: 'sys-fz' },
      [{ id: 'sys-fz', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: 4 }],
    );
    expect(boraLow.mixRates[0].calibrationWarnings).toEqual([
      expect.stringContaining('below the label minimum of 2.5 gal per 1,000 sq ft'),
    ]);
    const boraOk = { mixRates: [boraCareRow()] };
    jobCard._test.attachMixCalibrationWarnings(
      [{ procedure: boraOk, lines: [] }],
      { source: 'rig', systemName: 'FlowZone #1', tankCapacityGal: 4, carrierGalPer1000: 2.5 },
      { equipmentSystemId: 'sys-fz' },
      [{ id: 'sys-fz', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: 4 }],
    );
    expect(boraOk.mixRates[0].calibrationWarnings).toBeUndefined();
  });

  test('buildJobCard and mixForProduct both ignore another technician calibration on a system-only assignment and carry field-guide label warnings into product details', async () => {
    const dbFor = (tables) => {
      const dbh = (t) => {
        const table = String(t).split(' as ')[0];
        const chain = {};
        for (const m of ['join', 'leftJoin', 'where', 'andWhere', 'orWhere', 'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'whereNot', 'whereRaw', 'select', 'orderByRaw', 'orderBy', 'limit', 'modify']) chain[m] = () => chain;
        chain.first = () => Object.assign(Promise.resolve((tables[table] || [])[0] ?? null), { catch: async () => (tables[table] || [])[0] ?? null });
        chain.catch = (fn) => Promise.resolve(tables[table] || []).catch(fn);
        chain.then = (res, rej) => Promise.resolve(tables[table] || []).then(res, rej);
        return chain;
      };
      dbh.raw = (sql) => sql;
      return dbh;
    };
    const otherCal = [{ id: 'cal-b', equipment_system_id: 'sys-1', technician_id: 'tech-b', system_type: 'tank', system_name: 'Truck Rig #1', carrier_gal_per_1000: 2, tank_capacity_gal: '110.00' }];
    const systems = [{ id: 'sys-1', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: '110.00' }];
    const oil = { id: 'oil', name: 'TriTek Spray Oil Emulsion (OMRI)', epa_reg_number: '48813-1', default_rate: '0.5-1.0', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const dbh = dbFor({
      scheduled_services: [{ id: 'svc1', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-01-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', assigned_equipment_system_id: 'sys-1', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [oil],
      product_aliases: [],
      equipment_calibrations: otherCal,
      equipment_systems: systems,
      scheduled_service_addons: [],
    });
    const card = await jobCard.buildJobCard('svc1', { dbh, deps: { getRecentCalls: async () => [], getHourly: async () => null }, now: new Date('2028-01-10T15:00:00Z') });
    expect(card.tank.source).toBeNull();
    expect(card.protocol.procedure.fieldGuide.products.tritek.mixWarning).toContain('Protocol dilution exceeds verified catalog label rate');
    const calc = await jobCard.mixForProduct('oil', 4, { serviceId: 'svc1', dbh, deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
    expect(calc.tank.source).toBeNull();

    // A wrong-EPA verified product never clears the field-guide detail warning when mixRates could not match its registration.
    const wrongEpaOil = { id: 'oil-wrong', name: 'TriTek Spray Oil Emulsion (OMRI)', epa_reg_number: '99999-1', default_rate: '1.28-2.56', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const wrongEpaDb = dbFor({
      scheduled_services: [{ id: 'svc2', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-01-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [wrongEpaOil],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const wrongCard = await jobCard.buildJobCard('svc2', { dbh: wrongEpaDb, deps: { getRecentCalls: async () => [], getHourly: async () => null }, now: new Date('2028-01-10T15:00:00Z') });
    expect(wrongCard.protocol.procedure.fieldGuide.mixRates.find((r) => r.product === 'TriTek 1%').productId).toBeNull();
    expect(wrongCard.protocol.procedure.fieldGuide.products.tritek.mixWarning).toContain('Label rate not yet verified');

    // A lawn plan whose carrierSource is 'rig' does not restore another technician's rejected calibration as a protocol default.
    const lawnDb = dbFor({
      scheduled_services: [{ id: 'svc3', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-05-10', service_type: 'Lawn Care', service_category: 'lawn_care', assigned_equipment_system_id: 'sys-1', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [{ id: 'p1', name: 'Celsius WG', default_rate_per_1000: 0.1, rate_unit: 'oz', label_verified_at: '2027-12-01', active: true }],
      product_aliases: [],
      equipment_calibrations: otherCal,
      equipment_systems: systems,
      scheduled_service_addons: [],
    });
    const mockPlan = { propertyGate: { blocks: [] }, protocol: { structured: { window: { defaultCarrierGalPer1000: 1.5 } } }, mixCalculator: { carrierGalPer1000: 2, carrierSource: 'rig', items: [], conditionalOptions: [] } };
    const lawnCard = await jobCard.buildJobCard('svc3', { dbh: lawnDb, deps: { buildPlan: jest.fn().mockResolvedValue(mockPlan), getRecentCalls: async () => [], getHourly: async () => null }, now: new Date('2028-05-10T15:00:00Z') });
    expect(lawnCard.tank).toMatchObject({ source: 'protocol_default', carrierGalPer1000: 1.5 });
    const lawnCalc = await jobCard.mixForProduct('p1', 100, { serviceId: 'svc3', dbh: lawnDb, deps: { buildPlan: jest.fn().mockResolvedValue(mockPlan) }, now: new Date('2028-05-10T15:00:00Z') });
    expect(lawnCalc.tank).toMatchObject({ source: 'protocol_default', carrierGalPer1000: 1.5 });

    // On shrubs a product rated per 1,000 sq ft is mixed at 4 gal per 1,000 sq ft, picked backpack or not: at the backpack's own 2 gal
    // lawn estimate every gallon would carry twice as much (2 fl oz / 4 = 0.5 fl oz a gallon, 2 fl oz in 4 gal).
    const shrubDbFor = (assigned, service_type = 'Tree & Shrub Care') => dbFor({
      scheduled_services: [{ ...assigned, id: 'svc8', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-01-10', service_type, service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [{ id: 'fung', name: 'Sample Fungicide', category: 'fungicide', default_rate_per_1000: 2, rate_unit: 'fl_oz', label_verified_at: '2027-12-01', active: true }],
      product_aliases: [],
      equipment_calibrations: [{ id: 'cal-t2', equipment_system_id: 'sys-t2', system_type: 'tank', system_name: 'Tank #2', carrier_gal_per_1000: 4, calibration_status: 'owner_estimate', tank_capacity_gal: '110.00' },
        ...[1, 2].map((n) => ({ id: `cal-fz${n}`, equipment_system_id: `sys-fz${n}`, system_type: 'backpack', system_name: `FlowZone #${n}`, carrier_gal_per_1000: 2, calibration_status: 'owner_estimate', tank_capacity_gal: '4.00' }))],
      equipment_systems: [{ id: 'sys-fz2', name: 'FlowZone #2', system_type: 'backpack', tank_capacity_gal: '4.00' }],
      scheduled_service_addons: [],
    });
    const pinned = { assigned_equipment_system_id: 'sys-fz2', assigned_calibration_id: 'cal-fz2' };
    const pickIt = { equipmentSystemId: 'sys-fz2' };
    for (const [assigned, pick, name] of [[{}, {}], [{}, pickIt], [pinned, {}], [pinned, pickIt], [{}, {}, 'Palm Fertilization'], [{}, pickIt, 'Palm Fertilization']]) {
      const shrubMix = await jobCard.mixForProduct('fung', 4, { serviceId: 'svc8', ...pick, dbh: shrubDbFor(assigned, name), deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
      expect(shrubMix).toMatchObject({ amount: 2, gallons: 4, coversSqft: 1000 });
      expect(shrubMix.tank).toMatchObject({ systemName: 'FlowZone #2', carrierGalPer1000: 4, tankCapacityGal: 4 });
    }

    // The tank calculator also checks minimum and maximum spray-volume bounds against the picked or assigned rig.
    const ace = { id: 'ace', name: 'Acelepryn Insecticide', epa_reg_number: '100-1489', default_rate: '0.02-0.16', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const lowRig = [{ id: 'cal-low', equipment_system_id: 'sys-low', technician_id: 'tech-a', system_type: 'backpack', system_name: 'FlowZone #2', carrier_gal_per_1000: 0.5, tank_capacity_gal: '4.00' }];
    const aceProtocols = { tree_shrub: { visits: [{ visit: 3, month: 'Mar', primary: 'Acelepryn Insecticide: 2-16 fl oz/100 gal; at least 1 gal of mix per 1,000 sq ft; no more than 0.37 fl oz per 1,000 sq ft in one spray' }] } };
    const aceDb = dbFor({
      scheduled_services: [{ id: 'svc4', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', assigned_equipment_system_id: 'sys-low', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      products_catalog: [ace],
      product_aliases: [],
      equipment_calibrations: lowRig,
      equipment_systems: [{ id: 'sys-low', name: 'FlowZone #2', system_type: 'backpack', tank_capacity_gal: '4.00' }],
      scheduled_service_addons: [],
    });
    const aceCalc = await jobCard.mixForProduct('ace', 4, { serviceId: 'svc4', dbh: aceDb, deps: { buildPlan: jest.fn(), protocols: aceProtocols }, now: new Date('2028-03-10T15:00:00Z') });
    expect(aceCalc.warnings.join(' ')).toContain('below the label minimum of 1 gal per 1,000 sq ft');

    // Structured mixRates spray limits (e.g. Bora-Care's "up to 400 sq ft per gal" = 2.5 gal/1,000 minimum) also warn in the tank calculator.
    const bora = { id: 'bora', name: 'Bora-Care', epa_reg_number: '64405-1', default_rate: '64', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const boraRig = [{ id: 'cal-bora', equipment_system_id: 'sys-bora', technician_id: 'tech-a', system_type: 'backpack', system_name: 'FlowZone #1', carrier_gal_per_1000: 2, tank_capacity_gal: '4.00' }];
    const boraDb = dbFor({
      scheduled_services: [{ id: 'svc5', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Bora-Care Wood Treatment', service_category: 'termite', assigned_equipment_system_id: 'sys-bora', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      products_catalog: [bora],
      product_aliases: [],
      equipment_calibrations: boraRig,
      equipment_systems: [{ id: 'sys-bora', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: '4.00' }],
      scheduled_service_addons: [],
    });
    const boraCalc = await jobCard.mixForProduct('bora', 4, { serviceId: 'svc5', dbh: boraDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(boraCalc.warnings.join(' ')).toContain('below the label minimum of 2.5 gal per 1,000 sq ft');

    // A product identified only by mixRates (Taurus SC on pest perimeter visit) keeps its protocol dose (0.4 fl oz/gal) instead of the broader catalog range.
    const taurus = { id: 'taurus', name: 'Taurus SC', epa_reg_number: '53883-279', default_rate: '0.4-0.8', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const pestDb = dbFor({
      scheduled_services: [{ id: 'svc6', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly', first_name: 'A', last_name: 'B' }],
      products_catalog: [taurus],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const taurusCalc = await jobCard.mixForProduct('taurus', 4, { serviceId: 'svc6', dbh: pestDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(taurusCalc).toMatchObject({ rateSource: 'protocol', amount: 3.2, amountMax: null, unit: 'fl_oz' });
    expect(taurusCalc.warnings.join(' ')).toContain('2 qt per 160 linear ft');

    // Navigator takes its place on the visit once it is in stock (owner 2027-01-01), at the same dose.
    const navigator = { ...taurus, id: 'navigator', name: 'Navigator SC', epa_reg_number: '93182-23', inventory_on_hand: 78, inventory_unit: 'fl_oz' };
    const pestFacts = { serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly', serviceCategory: 'pest_control', scheduledDate: '2028-03-10' };
    const foundation = (stock) => jobCard.resolveVisitLines({ facts: pestFacts, protocols: require('../config/protocols.json'), catalog: [taurus, { ...navigator, inventory_on_hand: stock }], dbh: pestDb, deps: {} })
      .then(({ procedure }) => procedure.mixRates.filter(({ productId }) => productId).map(({ productId, perGallon }) => [productId, perGallon.amount]));
    expect(await foundation(78)).toEqual([['navigator', 0.8]]);
    expect(await foundation(0)).toEqual([['taurus', 0.8]]);

    // Multi-use products keep spray-volume limits scoped to each use: DiPel's shrub-and-bed 50 gal/acre minimum does not warn on its foliar tree dilution,
    // and TriStar's three labeled uses render separately so only Whitefly/soft scale enforces the 3.5 gal/1,000 max.
    const dipel = { id: 'dipel', name: 'DiPel PRO DF', epa_reg_number: '73049-39', default_rate: '0.08-0.16', default_unit: 'oz/gal', label_verified_at: '2027-12-01', active: true };
    const tristar = { id: 'tristar', name: 'TriStar 8.5 SL', epa_reg_number: '8033-106-1001', default_rate: '0.04-0.165', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const tsRigLow = [{ id: 'cal-ts-low', equipment_system_id: 'sys-ts', technician_id: 'tech-a', system_type: 'tank', system_name: 'Truck Rig #1', carrier_gal_per_1000: 1, tank_capacity_gal: '110.00' }];
    const tsRigHigh = [{ id: 'cal-ts-high', equipment_system_id: 'sys-ts', technician_id: 'tech-a', system_type: 'tank', system_name: 'Truck Rig #1', carrier_gal_per_1000: 4, tank_capacity_gal: '110.00' }];
    const dipelDb = dbFor({
      scheduled_services: [{ id: 'svc7', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', assigned_equipment_system_id: 'sys-ts', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      products_catalog: [dipel],
      product_aliases: [],
      equipment_calibrations: tsRigLow,
      equipment_systems: [{ id: 'sys-ts', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: '110.00' }],
      scheduled_service_addons: [],
    });
    const dipelCalc = await jobCard.mixForProduct('dipel', 100, { serviceId: 'svc7', dbh: dipelDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(dipelCalc.warnings.join(' ')).not.toContain('below the label minimum');
    expect(dipelCalc.warnings).toEqual(expect.arrayContaining([
      'Tank amount is for: Ornamental and shade trees',
      expect.stringContaining('Shrubs, flowers and bedding plants: 0.2 to 0.7 oz of product per 1,000 sq ft treated'),
    ]));

    // Zylam (mixed foliar tank + soil-drench direct dose) identifies the foliar tank use and preserves the soil-drench instruction.
    const zylam = { id: 'zylam', name: 'Zylam Liquid', epa_reg_number: '2217-937', default_rate: '0.0725-0.16', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const zylamDb = dbFor({
      scheduled_services: [{ id: 'svc9', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-12-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      products_catalog: [zylam],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const zylamCalc = await jobCard.mixForProduct('zylam', 4, { serviceId: 'svc9', dbh: zylamDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-12-10T15:00:00Z') });
    expect(zylamCalc.warnings).toEqual(expect.arrayContaining([
      'Tank amount is for: Foliar spray, ornamentals',
      expect.stringContaining('Soil drench, shrubs and sagos: 0.18 to 0.4 fl oz per foot of height'),
    ]));

    // Termite trench Taurus SC honors the 100-gal label-table amount (78 fl oz, not 80) and is the product the job opens on.
    const termiteTaurusDb = dbFor({
      scheduled_services: [{ id: 'svc10', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Termite Liquid Trench & Rod', service_category: 'termite', first_name: 'A', last_name: 'B' }],
      products_catalog: [taurus],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const taurus100 = await jobCard.mixForProduct('taurus', 100, { serviceId: 'svc10', dbh: termiteTaurusDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(taurus100).toMatchObject({ rateSource: 'protocol', amount: 78, amountMax: null, unit: 'fl_oz', basis: 'tank_table', tankTableOverride: true, ratePerGallon: null, context: { conditional: false } });
    expect(taurus100.warnings.join(' ')).not.toContain('only when the work order names');
    expect(taurus100.warnings.join(' ')).toContain('Label tank table: 78 fl oz for a 100 gal tank');
    const taurus4 = await jobCard.mixForProduct('taurus', 4, { serviceId: 'svc10', dbh: termiteTaurusDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(taurus4).toMatchObject({ amount: 3.2, amountMax: null, unit: 'fl_oz', basis: 'per_gallon', ratePerGallon: { lo: 0.8, hi: 0.8, unit: 'fl_oz' } });
    // The 100-gal exception applies only at 100 gal; 110 gal uses the 0.8 fl oz/gal rate (88 fl oz).
    const taurus110 = await jobCard.mixForProduct('taurus', 110, { serviceId: 'svc10', dbh: termiteTaurusDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(taurus110).toMatchObject({ amount: 88, amountMax: null, unit: 'fl_oz', basis: 'per_gallon', ratePerGallon: { lo: 0.8, hi: 0.8, unit: 'fl_oz' } });

    // March DiPel uses the structured dry-ounce rate (0.08-0.16 oz/gal) even when catalog lacks a per-gallon rate, never prose teaspoons.
    const dipelNoCatRate = { ...dipel, default_rate: null, default_unit: null };
    const dipelNoRateDb = dbFor({
      scheduled_services: [{ id: 'svc11', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      products_catalog: [dipelNoCatRate],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const dipelStructured = await jobCard.mixForProduct('dipel', 100, { serviceId: 'svc11', dbh: dipelNoRateDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(dipelStructured).toMatchObject({ amount: 8, amountMax: 16, unit: 'oz' });

    // Direct-dose-only products (Merit 2F soil drench) skip tank math, hide unrelated catalog area rates, and surface the direct dose in warnings.
    const merit = { id: 'merit', name: 'Merit 2F', epa_reg_number: '432-1312', default_rate: '0.1', default_unit: 'fl_oz/gal', default_rate_per_1000: 0.14, rate_unit: 'fl_oz', label_verified_at: '2027-12-01', active: true };
    const meritDb = dbFor({
      scheduled_services: [{ id: 'svc12', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-01-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      products_catalog: [merit],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const meritCalc = await jobCard.mixForProduct('merit', 4, { serviceId: 'svc12', dbh: meritDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
    expect(meritCalc.amount).toBeNull();
    expect(meritCalc.ratePer1000).toBeNull();
    expect(meritCalc.ratePerGallon).toBeNull();
    expect(meritCalc.reason).toBe('Dose by plant size — follow the protocol dose below; no tank amount');
    expect(meritCalc.warnings.join(' ')).toContain('Soil drench, FlowZone soil injector: 0.1 to 0.2 fl oz per inch of trunk diameter');
    expect(meritCalc.warnings.join(' ')).toContain('Trees 15 inches across or more have separate borer directions on the label.');

    // Unassigned visits (no visit technician) use only shared calibrations for appointment-assigned rigs, even when a technician opens the calculator.
    const unassignedDb = dbFor({
      scheduled_services: [{ id: 'svc13', customer_id: 'c1', technician_id: null, scheduled_date: '2028-01-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', assigned_equipment_system_id: 'sys-1', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      products_catalog: [oil],
      product_aliases: [],
      equipment_calibrations: otherCal,
      equipment_systems: systems,
      scheduled_service_addons: [],
    });
    const unassignedCalc = await jobCard.mixForProduct('oil', 4, { serviceId: 'svc13', technicianId: 'tech-b', dbh: unassignedDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
    expect(unassignedCalc.tank.source).toBeNull();

    // Tank-table overrides apply only when the protocol rate governs (if catalog ceiling rejects 0.8 fl oz, 100 gal falls back to catalog band, never 78 fl oz)
    // and the mismatch warning rides beside the fallback amount.
    const cappedTaurus = { ...taurus, default_rate: '0.2-0.5', default_unit: 'fl_oz/gal' };
    const cappedTaurusDb = dbFor({
      scheduled_services: [{ id: 'svc14', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Termite Liquid Trench & Rod', service_category: 'termite', first_name: 'A', last_name: 'B' }],
      products_catalog: [cappedTaurus],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const capped100 = await jobCard.mixForProduct('taurus', 100, { serviceId: 'svc14', dbh: cappedTaurusDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(capped100).toMatchObject({ rateSource: 'catalog', amount: 20, amountMax: 50, unit: 'fl_oz' });
    expect(capped100.warnings).toContain('Protocol dilution exceeds verified catalog label rate — confirm label before mixing.');
    expect(capped100.warnings.join(' ')).toContain('4 gal per 10 linear ft for each foot of depth');
    expect(capped100.warnings.join(' ')).not.toContain('78 fl oz');

    // February TriTek 1% and 1.5% share placement text and EPA; each keeps its distinct condition label, original restrictions, and conditional warning.
    const febOil = { id: 'oil', name: 'TriTek Spray Oil Emulsion (OMRI)', epa_reg_number: '48813-1', default_rate: '1.28-2.56', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const febOilDb = dbFor({
      scheduled_services: [{ id: 'svc15', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-02-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      products_catalog: [febOil],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const febOilCalc = await jobCard.mixForProduct('oil', 4, { serviceId: 'svc15', dbh: febOilDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-02-10T15:00:00Z') });
    expect(febOilCalc.serviceAmounts.map((r) => r.service)).toEqual([
      'Tree & Shrub Care — TriTek 1% · If you find: Live scale crawlers, nymphs or mites',
      'Tree & Shrub Care — TriTek 1.5% · If you find: Heavy scale or mites',
    ]);
    expect(febOilCalc.warnings.join(' ')).toContain('Heavy scale or mites');
    expect(febOilCalc.warnings.join(' ')).toContain('under 90°F');

    // Compatible cross-unit rates (10 g/gal protocol vs 0.35-1.05 oz/gal catalog) keep the protocol's 10 g/gal dose in the calculator
    // and carry single-use placement and limits (including Antapex's Pharaoh-ant exclusion).
    const antapexOz = { id: 'antapex-oz', name: 'Atticus Antapex WSG', epa_reg_number: '91234-401', default_rate: '0.35-1.05', default_unit: 'oz/gal', label_verified_at: '2027-12-01', active: true };
    const antapexDb = dbFor({
      scheduled_services: [{ id: 'svc16', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly', first_name: 'A', last_name: 'B' }],
      products_catalog: [antapexOz],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const antapexCalc = await jobCard.mixForProduct('antapex-oz', 4, { serviceId: 'svc16', dbh: antapexDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(antapexCalc).toMatchObject({ rateSource: 'protocol', amount: 40, amountMax: null, unit: 'g' });
    expect(antapexCalc.warnings.join(' ')).toContain('Not for Pharaoh ants');

    // Selecting an uncalibrated sprayer for Bora-Care warns that its minimum spray volume could not be checked.
    const uncalBoraDb = dbFor({
      scheduled_services: [{ id: 'svc17', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Bora-Care Wood Treatment', service_category: 'termite', first_name: 'A', last_name: 'B' }],
      products_catalog: [bora],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [{ id: 'sys-bora', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: '4.00' }],
      scheduled_service_addons: [],
    });
    const uncalBoraCalc = await jobCard.mixForProduct('bora', 4, { serviceId: 'svc17', equipmentSystemId: 'sys-bora', dbh: uncalBoraDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(uncalBoraCalc.amount).toBe(256);
    expect(uncalBoraCalc.warnings.join(' ')).toContain('verify FlowZone #1 output against this product\'s spray volume or area limit.');

    // Unresolved Copper rows (labelRateMissing) never fuzzy-match a catalog fungicide on the card or calculator.
    const copperFungicide = { id: 'cu', name: 'Southern Ag Copper Fungicide', epa_reg_number: '829-123', default_rate: '1', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const copperDb = dbFor({
      scheduled_services: [{ id: 'svc18', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-06-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [copperFungicide],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const copperCard = await jobCard.buildJobCard('svc18', { dbh: copperDb, deps: { getRecentCalls: async () => [], getHourly: async () => null }, now: new Date('2028-06-10T15:00:00Z') });
    const copperRow = (copperCard.protocol.procedure.fieldGuide?.mixRates || []).find((r) => r.product === 'Copper');
    expect(copperRow).toBeDefined();
    expect(copperRow.productId).toBeNull();
    expect(copperRow.sprayCheck).toBeUndefined();
    const copperCalc = await jobCard.mixForProduct('cu', 4, { serviceId: 'svc18', dbh: copperDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-06-10T15:00:00Z') });
    expect(copperCalc).toMatchObject({ rateSource: 'catalog', context: { line: null } });

    // Direct dosing is evaluated per booked service: a direct-dose primary does not suppress an add-on's tank spray amount (and vice versa).
    const mixedProtocols = {
      tree_shrub: {
        name: 'Tree & Shrub Care',
        visits: [{
          visit: 1,
          month: 'Jan',
          primary: 'Merit 2F soil drench',
          mixRates: [{ product: 'Merit 2F', where: 'Soil drench', dose: '0.1 to 0.2 fl oz per inch', epa: '432-1312' }],
        }],
      },
      pest: {
        name: 'Pest Control',
        visits: [{
          visit: 1,
          month: 'Any',
          primary: 'Merit 2F foliar spray',
          mixRates: [{ product: 'Merit 2F', where: 'Foliar spray', perGallon: { amount: 0.1, unit: 'fl oz' }, epa: '432-1312' }],
        }],
      },
    };
    const directFirstDb = dbFor({
      scheduled_services: [{ id: 'svc19', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-01-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      products_catalog: [merit],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [{ service_name: 'Quarterly Pest Control', category: 'pest_control', service_key: 'pest_general_quarterly' }],
    });
    const directFirstCalc = await jobCard.mixForProduct('merit', 4, { serviceId: 'svc19', dbh: directFirstDb, deps: { buildPlan: jest.fn(), protocols: mixedProtocols }, now: new Date('2028-01-10T15:00:00Z') });
    expect(directFirstCalc.serviceAmounts).toEqual([
      expect.objectContaining({ service: 'Tree & Shrub Care', amount: null, fromCard: false }),
      expect.objectContaining({ service: 'Quarterly Pest Control', amount: 0.4, fromCard: true }),
    ]);
    expect(directFirstCalc.warnings.join(' ')).toContain('Tree & Shrub Care: Soil drench: 0.1 to 0.2 fl oz per inch');

    // Home + vehicle cockroach visits share Tekko Pro's rate and carrier; both services keep their own placement/limit warnings beside the shared amount.
    const tekko = { id: 'tekko', name: 'Tekko Pro IGR', epa_reg_number: '53883-335', default_rate: '1', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const sharedRoachDb = dbFor({
      scheduled_services: [{ id: 'svc20', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'German Cockroach Cleanout', service_category: 'pest_control', service_key: 'cockroach_initial', first_name: 'A', last_name: 'B' }],
      products_catalog: [tekko],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [{ service_name: 'Vehicle Cockroach Cleanout', category: 'pest_control', service_key: 'cockroach_vehicle_initial' }],
    });
    const sharedRoachCalc = await jobCard.mixForProduct('tekko', 1, { serviceId: 'svc20', dbh: sharedRoachDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(sharedRoachCalc.amount).toBe(2);
    expect(sharedRoachCalc.warnings.join(' ')).toContain('German Cockroach Cleanout: Protocol use: Out of Gentrol? Use Tekko — Inside: cracks, crevices and spots');
    expect(sharedRoachCalc.warnings.join(' ')).toContain('Vehicle Cockroach Cleanout: Protocol use: Vehicle: cracks and spots, light application — Do not wet carpet; keep off electrical parts');

    // March Mainspring preserves the field guide's visit-specific condition ("If you find: Whitefly") alongside its broader foliar line.
    const mainspring = { id: 'ms', name: 'Mainspring GNL', epa_reg_number: '100-1543', default_rate: '0.02-0.08', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const mainspringDb = dbFor({
      scheduled_services: [{ id: 'svc22', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      products_catalog: [mainspring],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const mainspringCalc = await jobCard.mixForProduct('ms', 100, { serviceId: 'svc22', dbh: mainspringDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(mainspringCalc).toMatchObject({ amount: 4, amountMax: 8, unit: 'fl_oz' });
    expect(mainspringCalc.warnings.join(' ')).toContain('If you find: Whitefly');

    // Dispatch readiness uses required mixRates-only products for both weather and stock checks (while keeping optional mix rows out of stock holds).
    const windyEmptyTaurus = { ...taurus, max_wind_mph: 10, inventory_on_hand: 0, inventory_unit: 'fl_oz' };
    const readinessHourly = [15, 16, 17, 18].map((h) => ({ startTime: `2028-03-10T${h}:00:00Z`, temperatureF: 75, windMph: 18, rainChance: 0 }));
    const readinessDb = dbFor({
      scheduled_services: [{ id: 'svc21', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly', latitude: 27.33, longitude: -82.53, first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [windyEmptyTaurus],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const readiness = await jobCard.buildJobCard('svc21', {
      dbh: readinessDb,
      readinessOnly: true,
      deps: { getHourly: async () => readinessHourly },
      now: new Date('2028-03-10T15:00:00Z'),
    });
    expect(readiness.issues.some((i) => i.kind === 'protocol')).toBe(false);
    expect(readiness.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'weather', status: 'caution', label: 'Wind caution · Taurus SC' }),
      expect.objectContaining({ kind: 'stock', status: 'hold', label: 'Out of stock: Taurus SC' }),
    ]));

    // Optional mixRates-only products (work-order-only Termidor SC on termite trench) do not trigger a stock hold when zero on hand.
    const optionalReadinessDb = dbFor({
      scheduled_services: [{ id: 'svc23', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Termite Liquid Trench & Rod', service_category: 'termite', latitude: 27.33, longitude: -82.53, first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [{ ...windyEmptyTaurus, id: 'termidor', name: 'Termidor SC', epa_reg_number: '7969-210' }],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const optionalReadiness = await jobCard.buildJobCard('svc23', {
      dbh: optionalReadinessDb,
      readinessOnly: true,
      deps: { getHourly: async () => readinessHourly },
      now: new Date('2028-03-10T15:00:00Z'),
    });
    expect(optionalReadiness.issues.some((i) => i.kind === 'stock')).toBe(false);
    expect(optionalReadiness.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'weather', status: 'caution', label: 'Wind caution · Termidor SC' }),
    ]));

    // The full Job Card also surfaces required mixRates-only products (preserving add-on service names) so shortages flagged by dispatch readiness are visible,
    // and an unselected/optional line on one service never suppresses a required mixRates stock check from another booked service.
    const fullReadinessCard = await jobCard.buildJobCard('svc21', {
      dbh: readinessDb,
      deps: { getRecentCalls: async () => [], getHourly: async () => readinessHourly },
      now: new Date('2028-03-10T15:00:00Z'),
    });
    expect(fullReadinessCard.products).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'taurus', name: 'Taurus SC', onHand: 0, lowStock: true }),
    ]));

    const optPlusReqProtocols = {
      termite: {
        name: 'Termite Liquid Trench & Rod',
        visits: [{ visit: 3, month: 'Any', primary: 'Inspect trench', secondary: 'Taurus SC only when work order names Taurus' }],
      },
      pest: {
        name: 'Quarterly Pest Control',
        visits: [{
          visit: 1,
          month: 'Any',
          primary: 'Exterior perimeter',
          mixRates: [{ product: 'Taurus SC', where: 'Outside: foundation band', perGallon: { amount: 0.4, unit: 'fl oz' }, epa: '53883-279' }],
        }],
      },
    };
    const optPlusReqDb = dbFor({
      scheduled_services: [{ id: 'svc24', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Termite Liquid Trench & Rod', service_category: 'termite', latitude: 27.33, longitude: -82.53, first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [windyEmptyTaurus],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [{ service_name: 'Quarterly Pest Control', category: 'pest_control', service_key: 'pest_general_quarterly' }],
    });
    const optPlusReqReadiness = await jobCard.buildJobCard('svc24', {
      dbh: optPlusReqDb,
      readinessOnly: true,
      deps: { protocols: optPlusReqProtocols, getHourly: async () => readinessHourly },
      now: new Date('2028-03-10T15:00:00Z'),
    });
    expect(optPlusReqReadiness.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'stock', status: 'hold', label: 'Out of stock: Taurus SC' }),
    ]));
    const optPlusReqCard = await jobCard.buildJobCard('svc24', {
      dbh: optPlusReqDb,
      deps: { protocols: optPlusReqProtocols, getRecentCalls: async () => [], getHourly: async () => readinessHourly },
      now: new Date('2028-03-10T15:00:00Z'),
    });
    expect(optPlusReqCard.products).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'taurus', conditional: false, line: expect.stringContaining('Quarterly Pest Control:') }),
    ]));

    // When catalog ceiling rejects a protocol dilution that had an exact spray volume (e.g. Antapex 10 g/gal at 1 gal/1,000 sq ft vs 2-5 g/gal catalog),
    // the fallback result keeps the protocol spray-volume instruction visible beside the catalog amount.
    const cappedAntapex = { id: 'antapex-cap', name: 'Atticus Antapex WSG', epa_reg_number: '91234-401', default_rate: '2-5', default_unit: 'g/gal', label_verified_at: '2027-12-01', active: true };
    const cappedAntapexDb = dbFor({
      scheduled_services: [{ id: 'svc25', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly', first_name: 'A', last_name: 'B' }],
      products_catalog: [cappedAntapex],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const cappedAntapexCalc = await jobCard.mixForProduct('antapex-cap', 4, { serviceId: 'svc25', dbh: cappedAntapexDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(cappedAntapexCalc).toMatchObject({ rateSource: 'catalog', amount: 8, amountMax: 20, unit: 'g' });
    expect(cappedAntapexCalc.sprayVolumeGalPer1000).toBeUndefined();
    expect(cappedAntapexCalc.warnings).toContain('Protocol dilution exceeds verified catalog label rate — confirm label before mixing.');
    expect(cappedAntapexCalc.warnings).toContain('Protocol spray volume: 1 gal per 1,000 sq ft');

    // A procedure's own conditional product line (Summit Mosquito Dunk Tablets on mosquito visits) stays conditional even when its mixRates row does not repeat "if needed".
    const bti = { id: 'bti', name: 'Summit Mosquito Dunk Tablets', epa_reg_number: '6218-87', application_method: 'granular', inventory_on_hand: 0, inventory_unit: 'each', label_verified_at: '2027-12-01', active: true };
    const mosquitoBtiDb = dbFor({
      scheduled_services: [{ id: 'svc26', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Mosquito Control', service_category: 'mosquito', service_key: 'mosquito_monthly', latitude: 27.33, longitude: -82.53, first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [bti],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    mosquitoBtiDb.raw = async () => ({ rows: [] });
    const mosquitoBtiReadiness = await jobCard.buildJobCard('svc26', {
      dbh: mosquitoBtiDb,
      readinessOnly: true,
      deps: { getHourly: async () => readinessHourly },
      now: new Date('2028-03-10T15:00:00Z'),
    });
    // Conditional and at zero: a reminder to order, never the red "Out of stock" hold (owner 2026-12-22).
    expect(mosquitoBtiReadiness.issues.filter((i) => i.kind === 'stock')).toEqual([{ kind: 'stock', status: 'low', label: 'Out, if needed: Summit Mosquito Dunk Tablets' }]);
    const mosquitoBtiCard = await jobCard.buildJobCard('svc26', {
      dbh: mosquitoBtiDb,
      deps: { getRecentCalls: async () => [], getHourly: async () => readinessHourly },
      now: new Date('2028-03-10T15:00:00Z'),
    });
    expect(mosquitoBtiCard.products).toEqual([expect.objectContaining({ id: 'bti', conditional: true })]);
    // Bifenthrin ten days ago: the plan visit gets the PolyZone card, and its safety list opens with why.
    mosquitoBtiDb.raw = async () => ({ rows: [{ day: '2028-02-29', product: 'bifenthrin', mosquito: false }, { day: '2028-02-01', product: 'polyzone', mosquito: true }] });
    const mosquitoTurnCard = await jobCard.buildJobCard('svc26', {
      dbh: mosquitoBtiDb,
      deps: { getRecentCalls: async () => [], getHourly: async () => readinessHourly },
      now: new Date('2028-03-10T15:00:00Z'),
    });
    expect(JSON.stringify(mosquitoTurnCard.protocol.procedure)).toContain('Adjourn SC 0.75 fl oz per gallon');
    expect(mosquitoTurnCard.protocol.procedure.safety[0]).toBe('Bifenthrin went down here on Feb 29, so none before Mar 28.');

    // Per-service results also suppress the generic ratePerGallon and emit the label tank-table note when a 100-gal override fires.
    const taurusConflictDb = dbFor({
      scheduled_services: [{ id: 'svc27', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly', first_name: 'A', last_name: 'B' }],
      products_catalog: [taurus],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [{ service_name: 'Termite Liquid Trench & Rod', category: 'termite' }],
    });
    const taurusConflict100 = await jobCard.mixForProduct('taurus', 100, { serviceId: 'svc27', dbh: taurusConflictDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(taurusConflict100.serviceAmounts).toEqual([
      expect.objectContaining({ service: 'Quarterly Pest Control', amount: 80, ratePerGallon: { lo: 0.8, hi: 0.8, unit: 'fl_oz' } }),
      expect.objectContaining({ service: 'Termite Liquid Trench & Rod', amount: 78, basis: 'tank_table', tankTableOverride: true, ratePerGallon: null }),
    ]);
    expect(taurusConflict100.warnings.join(' ')).toContain('Termite Liquid Trench & Rod: Label tank table: 78 fl oz for a 100 gal tank');

    // Bed-bug follow-up visits list CimeXa only to top up where dust was removed; zero stock stays conditional and never puts dispatch on hold.
    const cimexa = { id: 'cimexa', name: 'CimeXa Insecticide Dust', epa_reg_number: '73079-12', application_method: 'dust', inventory_on_hand: 0, inventory_unit: 'oz', label_verified_at: '2027-12-01', active: true };
    const bedBugFollowupDb = dbFor({
      scheduled_services: [{ id: 'svc28', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Bed Bug Treatment', service_category: 'specialty', service_key: 'bed_bug_treatment', followup_source_service_id: 'svc-prior', latitude: 27.33, longitude: -82.53, first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [cimexa],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const bedBugReadiness = await jobCard.buildJobCard('svc28', {
      dbh: bedBugFollowupDb,
      readinessOnly: true,
      deps: { getHourly: async () => readinessHourly },
      now: new Date('2028-03-10T15:00:00Z'),
    });
    expect(bedBugReadiness.issues.some((i) => i.kind === 'stock')).toBe(false);
    const bedBugCimexaCalc = await jobCard.mixForProduct('cimexa', 1, { serviceId: 'svc28', dbh: bedBugFollowupDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(bedBugCimexaCalc.context.conditional).toBe(true);

    // Required mixRates rows are deduplicated per service, so a primary service selecting Taurus does not drop an add-on's Taurus placement text.
    const bothReqProtocols = {
      termite: {
        name: 'Termite Liquid Trench & Rod',
        visits: [{ visit: 3, month: 'Any', primary: 'Taurus SC trench along foundation' }],
      },
      pest: {
        name: 'Quarterly Pest Control',
        visits: [{
          visit: 1,
          month: 'Any',
          primary: 'Exterior perimeter',
          mixRates: [{ product: 'Taurus SC', where: 'Outside: foundation band', perGallon: { amount: 0.4, unit: 'fl oz' }, epa: '53883-279' }],
        }],
      },
    };
    const bothReqDb = dbFor({
      scheduled_services: [{ id: 'svc29', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Termite Liquid Trench & Rod', service_category: 'termite', latitude: 27.33, longitude: -82.53, first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [windyEmptyTaurus],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [{ service_name: 'Quarterly Pest Control', category: 'pest_control', service_key: 'pest_general_quarterly' }],
    });
    const bothReqCard = await jobCard.buildJobCard('svc29', {
      dbh: bothReqDb,
      deps: { protocols: bothReqProtocols, getRecentCalls: async () => [], getHourly: async () => readinessHourly },
      now: new Date('2028-03-10T15:00:00Z'),
    });
    expect(bothReqCard.products).toEqual([
      expect.objectContaining({ id: 'taurus', line: expect.stringContaining('Quarterly Pest Control: Taurus SC — Outside: foundation band') }),
    ]);

    // Picking the visit's own assigned rig preserves its calibration pin (including calibration-only pins) instead of switching to a replacement calibration.
    const pinnedActiveRig = [{ id: 'cal-new', equipment_system_id: 'sys-1', technician_id: null, system_type: 'tank', system_name: 'Truck Rig #1', carrier_gal_per_1000: 2.5, tank_capacity_gal: '110.00' }];
    const pinnedVisitDb = dbFor({
      scheduled_services: [{ id: 'svc30', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-01-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', assigned_equipment_system_id: null, assigned_calibration_id: 'cal-superseded', first_name: 'A', last_name: 'B' }],
      products_catalog: [oil],
      product_aliases: [],
      equipment_calibrations: pinnedActiveRig,
      equipment_systems: systems,
      scheduled_service_addons: [],
    });
    // Stub equipment_calibrations.first() to resolve the superseded pin's system_id while active calibrations only hold cal-new.
    const pinnedDbWrap = (t) => {
      const chain = pinnedVisitDb(t);
      if (String(t) === 'equipment_calibrations') {
        chain.first = () => Object.assign(Promise.resolve({ equipment_system_id: 'sys-1' }), { catch: async () => ({ equipment_system_id: 'sys-1' }) });
      }
      return chain;
    };
    pinnedDbWrap.raw = pinnedVisitDb.raw;
    const pickedSamePinned = await jobCard.mixForProduct('oil', 110, { serviceId: 'svc30', equipmentSystemId: 'sys-1', dbh: pinnedDbWrap, deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
    expect(pickedSamePinned.tank.source).toBeNull();

    // Unassigned visits (no assigned rig or calibration) also exclude another technician's lone calibration.
    const noRigOtherTechDb = dbFor({
      scheduled_services: [{ id: 'svc31', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-01-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', assigned_equipment_system_id: null, assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      property_preferences: [{}],
      products_catalog: [oil],
      product_aliases: [],
      equipment_calibrations: otherCal,
      equipment_systems: systems,
      scheduled_service_addons: [],
    });
    const noRigCard = await jobCard.buildJobCard('svc31', { dbh: noRigOtherTechDb, deps: { getRecentCalls: async () => [], getHourly: async () => null }, now: new Date('2028-01-10T15:00:00Z') });
    expect(noRigCard.tank.source).toBeNull();

    // areaCapWarning converts compatible catalog fallback units (e.g. mL/gal fallback against a fl oz/1,000 sq ft cap).
    const aceMl = { id: 'ace-ml', name: 'Acelepryn Insecticide', epa_reg_number: '100-1489', default_rate: '5-6', default_unit: 'ml/gal', label_verified_at: '2027-12-01', active: true };
    const highRig = [{ id: 'cal-hi', equipment_system_id: 'sys-hi', technician_id: 'tech-a', system_type: 'tank', system_name: 'Truck Rig #1', carrier_gal_per_1000: 5, tank_capacity_gal: '110.00' }];
    const aceMlDb = dbFor({
      scheduled_services: [{ id: 'svc32', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', assigned_equipment_system_id: 'sys-hi', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      products_catalog: [aceMl],
      product_aliases: [],
      equipment_calibrations: highRig,
      equipment_systems: [{ id: 'sys-hi', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: '110.00' }],
      scheduled_service_addons: [],
    });
    const aceMlCalc = await jobCard.mixForProduct('ace-ml', 100, { serviceId: 'svc32', dbh: aceMlDb, deps: { buildPlan: jest.fn(), protocols: aceProtocols }, now: new Date('2028-03-10T15:00:00Z') });
    expect(aceMlCalc.rateSource).toBe('catalog');
    expect(aceMlCalc.warnings.join(' ')).toContain('allows no more than 0.37 fl oz per 1,000 sq ft in one spray');

    // A dual-rate product (carrying both default_rate_per_1000 and a per-gallon default_rate) still enforces its catalog per-gallon ceiling
    // instead of dosing above the ceiling through the protocol-only fallback.
    const dualRateAce = { id: 'ace-dual', name: 'Acelepryn Insecticide', epa_reg_number: '100-1489', default_rate_per_1000: 0.37, rate_unit: 'fl_oz', default_rate: '0.02-0.10', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const dualRateDb = dbFor({
      scheduled_services: [{ id: 'svc33', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      products_catalog: [dualRateAce],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const dualRateCalc = await jobCard.mixForProduct('ace-dual', 100, { serviceId: 'svc33', dbh: dualRateDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(dualRateCalc).toMatchObject({ rateSource: 'catalog', amount: 2, amountMax: 10, unit: 'fl_oz' });
    expect(dualRateCalc.warnings).toContain('Protocol dilution exceeds verified catalog label rate — confirm label before mixing.');

    // Admin rig picks on a technician-assigned visit obey the assigned technician's calibration scope (matching the plan engine and tank sheet),
    // and a failed lookup for a calibration-only pin fails closed instead of switching to a replacement calibration.
    const adminPickVisitDb = dbFor({
      scheduled_services: [{ id: 'svc34', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-01-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', first_name: 'A', last_name: 'B' }],
      products_catalog: [oil],
      product_aliases: [],
      equipment_calibrations: otherCal,
      equipment_systems: systems,
      scheduled_service_addons: [],
    });
    const adminPickedOtherTech = await jobCard.mixForProduct('oil', 110, { serviceId: 'svc34', equipmentSystemId: 'sys-1', technicianId: null, dbh: adminPickVisitDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
    expect(adminPickedOtherTech.tank.source).toBeNull();

    const failedPinDbWrap = (t) => {
      const chain = pinnedVisitDb(t);
      if (String(t) === 'equipment_calibrations') {
        chain.first = () => Promise.reject(new Error('lookup failed'));
      }
      return chain;
    };
    failedPinDbWrap.raw = pinnedVisitDb.raw;
    const failedPinPick = await jobCard.mixForProduct('oil', 110, { serviceId: 'svc30', equipmentSystemId: 'sys-1', dbh: failedPinDbWrap, deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
    expect(failedPinPick.tank.source).toBeNull();

    // Two booked services sharing the same dilution and exact spray volume still split when their carrier bounds differ.
    const diffBoundsProtocols = {
      pest: {
        name: 'Quarterly Pest Control',
        visits: [{ visit: 1, month: 'Any', primary: 'Acelepryn Insecticide 0.1 fl oz/gal', mixRates: [{ product: 'Acelepryn Insecticide', where: 'Perimeter', perGallon: { amount: 0.1, unit: 'fl oz' }, epa: '100-1489' }] }],
      },
      tree_shrub: {
        name: 'Tree & Shrub Care',
        visits: [{ visit: 3, month: 'Mar', primary: 'Acelepryn Insecticide 0.1 fl oz/gal; at most 2 gal of mix per 1,000 sq ft', mixRates: [{ product: 'Acelepryn Insecticide', where: 'Foliar', perGallon: { amount: 0.1, unit: 'fl oz' }, limit: 'At most 2 gal of mix per 1,000 sq ft.', epa: '100-1489' }] }],
      },
    };
    const diffBoundsDb = dbFor({
      scheduled_services: [{ id: 'svc35', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Quarterly Pest Control', service_category: 'pest_control', service_key: 'pest_general_quarterly', assigned_equipment_system_id: 'sys-hi', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      products_catalog: [ace],
      product_aliases: [],
      equipment_calibrations: highRig,
      equipment_systems: [{ id: 'sys-hi', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: '110.00' }],
      scheduled_service_addons: [{ service_name: 'Tree & Shrub Care', category: 'tree_shrub' }],
    });
    const diffBoundsCalc = await jobCard.mixForProduct('ace', 100, { serviceId: 'svc35', dbh: diffBoundsDb, deps: { buildPlan: jest.fn(), protocols: diffBoundsProtocols }, now: new Date('2028-03-10T15:00:00Z') });
    expect(diffBoundsCalc.serviceAmounts).toHaveLength(2);
    expect(diffBoundsCalc.warnings.join(' ')).toContain('Tree & Shrub Care: Truck Rig #1 sprays 5 gal per 1,000 sq ft, above the label maximum of 2 gal per 1,000 sq ft.');

    // Two booked services sharing the same per-gallon rate and carrier limits still split when one has a tank-table override for the requested fill.
    const diffOverrideProtocols = {
      termite: {
        name: 'Termite Liquid Trench & Rod',
        visits: [{ visit: 3, month: 'Any', primary: 'Taurus SC trench', mixRates: [{ product: 'Taurus SC', where: 'Trench', perGallon: { amount: 0.8, unit: 'fl oz' }, sprayVolume: '4 gal per 10 linear ft. 100 gal tank: 78 fl oz (label table)', epa: '53883-279' }] }],
      },
      pest: {
        name: 'Quarterly Pest Control',
        visits: [{ visit: 1, month: 'Any', primary: 'Taurus SC perimeter', mixRates: [{ product: 'Taurus SC', where: 'Perimeter', perGallon: { amount: 0.8, unit: 'fl oz' }, epa: '53883-279' }] }],
      },
    };
    const diffOverrideDb = dbFor({
      scheduled_services: [{ id: 'svc36', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Termite Liquid Trench & Rod', service_category: 'termite', first_name: 'A', last_name: 'B' }],
      products_catalog: [taurus],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [{ service_name: 'Quarterly Pest Control', category: 'pest_control', service_key: 'pest_general_quarterly' }],
    });
    const diffOverride100 = await jobCard.mixForProduct('taurus', 100, { serviceId: 'svc36', dbh: diffOverrideDb, deps: { buildPlan: jest.fn(), protocols: diffOverrideProtocols }, now: new Date('2028-03-10T15:00:00Z') });
    expect(diffOverride100.serviceAmounts).toEqual([
      expect.objectContaining({ service: 'Termite Liquid Trench & Rod', amount: 78, basis: 'tank_table', ratePerGallon: null }),
      expect.objectContaining({ service: 'Quarterly Pest Control', amount: 80, ratePerGallon: { lo: 0.8, hi: 0.8, unit: 'fl_oz' } }),
    ]);

    const tristarDb = dbFor({
      scheduled_services: [{ id: 'svc8', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-01-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', assigned_equipment_system_id: 'sys-ts', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      products_catalog: [tristar],
      product_aliases: [],
      equipment_calibrations: tsRigHigh,
      equipment_systems: [{ id: 'sys-ts', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: '110.00' }],
      scheduled_service_addons: [],
    });
    const tristarCalc = await jobCard.mixForProduct('tristar', 100, { serviceId: 'svc8', dbh: tristarDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
    expect(tristarCalc.context.conditional).toBe(true);
    expect(tristarCalc.serviceAmounts.map((row) => row.service)).toEqual([
      'Tree & Shrub Care — Aphids',
      'Tree & Shrub Care — Mealybugs',
      'Tree & Shrub Care — Whiteflies or soft scales (higher rate for high pressure)',
    ]);
    expect(tristarCalc.serviceAmounts.every((row) => row.conditional === true)).toBe(true);
    expect(tristarCalc.warnings.join(' ')).toContain('foliar only');
    expect(tristarCalc.warnings.join(' ')).toContain('not for armored scale');
    expect(tristarCalc.warnings.filter((w) => w.includes('above the label maximum of 3.5 gal'))).toEqual([
      expect.stringContaining('Tree & Shrub Care — Whiteflies or soft scales (higher rate for high pressure)'),
    ]);

    // A selected prose line paired with a single conditional mixRates row keeps conditional=true while preserving verified rates and label holds.
    const singleCondProduct = { id: 'cond-p', name: 'Mainspring GNL', epa_reg_number: '100-1543', default_rate: '0.04', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const singleCondProtocols = {
      pest: {
        name: 'Quarterly Pest Control',
        visits: [{
          visit: 1,
          month: 'Any',
          primary: 'Mainspring GNL 8 fl oz/100 gal',
          lineMeta: {
            'Mainspring GNL 8 fl oz/100 gal': {
              catalogProductHints: ['Mainspring GNL'],
              labelRatePerGallon: { amount: 0.08, unit: 'fl_oz', use: 'whiteflies', epa: '100-1543', carrierGalPer1000: 1 },
            },
          },
          mixRates: [{ product: 'Mainspring GNL', condition: 'If you find: Whitefly', where: 'Foliar', perGallon: { amount: 0.08, unit: 'fl oz' }, allowedSprayers: ['flowzone_4_gal'] }],
        }],
      },
    };
    const singleCondDb = dbFor({
      scheduled_services: [{ id: 'svc37', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Quarterly Pest Control', service_category: 'pest_control', assigned_equipment_system_id: 'sys-truck', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      products_catalog: [singleCondProduct],
      product_aliases: [],
      equipment_calibrations: [{ id: 'cal-truck', equipment_system_id: 'sys-truck', technician_id: null, active: true, system_name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: '110.00', carrier_rate_gal_per_1000: '2.000' }],
      equipment_systems: [
        { id: 'sys-truck', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: '110.00' },
        { id: 'sys-fz', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: '4.00' },
      ],
      scheduled_service_addons: [],
    });
    const condAssignedTruck = await jobCard.mixForProduct('cond-p', 100, { serviceId: 'svc37', dbh: singleCondDb, deps: { buildPlan: jest.fn(), protocols: singleCondProtocols }, now: new Date('2028-03-10T15:00:00Z') });
    expect(condAssignedTruck.context.conditional).toBe(true);
    expect(condAssignedTruck.amount).toBe(8);
    expect(condAssignedTruck.rateVerified).toBe(true);
    expect(condAssignedTruck.warnings).toContain('Truck Rig #1 is not allowed for Mainspring GNL.');
    expect(condAssignedTruck.warnings.join(' ')).toContain('If you find: Whitefly');

    // Explicitly selecting a disallowed sprayer warns beside the computed fill; selecting an allowed sprayer clears that warning.
    const pickedTruck = await jobCard.mixForProduct('cond-p', 4, { serviceId: 'svc37', equipmentSystemId: 'sys-truck', dbh: singleCondDb, deps: { buildPlan: jest.fn(), protocols: singleCondProtocols }, now: new Date('2028-03-10T15:00:00Z') });
    expect(pickedTruck.amount).toBe(8.8);
    expect(pickedTruck.warnings).toContain('Truck Rig #1 is not allowed for Mainspring GNL.');
    const pickedFlowZone = await jobCard.mixForProduct('cond-p', 100, { serviceId: 'svc37', equipmentSystemId: 'sys-fz', dbh: singleCondDb, deps: { buildPlan: jest.fn(), protocols: singleCondProtocols }, now: new Date('2028-03-10T15:00:00Z') });
    expect(pickedFlowZone.amount).toBe(0.32);
    expect(pickedFlowZone.warnings.join(' ')).not.toContain('is not allowed for Mainspring GNL.');

    // A mismatched EPA label hold on the prose line is also preserved when merged with a single conditional mixRates row.
    const heldSingleDb = dbFor({
      scheduled_services: [{ id: 'svc38', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Quarterly Pest Control', service_category: 'pest_control', first_name: 'A', last_name: 'B' }],
      products_catalog: [{ ...singleCondProduct, epa_reg_number: '99999-1' }],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const heldSingle = await jobCard.mixForProduct('cond-p', 10, { serviceId: 'svc38', dbh: heldSingleDb, deps: { buildPlan: jest.fn(), protocols: singleCondProtocols }, now: new Date('2028-03-10T15:00:00Z') });
    expect(heldSingle.context.conditional).toBe(true);
    expect(heldSingle.amount).toBe(0.4);
    expect(heldSingle.warnings.join(' ')).toContain('If you find: Whitefly');

    // Dispatch readiness and job-card product cards reconcile the same single conditional mix row so zero stock does not hold dispatch.
    const condReadinessDb = dbFor({
      scheduled_services: [{ id: 'svc39', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Quarterly Pest Control', service_category: 'pest_control', first_name: 'A', last_name: 'B' }],
      products_catalog: [{ ...singleCondProduct, inventory_on_hand: 0, inventory_unit: 'fl_oz' }],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const condReadiness = await jobCard.buildJobCard('svc39', { dbh: condReadinessDb, deps: { buildPlan: jest.fn(), protocols: singleCondProtocols }, now: new Date('2028-03-10T15:00:00Z'), readinessOnly: true });
    expect(condReadiness.status).not.toBe('hold');
    const condCard = await jobCard.buildJobCard('svc39', { dbh: condReadinessDb, deps: { buildPlan: jest.fn(), protocols: singleCondProtocols }, now: new Date('2028-03-10T15:00:00Z') });
    expect(condCard.products.find((p) => p.id === 'cond-p')).toMatchObject({ role: 'conditional', conditional: true });

    // Taurus SC's "Work order's product and rate" limit keeps the primary trench product required while Termidor SC's "only when the work order names Termidor" stays conditional.
    const termidor = { id: 'termidor', name: 'Termidor SC', epa_reg_number: '7969-210', default_rate: '0.8', default_unit: 'fl_oz/gal', label_verified_at: '2027-12-01', active: true };
    const termiteTermidorDb = dbFor({
      scheduled_services: [{ id: 'svc40', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Termite Liquid Trench & Rod', service_category: 'termite', first_name: 'A', last_name: 'B' }],
      products_catalog: [termidor, taurus],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const termidorCalc = await jobCard.mixForProduct('termidor', 4, { serviceId: 'svc40', dbh: termiteTermidorDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(termidorCalc.context.conditional).toBe(true);
    expect(termidorCalc.warnings.join(' ')).toContain('only when the work order names Termidor');
    const termiteTaurusAltDb = dbFor({
      scheduled_services: [{ id: 'svc40b', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-03-10', service_type: 'Termite Liquid Trench & Rod', service_category: 'termite', first_name: 'A', last_name: 'B' }],
      products_catalog: [taurus, termidor],
      product_aliases: [],
      equipment_calibrations: [],
      equipment_systems: [],
      scheduled_service_addons: [],
    });
    const taurusAltCalc = await jobCard.mixForProduct('taurus', 4, { serviceId: 'svc40b', dbh: termiteTaurusAltDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-03-10T15:00:00Z') });
    expect(taurusAltCalc.context.conditional).toBe(false);

    // Published Tree & Shrub guide carries Merit 2F's FlowZone soil-injector equipment restriction into both job-card calibration warnings and mixForProduct.
    const meritEquipDb = dbFor({
      scheduled_services: [{ id: 'svc41', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2028-01-10', service_type: 'Tree & Shrub Care', service_category: 'tree_shrub', assigned_equipment_system_id: 'sys-truck', assigned_calibration_id: null, first_name: 'A', last_name: 'B' }],
      products_catalog: [merit],
      product_aliases: [],
      equipment_calibrations: [{ id: 'cal-truck', equipment_system_id: 'sys-truck', technician_id: null, active: true, system_name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: '110.00', carrier_rate_gal_per_1000: '2.000' }],
      equipment_systems: [
        { id: 'sys-truck', name: 'Truck Rig #1', system_type: 'tank', tank_capacity_gal: '110.00' },
        { id: 'sys-fz', name: 'FlowZone #1', system_type: 'backpack', tank_capacity_gal: '4.00' },
      ],
      scheduled_service_addons: [],
    });
    const meritCard = await jobCard.buildJobCard('svc41', { dbh: meritEquipDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
    const meritRow = meritCard.protocol.procedure.fieldGuide.mixRates.find((r) => r.product === 'Merit 2F');
    expect(meritRow.calibrationWarnings).toEqual(['Truck Rig #1 is not allowed for Merit 2F.']);
    const meritTruckCalc = await jobCard.mixForProduct('merit', 4, { serviceId: 'svc41', equipmentSystemId: 'sys-truck', dbh: meritEquipDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
    expect(meritTruckCalc.warnings).toContain('Truck Rig #1 is not allowed for Merit 2F.');
    const meritFzCalc = await jobCard.mixForProduct('merit', 4, { serviceId: 'svc41', equipmentSystemId: 'sys-fz', dbh: meritEquipDb, deps: { buildPlan: jest.fn() }, now: new Date('2028-01-10T15:00:00Z') });
    expect(meritFzCalc.warnings.join(' ')).not.toContain('is not allowed for Merit 2F.');
  });
});
