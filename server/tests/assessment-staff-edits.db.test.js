// Staff edits to a photo assessment's customer report, through PostgreSQL and
// the real routes: the save, the release with the link, and what the public
// report page then serves. Synthetic rows only, each test in a transaction
// that is rolled back.
// Skips without DATABASE_URL (CI runs it against the migrated database).
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  db.raw = (...args) => mockPg.raw(...args);
  Object.defineProperty(db, 'fn', { get: () => mockPg.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockTechId = '11111111-2222-4333-8444-555555555555';
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = mockTechId; next(); },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
// No message leaves the test: the email sender is a stub that reports success.
const mockSendEmail = jest.fn(async () => ({ ok: true }));
jest.mock('../services/assessment-report-email', () => ({
  sendAssessmentReportEmail: (...args) => mockSendEmail(...args),
  TYPE_LABELS: { lawn: 'Lawn Assessment', pest: 'Pest Identification Report' },
}));
jest.mock('../services/photos', () => ({ getViewUrl: jest.fn(async () => 'https://signed.example/url') }));
jest.mock('../utils/funnel-photos', () => ({ storeFunnelPhotos: jest.fn(async () => {}) }));

const knex = require('knex');
const express = require('express');
const { buildDiagnosticReportContract } = require('../services/lawn-diagnostic-report');
const { deriveOverallScore } = require('../services/lawn-diagnostic-analyze');
const { buildPestReportContract, PEST_LIBRARY } = require('../services/pest-identification');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
let database;
let mockPg;
let server;
let baseUrl;

const CHINCH = 'Chinch bug damage';
const WEEDS = 'Broadleaf weeds';
const MODEL_SUMMARY = 'The photos show chinch bug damage along the sunny edge, with some broadleaf weeds mixed in.';
const LAWN_CONTRACT = {
  ...buildDiagnosticReportContract({
    photos: [{ photo_id: 'photo-1', quality: 'adequate', limitations: [] }],
    findings: [
      { name: CHINCH, confidence: 'high', severity: 'severe' },
      { name: WEEDS, confidence: 'moderate', severity: 'moderate' },
    ],
    products: [],
    compliance: {},
    seasonal_context: '',
  }),
  customer_summary: MODEL_SUMMARY,
};
const GHOST_ANT = PEST_LIBRARY.find((entry) => entry.slug === 'ghost-ant');
const PEST_CONTRACT = buildPestReportContract({
  identification: { entry: GHOST_ANT, category: 'insect', confidence: 'low' },
  observations: ['small pale ants on the counter'],
  distinguishing_features: [],
  alternate_slugs: [],
});

// Already viewed, so the public read fires no view stamp after the response.
const BASE_ROW = { mode: 'prospect', status: 'analyzed', source: 'admin', report_first_viewed_at: new Date() };
async function addLawn(over = {}) {
  const [row] = await mockPg('lawn_diagnostics').insert({
    ...BASE_ROW,
    report_contract: JSON.stringify(LAWN_CONTRACT),
    overall_score: deriveOverallScore(LAWN_CONTRACT, null),
    ai_summary: MODEL_SUMMARY,
    contact_snapshot: JSON.stringify({ first_name: 'Pat' }),
    ...over,
  }).returning('*');
  return row;
}
async function addPest(over = {}) {
  const [row] = await mockPg('pest_identifications').insert({
    ...BASE_ROW,
    report_contract: JSON.stringify(PEST_CONTRACT),
    species_slug: 'ghost-ant',
    category: 'insect',
    contact_snapshot: JSON.stringify({ first_name: 'Pat' }),
    ...over,
  }).returning('*');
  return row;
}
const stored = (table, id) => mockPg(table).where({ id }).first();
const admin = (path) => `${baseUrl}/api/admin/photo-assessments/${path}`;
async function post(path, body) {
  const res = await fetch(admin(path), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  return { status: res.status, body: await res.json() };
}
const detail = async (path) => (await fetch(admin(path))).json();
const tokenOf = (reportUrl) => reportUrl.split('/').pop();
async function publicReport(kind, token) {
  const res = await fetch(`${baseUrl}/api/public/${kind}/${token}`);
  return { status: res.status, report: (await res.json()).report };
}
const names = (report) => report.findings.map((finding) => finding.name);

describeDb('assessment staff edits (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockPg = database;
    const app = express();
    app.use(express.json());
    app.use('/api/admin/photo-assessments', require('../routes/admin-photo-assessments'));
    app.use('/api/public/lawn-diagnostic', require('../routes/public-lawn-diagnostic'));
    app.use('/api/public/pest-identifier', require('../routes/public-pest-identifier'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(async () => { mockSendEmail.mockClear(); mockPg = await database.transaction(); });
  afterEach(async () => { const trx = mockPg; mockPg = database; await trx.rollback(); });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  test('a lawn edit reaches the customer page only when the link is released, and later edits wait for the next release', async () => {
    const row = await addLawn();

    const saved = await post(`lawn/${row.id}/edits`, { hidden_findings: [CHINCH], summary: 'Weeds are the main thing we saw.' });
    expect(saved.status).toBe(200);
    expect(saved.body.edits).toMatchObject({ hidden_findings: [CHINCH], summary: 'Weeds are the main thing we saw.', unreleased: true });
    const afterSave = await stored('lawn_diagnostics', row.id);
    expect(afterSave.staff_edits.draft).toEqual({ hidden_findings: [CHINCH], summary: 'Weeds are the main thing we saw.' });
    expect(afterSave.staff_edits.released).toBeUndefined();
    expect(afterSave.staff_edits.edited_by).toBe(mockTechId);
    expect(Number.isNaN(Date.parse(afterSave.staff_edits.edited_at))).toBe(false);
    expect(afterSave.status).toBe('analyzed');

    // Staff review the working draft before anything is out.
    const reviewed = await detail(`lawn/${row.id}`);
    expect(names(reviewed.customer_preview)).toEqual(['weed pressure']);
    expect(reviewed.customer_preview.summary).toBe('Weeds are the main thing we saw.');
    expect(reviewed.edits.unreleased).toBe(true);

    const link = await post(`lawn/${row.id}/generate-link`);
    expect(link.status).toBe(200);
    const token = tokenOf(link.body.reportUrl);
    const afterRelease = await stored('lawn_diagnostics', row.id);
    expect(afterRelease.staff_edits.released).toEqual(afterRelease.staff_edits.draft);
    expect(afterRelease.status).toBe('sent');
    const first = await publicReport('lawn-diagnostic', token);
    expect(first.status).toBe(200);
    expect(names(first.report)).toEqual(['weed pressure']);
    expect(first.report).toMatchObject({ summary: 'Weeds are the main thing we saw.', overall_status: 'Keep an eye on it' });
    expect((await detail(`lawn/${row.id}`)).edits.unreleased).toBe(false);

    // A later edit (here: clearing them) does not change the page already out.
    const cleared = await post(`lawn/${row.id}/edits`, {});
    expect(cleared.body.edits).toMatchObject({ hidden_findings: [], summary: '', unreleased: true });
    const afterClear = await stored('lawn_diagnostics', row.id);
    expect(afterClear.staff_edits.draft).toBeNull();
    expect(afterClear.staff_edits.released).toEqual({ hidden_findings: [CHINCH], summary: 'Weeds are the main thing we saw.' });
    expect((await publicReport('lawn-diagnostic', token)).report).toEqual(first.report);
    expect(names((await detail(`lawn/${row.id}`)).customer_preview)).toEqual(['chinch bug activity', 'weed pressure']);

    // Sending again releases the current draft: back to the model's report.
    const resent = await post(`lawn/${row.id}/send-report`, { email: 'pat@example.invalid' });
    expect(resent.status).toBe(200);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(tokenOf(resent.body.reportUrl)).toBe(token);
    const second = await publicReport('lawn-diagnostic', token);
    expect(names(second.report)).toEqual(['chinch bug activity', 'weed pressure']);
    expect(second.report).toMatchObject({ summary: MODEL_SUMMARY, overall_status: 'Needs attention' });

    // The model's output was never rewritten along the way.
    const final = await stored('lawn_diagnostics', row.id);
    expect(final.report_contract).toEqual(row.report_contract);
    expect(final.ai_summary).toBe(MODEL_SUMMARY);
    expect(final.overall_score).toBe(row.overall_score);
  });

  test('a report with no edits releases exactly as before', async () => {
    const row = await addLawn();
    const link = await post(`lawn/${row.id}/generate-link`);
    const after = await stored('lawn_diagnostics', row.id);
    expect(after.staff_edits).toBeNull();
    const { report } = await publicReport('lawn-diagnostic', tokenOf(link.body.reportUrl));
    expect(names(report)).toEqual(['chinch bug activity', 'weed pressure']);
    expect(report.summary).toBe(MODEL_SUMMARY);
  });

  test('a corrected pest ID is released with the link, and a pest outside the library is refused', async () => {
    const row = await addPest();
    const refused = await post(`pest/${row.id}/edits`, { species_slug: 'dragon' });
    expect(refused).toEqual({ status: 400, body: { error: 'Pick a pest from the list.' } });
    expect((await stored('pest_identifications', row.id)).staff_edits).toBeNull();

    const saved = await post(`pest/${row.id}/edits`, { species_slug: 'subterranean-termite' });
    expect(saved.body.edits).toMatchObject({ species_slug: 'subterranean-termite', unreleased: true });
    expect((await detail(`pest/${row.id}`)).customer_preview.identified.label).toBe('Subterranean Termite Activity');

    const link = await post(`pest/${row.id}/generate-link`);
    const token = tokenOf(link.body.reportUrl);
    const { status, report } = await publicReport('pest-identifier', token);
    expect(status).toBe(200);
    expect(report.identified).toMatchObject({ label: 'Subterranean Termite Activity', hedged: true });
    expect(report.recommendation).toMatchObject({ service_label: 'Termite Protection', inspection_required: true });

    // A later correction waits for the next release.
    await post(`pest/${row.id}/edits`, { species_slug: 'fire-ant' });
    expect((await publicReport('pest-identifier', token)).report).toEqual(report);

    const final = await stored('pest_identifications', row.id);
    expect(final.staff_edits.draft).toEqual({ species_slug: 'fire-ant' });
    expect(final.staff_edits.released).toEqual({ species_slug: 'subterranean-termite' });
    expect(final.report_contract).toEqual(row.report_contract);
    expect(final.species_slug).toBe('ghost-ant');
  });

  test('refused edits write nothing', async () => {
    const live = await addLawn();
    const allHidden = await post(`lawn/${live.id}/edits`, { hidden_findings: [CHINCH, WEEDS] });
    expect(allHidden).toEqual({
      status: 400,
      body: { error: 'Hiding every finding leaves nothing to report. Send the estimate on its own instead.' },
    });
    const archived = await addLawn({ status: 'archived' });
    expect((await post(`lawn/${archived.id}/edits`, { hidden_findings: [WEEDS] })).status).toBe(409);
    // A website visitor who has not unlocked the report yet: nothing to release, nothing to edit.
    const unclaimed = await addLawn({ source: 'public_funnel' });
    expect((await post(`lawn/${unclaimed.id}/edits`, { hidden_findings: [WEEDS] })).status).toBe(409);
    for (const row of [live, archived, unclaimed]) {
      expect((await stored('lawn_diagnostics', row.id)).staff_edits).toBeNull();
    }
  });
});
