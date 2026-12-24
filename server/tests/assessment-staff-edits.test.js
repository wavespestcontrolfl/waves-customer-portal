// Staff edits to a photo assessment's customer report (owner 2026-12-20: hide
// a finding, reword the summary, correct a pest ID). Synthetic data only.
//
// Pins what a customer can see: the report builders apply only the copy
// released to the customer's link, a working draft changes nothing until it is
// released, edits pass the same egress rules as the model's output, and the
// model's stored output is never rewritten.

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { buildDiagnosticReportContract, GENERIC_LOW_CONFIDENCE_SUMMARY } = require('../services/lawn-diagnostic-report');
const { deriveOverallScore } = require('../services/lawn-diagnostic-analyze');
const { buildPublicLawnReport } = require('../routes/public-lawn-diagnostic');
const { buildPublicPestReport, buildPestReportContract, PEST_LIBRARY } = require('../services/pest-identification');
const { asIfReleased, describeEdits, planDraft } = require('../services/assessment-staff-edits');

const CHINCH = 'Chinch bug damage';
const WEEDS = 'Broadleaf weeds';
const DRY = 'Dry or thin turf near the driveway';
const MODEL_SUMMARY = 'The photos show chinch bug damage along the sunny edge, with some broadleaf weeds mixed in.';

// The contract the admin-created path stores, built by the production builder.
function lawnRow(staffEdits) {
  const contract = buildDiagnosticReportContract({
    photos: [{ photo_id: 'photo-1', quality: 'adequate', limitations: [] }],
    findings: [
      { name: CHINCH, confidence: 'high', severity: 'severe' },
      { name: WEEDS, confidence: 'moderate', severity: 'moderate' },
      { name: DRY, confidence: 'low', severity: 'mild' },
    ],
    products: [],
    compliance: {},
    seasonal_context: '',
  });
  contract.customer_summary = MODEL_SUMMARY;
  return {
    id: 'diag-1',
    status: 'analyzed',
    overall_score: deriveOverallScore(contract, null),
    created_at: '2026-12-01T15:00:00Z',
    report_contract: JSON.stringify(contract),
    contact_snapshot: JSON.stringify({ first_name: 'Pat' }),
    address_snapshot: JSON.stringify({ city: 'Venice' }),
    ...(staffEdits === undefined ? {} : { staff_edits: staffEdits }),
  };
}
const released = (edits) => ({ released: edits });
const draft = (edits) => ({ draft: edits });
const names = (report) => report.findings.map((finding) => finding.name);
const planLawn = (body, row = lawnRow()) => planDraft({ type: 'lawn', row, body, buildPreview: buildPublicLawnReport });

describe('lawn report with released edits', () => {
  test('with no edits the report is what the model produced', () => {
    const report = buildPublicLawnReport(lawnRow());
    expect(names(report)).toEqual(['chinch bug activity', 'weed pressure', 'general lawn stress']);
    expect(report).toMatchObject({ summary: MODEL_SUMMARY, primary_finding: 'chinch bug activity', confidence: 'high', overall_status: 'Needs attention' });
    expect(buildPublicLawnReport(lawnRow(null))).toEqual(report);
  });

  test('a hidden finding is dropped with its watch item and its cause expectation', () => {
    const report = buildPublicLawnReport(lawnRow(released({ hidden_findings: [WEEDS] })));
    expect(names(report)).toEqual(['chinch bug activity', 'general lawn stress']);
    expect(report.watch_items.join(' ')).not.toMatch(/weed/i);
    expect(report.expectations.weeds).toBeNull();
    expect(report.expectations.insects).toBeTruthy();
    // The main finding is untouched, so the model's summary and status stand.
    expect(report).toMatchObject({ summary: MODEL_SUMMARY, primary_finding: 'chinch bug activity', overall_status: 'Needs attention' });
  });

  test('hiding the main finding promotes the next one and leaves the model summary off', () => {
    const report = buildPublicLawnReport(lawnRow(released({ hidden_findings: [CHINCH] })));
    expect(names(report)).toEqual(['weed pressure', 'general lawn stress']);
    expect(report).toMatchObject({ primary_finding: 'weed pressure', confidence: 'moderate', summary: null });
    expect(report.expectations.insects).toBeNull();
    expect(JSON.stringify(report)).not.toMatch(/chinch/i);
  });

  test('the status line follows the findings left on the page', () => {
    expect(buildPublicLawnReport(lawnRow(released({ hidden_findings: [CHINCH] }))).overall_status).toBe('Keep an eye on it');
    expect(buildPublicLawnReport(lawnRow(released({ hidden_findings: [CHINCH, WEEDS] }))).overall_status).toBe('Healthy');
    // A reworded summary alone hides nothing, so the stored score stands.
    expect(buildPublicLawnReport(lawnRow(released({ summary: 'A short note.' }))).overall_status).toBe('Needs attention');
  });

  test('hiding a finding never makes the status line worse than the one stored', () => {
    // An older row whose stored score is kinder than today's rule would give its severe finding.
    const row = { ...lawnRow(released({ hidden_findings: [WEEDS] })), overall_score: 62 };
    expect(buildPublicLawnReport({ ...row, staff_edits: null }).overall_status).toBe('Keep an eye on it');
    expect(buildPublicLawnReport(row).overall_status).toBe('Keep an eye on it');
  });

  test('a reworded summary replaces the model summary and is scrubbed the same way', () => {
    const summary = 'We saw weeds along the edge. Call 941-555-0100 or see https://example.com. We applied Talstar. Chinch bugs are confirmed.';
    const report = buildPublicLawnReport(lawnRow(released({ summary })));
    expect(report.summary).toMatch(/^We saw weeds along the edge\./);
    expect(report.summary).not.toMatch(/941|example\.com|talstar|confirmed/i);
    expect(report.summary).toMatch(/the treatment product/);
  });

  test('a reworded summary that names a cause on a low-confidence report falls back to the standard line', () => {
    const row = lawnRow(released({ hidden_findings: [CHINCH, WEEDS], summary: 'This looks like chinch bugs to us.' }));
    const report = buildPublicLawnReport(row);
    expect(report.confidence).toBe('low');
    expect(report.summary).toBe(GENERIC_LOW_CONFIDENCE_SUMMARY);
  });

  // The customer-copy screen (customerCopyViolations) at the page: a stored
  // summary that fails it is left off, as if staff had written none.
  test.each([
    ['a safety and approval claim', 'Our pesticide is pet-safe and EPA-approved.'],
    ['a gate code', 'The gate code is 1234.'],
  ])('a stored summary with %s never reaches the customer page: the model summary stands', (_label, summary) => {
    const report = buildPublicLawnReport(lawnRow(released({ summary })));
    expect(report.summary).toBe(buildPublicLawnReport(lawnRow()).summary);
    expect(report.summary).not.toMatch(/pet-safe|EPA|1234/);
    // With the main finding hidden the model summary is gone too, so nothing shows.
    const hidden = buildPublicLawnReport(lawnRow(released({ hidden_findings: [CHINCH], summary })));
    expect(hidden.summary).toBeNull();
  });

  test('staff wording wins over the dropped model summary when the main finding is hidden', () => {
    const report = buildPublicLawnReport(lawnRow(released({ hidden_findings: [CHINCH], summary: 'Weeds are the main thing we saw.' })));
    expect(report.summary).toBe('Weeds are the main thing we saw.');
  });

  test('a working draft changes nothing on the customer page until it is released', () => {
    const untouched = buildPublicLawnReport(lawnRow());
    const drafted = lawnRow(draft({ hidden_findings: [CHINCH], summary: 'Draft wording.' }));
    expect(buildPublicLawnReport(drafted)).toEqual(untouched);
    // The staff preview reads the same row as if it had been released.
    const preview = buildPublicLawnReport(asIfReleased(drafted));
    expect(names(preview)).toEqual(['weed pressure', 'general lawn stress']);
    expect(preview.summary).toBe('Draft wording.');
  });

  test('a later draft does not change the copy already released', () => {
    const row = lawnRow({ released: { hidden_findings: [WEEDS] }, draft: { hidden_findings: [CHINCH] } });
    expect(names(buildPublicLawnReport(row))).toEqual(['chinch bug activity', 'general lawn stress']);
    expect(names(buildPublicLawnReport(asIfReleased(row)))).toEqual(['weed pressure', 'general lawn stress']);
  });

  test('the model output is not rewritten', () => {
    const row = lawnRow(released({ hidden_findings: [CHINCH], summary: 'Staff wording.' }));
    const before = row.report_contract;
    buildPublicLawnReport(row);
    buildPublicLawnReport(asIfReleased(row));
    expect(row.report_contract).toBe(before);
    expect(JSON.parse(row.report_contract).diagnosis.findings.map((finding) => finding.name)).toEqual([CHINCH, WEEDS, DRY]);
    expect(JSON.parse(row.report_contract).customer_summary).toBe(MODEL_SUMMARY);
  });
});

describe('saving lawn edits', () => {
  test('hides and rewording are stored trimmed and without duplicates', () => {
    expect(planLawn({ hidden_findings: [WEEDS, WEEDS], summary: '  Shorter wording.  ' })).toEqual({
      draft: { hidden_findings: [WEEDS], summary: 'Shorter wording.' },
    });
  });

  test('an empty edit clears the draft', () => {
    expect(planLawn({})).toEqual({ draft: null });
    expect(planLawn({ hidden_findings: [], summary: '   ' })).toEqual({ draft: null });
    expect(planLawn(undefined)).toEqual({ draft: null });
  });

  test('hiding every finding is refused and points staff to the estimate', () => {
    const result = planLawn({ hidden_findings: [CHINCH, WEEDS, DRY] });
    expect(result).toEqual({ error: 'Hiding every finding leaves nothing to report. Send the estimate on its own instead.' });
    // One finding left is enough.
    expect(planLawn({ hidden_findings: [CHINCH, WEEDS] }).draft).toEqual({ hidden_findings: [CHINCH, WEEDS] });
  });

  test.each([
    ['a safety and approval claim', 'Our pesticide is pet-safe and EPA-approved.'],
    ['a gate code', 'The gate code is 1234.'],
    ['a guarantee', 'We guarantee the weeds will be gone in two weeks.'],
  ])('a summary with %s is refused before it is stored', (_label, summary) => {
    expect(planLawn({ summary })).toEqual({ error: 'That wording cannot go to a customer. Reword the summary.' });
    expect(planLawn({ hidden_findings: [WEEDS], summary })).toEqual({ error: 'That wording cannot go to a customer. Reword the summary.' });
  });

  test('a finding that is not on the assessment is refused', () => {
    expect(planLawn({ hidden_findings: ['Fairy ring'] }).error).toMatch(/no longer on this assessment/);
  });

  test.each([
    [{ hidden_findings: 'Chinch bug damage' }, /list of finding names/],
    [{ hidden_findings: [42] }, /list of finding names/],
    [{ summary: { text: 'x' } }, /summary must be text/],
    [{ summary: 'x'.repeat(1001) }, /under 1000 characters/],
  ])('a malformed edit %j is refused', (body, message) => {
    expect(planLawn(body).error).toMatch(message);
  });

  test('the review screen gets each stored finding under its customer label, and the draft', () => {
    const row = lawnRow({ draft: { hidden_findings: [WEEDS], summary: 'Wording.' }, edited_at: '2026-12-20T15:00:00.000Z' });
    expect(describeEdits('lawn', row)).toEqual({
      hidden_findings: [WEEDS],
      summary: 'Wording.',
      summary_max: 1000,
      findings: [
        { name: CHINCH, label: 'chinch bug activity', names: [CHINCH] },
        { name: WEEDS, label: 'weed pressure', names: [WEEDS] },
        { name: DRY, label: 'general lawn stress', names: [DRY] },
      ],
      unreleased: true,
      edited_at: '2026-12-20T15:00:00.000Z',
    });
  });

  test('the link is behind the draft only while the two differ', () => {
    const same = { hidden_findings: [WEEDS, CHINCH], summary: 'Wording.' };
    const reordered = { summary: 'Wording.', hidden_findings: [CHINCH, WEEDS] };
    expect(describeEdits('lawn', lawnRow({ draft: same, released: reordered })).unreleased).toBe(false);
    expect(describeEdits('lawn', lawnRow({ draft: same, released: { hidden_findings: [WEEDS] } })).unreleased).toBe(true);
    expect(describeEdits('lawn', lawnRow({ draft: null, released: same })).unreleased).toBe(true);
    expect(describeEdits('lawn', lawnRow())).toMatchObject({ unreleased: false, hidden_findings: [], summary: '', edited_at: null });
  });
});

const LIBRARY = Object.fromEntries(PEST_LIBRARY.map((entry) => [entry.slug, entry]));
const PRICE = { service_label: 'General Pest Control', basis_note: 'Typical home.', tiers: [{ label: 'Quarterly', monthly: 39, recommended: true }] };

// A low-confidence ghost ant ID: the customer page names only "an ant species".
function pestRow(staffEdits) {
  const contract = buildPestReportContract({
    identification: { entry: LIBRARY['ghost-ant'], category: 'insect', confidence: 'low' },
    observations: ['small pale ants on the counter'],
    distinguishing_features: [],
    alternate_slugs: ['fire-ant'],
  });
  return {
    id: 'pest-1',
    status: 'analyzed',
    report_contract: JSON.stringify(contract),
    pricing_snapshot: JSON.stringify(PRICE),
    contact_snapshot: JSON.stringify({ first_name: 'Pat' }),
    address_snapshot: JSON.stringify({ city: 'Venice' }),
    ...(staffEdits === undefined ? {} : { staff_edits: staffEdits }),
  };
}
const planPest = (body, row = pestRow()) => planDraft({ type: 'pest', row, body, buildPreview: buildPublicPestReport });

describe('pest report with a released correction', () => {
  test('with no correction the low-confidence ID stays generic', () => {
    const report = buildPublicPestReport(pestRow());
    expect(report.identified).toMatchObject({ label: 'an ant species', hedged: true, confidence: 'low' });
    expect(report.pricing.tiers).toHaveLength(1);
  });

  test('a corrected ID names the library entry plainly, with its own copy', () => {
    const report = buildPublicPestReport(pestRow(released({ species_slug: 'ghost-ant' })));
    expect(report.identified).toMatchObject({ label: 'Ghost Ants', hedged: false, confidence: 'high' });
    expect(report.about).toBe(LIBRARY['ghost-ant'].customer_blurb);
    // Same service as the snapshot was priced for, so the price stays.
    expect(report.pricing.tiers).toHaveLength(1);
  });

  test('an inspection-first pest stays hedged after a correction, and a price for another service is withheld', () => {
    const report = buildPublicPestReport(pestRow(released({ species_slug: 'subterranean-termite' })));
    expect(report.identified).toMatchObject({ label: 'Subterranean Termite Activity', hedged: true });
    expect(report.urgency).toBe(LIBRARY['subterranean-termite'].urgency);
    expect(report.safety.structural_threat).toBe(true);
    expect(report.recommendation).toMatchObject({ service_label: 'Termite Protection', inspection_required: true });
    expect(report.recommendation.note).toMatch(/only an in-person inspection can confirm/);
    expect(report.pricing).toBeNull();
  });

  test('correcting to something that is not a pest drops the recommendation', () => {
    const report = buildPublicPestReport(pestRow(released({ species_slug: 'lovebug' })));
    expect(report).toMatchObject({ not_a_pest: true, recommendation: null, next_step: null, pricing: null });
  });

  test('a working draft changes nothing on the customer page until it is released', () => {
    const drafted = pestRow(draft({ species_slug: 'subterranean-termite' }));
    expect(buildPublicPestReport(drafted)).toEqual(buildPublicPestReport(pestRow()));
    expect(buildPublicPestReport(asIfReleased(drafted)).identified.label).toBe('Subterranean Termite Activity');
  });

  test('a stored slug outside the library is ignored, and the model output is not rewritten', () => {
    const row = pestRow(released({ species_slug: 'dragon' }));
    const before = row.report_contract;
    expect(buildPublicPestReport(row)).toEqual(buildPublicPestReport(pestRow()));
    buildPublicPestReport(pestRow(released({ species_slug: 'subterranean-termite' })));
    expect(row.report_contract).toBe(before);
    expect(JSON.parse(row.report_contract).identification).toMatchObject({ slug: 'ghost-ant', confidence: 'low' });
  });
});

describe('saving a pest correction', () => {
  test('a pest from the library is stored by its slug', () => {
    expect(planPest({ species_slug: 'fire-ant' })).toEqual({ draft: { species_slug: 'fire-ant' } });
  });

  test('a pest outside the library is refused', () => {
    expect(planPest({ species_slug: 'dragon' })).toEqual({ error: 'Pick a pest from the list.' });
    expect(planPest({ species_slug: 'Ghost Ants' })).toEqual({ error: 'Pick a pest from the list.' });
    expect(planPest({ species_slug: { slug: 'ghost-ant' } })).toEqual({ error: 'Pick a pest from the list.' });
  });

  test('an empty correction clears the draft', () => {
    expect(planPest({})).toEqual({ draft: null });
    expect(planPest({ species_slug: null })).toEqual({ draft: null });
  });

  test('the review screen gets the whole library to pick from, and the draft', () => {
    const described = describeEdits('pest', pestRow({ draft: { species_slug: 'fire-ant' } }));
    expect(described.species_slug).toBe('fire-ant');
    expect(described.unreleased).toBe(true);
    expect(described.options).toHaveLength(PEST_LIBRARY.length);
    expect(described.options).toContainEqual({ slug: 'ghost-ant', label: 'Ghost Ants' });
    expect(Object.keys(described.options[0])).toEqual(['slug', 'label']);
  });
});

test('a type with no customer report has nothing to edit', () => {
  expect(describeEdits('tree_shrub', {})).toBeNull();
  expect(planDraft({ type: 'tree_shrub', row: {}, body: {}, buildPreview: () => null })).toEqual({
    error: 'This assessment has no customer report to edit.',
  });
});
