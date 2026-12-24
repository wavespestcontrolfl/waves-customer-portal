// The customer's lawn report says each thing once, and says nothing about
// watering when no product was applied (owner 2026-12-24 "fix it"). Applied
// where the page is built, so a report already stored reads right too.
// Synthetic data only.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { buildDiagnosticReportContract } = require('../services/lawn-diagnostic-report');
const { buildPublicLawnReport } = require('../routes/public-lawn-diagnostic');
const { describeEdits, planDraft } = require('../services/assessment-staff-edits');

const OLD_LINE = 'Return to normal irrigation only after product-specific label directions are satisfied.';
// The four findings of the report the owner caught: two pairs that read alike.
const FOUR = [
  { name: 'Yellowing turf', confidence: 'low', severity: 'moderate', observed_evidence: ['yellow blades'] },
  { name: 'Matted area', confidence: 'low', severity: 'mild', observed_evidence: ['matting'] },
  { name: 'Turf color stress', confidence: 'low', severity: 'mild', observed_evidence: ['uneven color'] },
  { name: 'Seams visible', confidence: 'low', severity: 'mild', observed_evidence: ['seams'] },
];
const contractOf = (findings, over = {}) => buildDiagnosticReportContract({
  photos: [{ photo_id: 'photo-1', quality: 'adequate', limitations: [] }], findings, products: [], compliance: {}, seasonal_context: '', ...over,
});
const rowOf = (contract, over = {}) => ({ id: 'diag-1', overall_score: 55, created_at: '2026-12-01T15:00:00Z', report_contract: JSON.stringify(contract), ...over });
const report = (findings, over) => buildPublicLawnReport(rowOf(contractOf(findings), over));

describe('findings that read the same are listed once', () => {
  test('four stored findings read as two, and the watch list follows', () => {
    const page = report(FOUR);
    expect(page.findings.map((f) => f.name)).toEqual(['color and nutrient stress', 'a lawn condition we are monitoring']);
    expect(page.watch_items).toHaveLength(2);
    expect(page.primary_finding).toBe('color and nutrient stress');
  });

  test('the strongest finding speaks for the group with its own confidence', () => {
    const lead = (findings) => report(findings).findings.map(({ name, severity, confidence }) => ({ name, severity, confidence }));
    // A severe finding the photos only hint at never borrows the certainty of a mild one.
    expect(lead([
      { name: 'Turf color stress', confidence: 'high', severity: 'mild' },
      { name: 'Yellowing turf', confidence: 'low', severity: 'severe' },
    ])).toEqual([{ name: 'color and nutrient stress', severity: 'severe', confidence: 'low' }]);
    expect(lead([
      { name: 'Turf color stress', confidence: 'low', severity: 'mild' },
      { name: 'Discolored blades', confidence: 'moderate', severity: 'mild' },
    ])).toEqual([{ name: 'color stress', severity: 'mild', confidence: 'moderate' }]);
  });

  test('findings that read differently all stay, in order', () => {
    expect(report([
      { name: 'Chinch bug damage', confidence: 'high', severity: 'severe' },
      { name: 'Broadleaf weeds', confidence: 'moderate', severity: 'moderate' },
      { name: 'Thin turf', confidence: 'low', severity: 'mild' },
    ]).findings.map((f) => f.name)).toEqual(['chinch bug activity', 'weed pressure', 'thinning turf']);
  });

  test('the stored contract keeps every finding with its evidence for staff', () => {
    const contract = contractOf(FOUR);
    const row = rowOf(contract);
    buildPublicLawnReport(row);
    expect(JSON.parse(row.report_contract)).toEqual(contract);
    expect(contract.diagnosis.findings).toHaveLength(4);
  });

  test('staff edit the lines the customer reads, and hiding one hides every finding behind it', () => {
    const row = rowOf(contractOf(FOUR));
    const { findings } = describeEdits('lawn', row);
    expect(findings).toEqual([
      { name: 'Yellowing turf', label: 'color and nutrient stress', names: ['Yellowing turf', 'Turf color stress'] },
      { name: 'Matted area', label: 'a lawn condition we are monitoring', names: ['Matted area', 'Seams visible'] },
    ]);
    const planned = planDraft({ type: 'lawn', row, body: { hidden_findings: findings[1].names }, buildPreview: buildPublicLawnReport });
    expect(planned.error).toBeUndefined();
    const page = buildPublicLawnReport({ ...row, staff_edits: { released: planned.draft } });
    expect(page.findings.map((f) => f.name)).toEqual(['color and nutrient stress']);
  });

  test('a line some of whose findings are already hidden is named as the customer reads it', () => {
    const draft = { hidden_findings: ['Yellowing turf'] };
    const row = rowOf(contractOf(FOUR), { staff_edits: { draft, released: draft } });
    const [color] = describeEdits('lawn', row).findings;
    expect(color).toMatchObject({ label: 'color stress', names: ['Yellowing turf', 'Turf color stress'] });
    expect(buildPublicLawnReport(row).findings.map((f) => f.name)).toContain('color stress');
  });

  test('two lines that share one stored name are one box, since hiding is by name', () => {
    const { findings } = describeEdits('lawn', rowOf(contractOf([
      { name: 'Chinch bugs', confidence: 'low', severity: 'mild' },
      { name: 'Broadleaf weeds', confidence: 'high', severity: 'mild' },
      { name: 'Chinch bugs', confidence: 'high', severity: 'severe' },
    ])));
    expect(findings).toHaveLength(2);
    expect(findings.find((f) => f.names.includes('Chinch bugs'))).toEqual({
      name: 'Chinch bugs', label: 'general lawn stress, chinch bug activity', names: ['Chinch bugs'],
    });
  });

  test('a finding on two lines never ties up another one: the other can still be hidden, and so can it', () => {
    const row = rowOf(contractOf([
      { name: 'Chinch bugs', confidence: 'low', severity: 'mild' },
      { name: 'Drought stress', confidence: 'low', severity: 'mild' },
      { name: 'Chinch bugs', confidence: 'high', severity: 'severe' },
    ]));
    const { findings } = describeEdits('lawn', row);
    expect(findings.map((f) => f.names)).toEqual([['Drought stress'], ['Chinch bugs']]);
    const planned = planDraft({ type: 'lawn', row, body: { hidden_findings: ['Chinch bugs'] }, buildPreview: buildPublicLawnReport });
    expect(planned.error).toBeUndefined();
    expect(buildPublicLawnReport({ ...row, staff_edits: { released: planned.draft } }).findings.map((f) => f.name)).toEqual(['general lawn stress']);
  });

  test('a finding with no usable confidence never names a pest, on the page or in the edit box', () => {
    const contract = contractOf(FOUR);
    contract.diagnosis.findings = [{ name: 'Chinch bugs', severity: 'mild' }, { name: 'Grubs', confidence: 'certain', severity: 'mild' }];
    const row = rowOf(contract);
    expect(buildPublicLawnReport(row).findings).toMatchObject([{ name: 'general lawn stress', confidence: null }]);
    expect(describeEdits('lawn', row).findings.map((f) => f.label)).toEqual(['general lawn stress']);
  });

  test.each(['constructor', 'medium', ' High ', '__proto__', 0.9, {}, ['high']])('confidence %p names no pest, before or after the main finding is hidden', (confidence) => {
    const contract = contractOf([{ name: 'Broadleaf weeds', confidence: 'high', severity: 'severe' }]);
    contract.diagnosis.findings.push({ name: 'Chinch bugs', confidence, severity: 'mild' });
    const row = rowOf(contract);
    const hidden = { ...row, staff_edits: { released: { hidden_findings: ['Broadleaf weeds'] } } };
    expect(describeEdits('lawn', row).findings.map((f) => f.label)).toEqual(['weed pressure', 'general lawn stress']);
    for (const each of [row, hidden]) expect(JSON.stringify(buildPublicLawnReport(each))).not.toMatch(/chinch|constructor/i);
  });

  test('a severity in another case still ranks, on the page and in the edit box', () => {
    const contract = contractOf(FOUR);
    contract.diagnosis.findings = [{ name: 'Turf color stress', confidence: 'low', severity: 'mild' }, { name: 'Yellowing turf', confidence: 'low', severity: 'Severe' }];
    expect(buildPublicLawnReport(rowOf(contract)).findings).toMatchObject([{ name: 'color and nutrient stress', severity: 'severe' }]);
    expect(describeEdits('lawn', rowOf(contract)).findings[0].label).toBe('color and nutrient stress');
  });

  test('hiding the main finding leaves every other line reading as the edit box says', () => {
    const contract = contractOf([{ name: 'Broadleaf weeds', confidence: 'high', severity: 'severe' }]);
    // Stored without a severity or confidence, as an older report can be.
    contract.diagnosis.findings.push({ name: 'Turf color stress', confidence: 'low', severity: 'mild' }, { name: 'Yellowing turf' });
    const row = rowOf(contract);
    const box = describeEdits('lawn', row).findings.find((f) => f.names.includes('Yellowing turf'));
    const hidden = { ...row, staff_edits: { released: { hidden_findings: ['Broadleaf weeds'] } } };
    expect(buildPublicLawnReport(hidden).findings.map((f) => f.name)).toEqual([box.label]);
    expect(buildPublicLawnReport(row).findings.map((f) => f.name)).toContain(box.label);
  });

  test.each([['main', 'Broadleaf weeds'], ['another', 'Matted area']])('hiding %s finding never calls a lawn healthy over a severity stored in old words', (_which, hide) => {
    const contract = contractOf([{ name: 'Broadleaf weeds', confidence: 'high', severity: 'severe' }]);
    contract.diagnosis.findings.push({ name: 'Matted area', confidence: 'low', severity: 'mild' }, { name: 'Yellowing turf', confidence: 'high', severity: 'high' });
    const row = rowOf(contract, { overall_score: 20 });
    const before = buildPublicLawnReport(row).overall_status;
    const hidden = { ...row, staff_edits: { released: { hidden_findings: [hide] } } };
    expect(buildPublicLawnReport(hidden).overall_status).toBe(before);
  });

  test('a severe finding stored in old words still speaks for its line', () => {
    const contract = contractOf(FOUR);
    contract.diagnosis.findings = [{ name: 'Turf color stress', confidence: 'low', severity: 'mild' }, { name: 'Yellowing turf', confidence: 'low', severity: 'high' }];
    expect(buildPublicLawnReport(rowOf(contract)).findings.map((f) => f.name)).toEqual(['color and nutrient stress']);
    expect(describeEdits('lawn', rowOf(contract)).findings.map((f) => f.label)).toEqual(['color and nutrient stress']);
  });

  test.each([[['high'], true], ['certain', true], [{}, true], [undefined, false]])('a report whose own confidence is %p names no cause in its summary or main finding', (confidence, listed) => {
    const contract = contractOf([{ name: 'Chinch bugs', confidence: 'high', severity: 'severe' }]);
    contract.customer_summary = 'Chinch bugs are damaging the front lawn.';
    contract.diagnosis.confidence = confidence;
    if (!listed) contract.diagnosis.findings = [];
    const page = buildPublicLawnReport(rowOf(contract));
    expect(`${page.summary} ${page.primary_finding}`).not.toMatch(/chinch/i);
  });

  test('nor do the summary and main finding, when the main finding has no usable confidence', () => {
    const contract = contractOf(FOUR);
    contract.customer_summary = 'Chinch bugs are damaging the front lawn.';
    contract.diagnosis = { ...contract.diagnosis, primary_finding: 'Chinch bugs', confidence: 'high', findings: [{ name: 'Chinch bugs', severity: 'severe' }] };
    expect(JSON.stringify(buildPublicLawnReport(rowOf(contract)))).not.toMatch(/chinch/i);
  });

  test('a severe finding past the first twelve still speaks for its line', () => {
    const contract = contractOf(FOUR);
    const mild = Array.from({ length: 12 }, () => ({ name: 'Turf color stress', confidence: 'low', severity: 'mild' }));
    contract.diagnosis.findings = [...mild, { name: 'Yellowing turf', confidence: 'low', severity: 'severe' }];
    expect(buildPublicLawnReport(rowOf(contract)).findings).toMatchObject([{ name: 'color and nutrient stress', severity: 'severe' }]);
  });
});

describe('the watering line', () => {
  const label = (over) => ({ product_id: 'P1', product_name: 'Synthetic product', category: 'fungicide', role: 'corrective', ...over });
  const RESTRICTION = { irrigation_compliance: { assigned_days: ['Wednesday'], allowed_time_windows: ['before 10 AM'] } };

  test('nothing applied and no restriction on file: no line in a new contract', () => {
    expect(contractOf(FOUR).watering.customer_sequence).toBeNull();
  });

  test('a stored report that carries the old line with nothing applied stops showing it', () => {
    const contract = contractOf(FOUR);
    contract.watering.customer_sequence = OLD_LINE;
    expect(buildPublicLawnReport(rowOf(contract)).watering).toEqual({ customer_sequence: null, restriction_summary: null });
  });

  test('a contract that does not say whether a product was applied keeps its line', () => {
    const contract = contractOf(FOUR);
    contract.watering.customer_sequence = OLD_LINE;
    delete contract.treatment_rationale;
    expect(buildPublicLawnReport(rowOf(contract)).watering.customer_sequence).toBe(OLD_LINE);
  });

  test('nothing applied with a restriction on file: the restriction stays', () => {
    const page = buildPublicLawnReport(rowOf(contractOf(FOUR, { compliance: RESTRICTION })));
    expect(page.watering.customer_sequence).toBe('You may water Wednesday only, before 10 AM.');
    expect(page.watering.restriction_summary).toBe('You may water Wednesday only, before 10 AM.');
  });

  // Every rule for a product that WAS applied stays, in the builder and on the page.
  test.each([
    ['no watering directive on its label', label({ label_constraints: { confidence: 'db_authoritative', requires_label_review: false } }), {}],
    ['a hold on its label', label({ label_constraints: { post_app_irrigation: 'hold 24h', confidence: 'db_authoritative', requires_label_review: false } }), RESTRICTION],
    ['a water-in label', label({ label_constraints: { post_app_irrigation: 'water in after application', confidence: 'db_authoritative', requires_label_review: false } }), {}],
    ['no reviewed label', label(), {}],
  ])('a product applied with %s: its line reaches the page', (_case, product, compliance) => {
    const contract = contractOf(FOUR, { products: [product], compliance });
    expect(contract.watering.customer_sequence).toMatch(/irrigation|hold|Water in/);
    expect(buildPublicLawnReport(rowOf(contract)).watering.customer_sequence).toBe(contract.watering.customer_sequence);
  });
});

describe('the new-sod line', () => {
  const page = (sod) => buildPublicLawnReport(rowOf({ ...contractOf(FOUR), new_sod: sod }));
  const sod = (over) => ({ laid_on: '2026-12-01', days_since: 23, covers: null, area: null, still_rooting: true, ...over });

  test('fixed text, never the area staff named, and a part-new lawn is never called new', () => {
    expect(page(sod({ covers: 'part', area: 'front yard' })).new_sod).toBe('Part of this lawn is new sod. New sod can brown in spots while it roots.');
    expect(page(sod({ covers: 'whole' })).new_sod).toBe('New sod can brown in spots while it roots.');
    expect(page(sod()).new_sod).toBe('New sod can brown in spots while it roots.');
  });

  test('no key when none was recorded or it is no longer rooting', () => {
    expect(page(undefined)).not.toHaveProperty('new_sod');
    expect(page(sod({ still_rooting: false }))).not.toHaveProperty('new_sod');
  });
});
