// Customer reports carry no score, rating or score trend (owner 2026-12-22). The saved
// scores stay in the database. Replaces lawn-photo-zone-pairing.db.test.js: the report's
// scored before/after block it covered is gone (the pairing rule itself is unit tested in
// lawn-visit-input.test.js).
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.mock('../services/photos', () => ({
  CUSTOMER_DWELL_TTL_SECONDS: 60,
  getViewUrl: jest.fn((s3Key) => Promise.resolve(s3Key)),
}));

const { createLawnHistoryDb, fixture } = require('./helpers/lawn-history-db');
const { buildLawnAssessmentReportData } = require('../services/service-report/report-data');
const { dropLawnScores } = require('../services/service-report/report-without-scores');

describeDb('the lawn report payload', () => {
  let owned;
  let knex;
  beforeAll(async () => { owned = await createLawnHistoryDb(); knex = owned.knex; });
  afterAll(async () => { if (owned) await owned.dispose(); });

  test('two scored visits: no number, first-visit score, trend or scored photo pair leaves, and the saved row is untouched', async () => {
    const f = await fixture(knex);
    await f.assessment(await f.visit(-10));
    const visit = await f.visit(-1);
    const record = await f.record(visit);
    const saved = await f.assessment(visit, { service_record_id: record.id });
    await knex('lawn_assessment_photos').insert({
      assessment_id: saved.id, customer_id: f.customerId, s3_key: 'front', zone: 'front', customer_visible: true,
    });
    const report = await buildLawnAssessmentReportData({ ...record, service_line: 'lawn' }, 'lawn', knex, { propertyHistoryEnabled: false });
    dropLawnScores(report);
    expect(report.assessmentId).toBe(saved.id);
    expect(report.photos).toHaveLength(1);
    expect(report.photos[0]).not.toHaveProperty('scores');
    for (const key of ['initialScores', 'trend', 'trendSummary', 'beforeAfter']) expect(report).not.toHaveProperty(key);
    expect(Object.values(report.scores).filter((value) => typeof value === 'number')).toEqual([]);
    const row = await knex('lawn_assessments').where({ id: saved.id }).first();
    expect(row).toEqual(saved);
  });
});
