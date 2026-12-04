const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const { createLawnHistoryDb, fixture } = require('./helpers/lawn-history-db');
const history = require('../services/lawn-assessment-history');
const { installConfirmedBaseline, resetBaseline, assessInsertFields, linkAssessmentServiceRecord } = require('../services/lawn-assessment');

describeDb('confirmed lawn baseline transactions', () => {
  let owned;
  let knex;
  beforeAll(async () => { owned = await createLawnHistoryDb(); knex = owned.knex; });
  afterAll(async () => { if (owned) await owned.dispose(); });
  const confirm = (row, updateData = {}) => installConfirmedBaseline({ assessmentId: row.id, updateData }, { knex });

  test('concurrent confirms leave one flag on the canonical installed row', async () => {
    const f = await fixture(knex);
    const visit = await f.visit();
    const a = await f.assessment(visit, { confirmed_by_tech: false });
    const b = await f.assessment(visit, { confirmed_by_tech: false });
    await Promise.all([confirm(a, { confirmed_at: new Date('2030-01-01T00:00:00Z') }), confirm(b, { confirmed_at: new Date('2000-01-01T00:00:00Z') })]);
    const installed = await history.installedForVisit({ customerId: f.customerId, serviceId: visit.id }, knex);
    const flags = await knex('lawn_assessments').where({ customer_id: f.customerId, is_baseline: true });
    expect(flags.map((row) => row.id)).toEqual([installed.id]);
    const latestTimestamp = await knex('lawn_assessments').where({ customer_id: f.customerId }).orderBy('confirmed_at', 'desc').first();
    expect(installed.id).toBe(latestTimestamp.id);
    expect(new Date(installed.confirmed_at).getTime()).toBeLessThan(Date.now() + 1000);
    expect(new Date(installed.confirmed_at).getTime()).toBeGreaterThan(Date.now() - 10000);
  });

  test('score scale 2: the first scale-2 confirm takes its own baseline and leaves the scale-1 flag, so an earlier report keeps its history identity', async () => {
    const f = await fixture(knex);
    const oldVisit = await f.visit(-40);
    const newVisit = await f.visit(-5);
    const old = await f.assessment(oldVisit, { confirmed_by_tech: false });
    await confirm(old);
    const next = await f.assessment(newVisit, { confirmed_by_tech: false, score_scale: 2 });
    const identityOf = async (row) => (await history.historyForAssessment(await knex('lawn_assessments').where({ id: row.id }).first(), { knex })).identity;
    const before = await identityOf(old);
    expect((await confirm(next)).is_baseline).toBe(true);
    expect((await knex('lawn_assessments').where({ id: old.id }).first()).is_baseline).toBe(true);
    expect(await identityOf(old)).toBe(before);
    const scale2 = await history.historyForAssessment(await knex('lawn_assessments').where({ id: next.id }).first(), { knex });
    expect(scale2.rows.map((row) => row.id)).toEqual([next.id]);
    expect(scale2.isBaseline).toBe(true);
  });

  test('out-of-order first-visit confirmation takes baseline from the later visit', async () => {
    const f = await fixture(knex);
    const later = await f.assessment(await f.visit(-5), { confirmed_by_tech: false });
    const earlier = await f.assessment(await f.visit(-20), { confirmed_by_tech: false });
    expect((await confirm(later)).is_baseline).toBe(true);
    expect((await confirm(earlier)).is_baseline).toBe(true);
    expect((await knex('lawn_assessments').where({ id: later.id }).first()).is_baseline).toBe(false);
  });

  test('unlinked retake does not take the flag from the record-linked installed row', async () => {
    const f = await fixture(knex);
    const visit = await f.visit();
    const record = await f.record(visit);
    const a = await f.assessment(visit, { service_record_id: record.id });
    await confirm(a);
    const b = await f.assessment(visit, { confirmed_by_tech: false });
    expect((await confirm(b)).is_baseline).toBe(false);
    expect((await knex('lawn_assessments').where({ id: a.id }).first()).is_baseline).toBe(true);
    // The existing post-confirm backlink installs B into the record group.
    // Its baseline must change in the same commit as that priority change.
    const linked = await linkAssessmentServiceRecord({ assessment: b, serviceRecordId: record.id }, { knex });
    expect(linked.is_baseline).toBe(true);
    expect((await history.installedForVisit({ customerId: f.customerId, serviceId: visit.id }, knex)).id).toBe(b.id);
    expect((await knex('lawn_assessments').where({ id: a.id }).first()).is_baseline).toBe(false);
  });

  test('reset and confirmation serialize; reconfirming an old visit preserves the active reset', async () => {
    const f = await fixture(knex);
    const earlier = await f.assessment(await f.visit(-20), { confirmed_by_tech: false });
    const later = await f.assessment(await f.visit(-5), { confirmed_by_tech: false });
    await confirm(earlier);
    await Promise.all([
      resetBaseline(f.customerId, 'fixture', 'Fixture reset', { knex, propertyId: f.property.id, propertyHistoryEnabled: true }),
      confirm(later),
    ]);
    const reset = await knex('lawn_baseline_resets').where({ customer_id: f.customerId }).first();
    expect(reset).toBeTruthy();
    // If reset won, no replacement existed, so its new window starts today.
    const expected = reset.new_baseline_id ? later.id : null;
    await confirm(earlier);
    const flags = await knex('lawn_assessments').where({ customer_id: f.customerId, is_baseline: true });
    expect(flags.map((row) => row.id)).toEqual(expected ? [expected] : []);
    expect((await history.historyForAssessment(later, { knex })).rows.map((row) => row.id)).toEqual([earlier.id, later.id]);
  });

  test('reset with no replacement assigns the next confirmed visit as baseline', async () => {
    const f = await fixture(knex);
    const old = await f.assessment(await f.visit(-20));
    await confirm(old);
    await resetBaseline(f.customerId, 'fixture', 'Fixture reset', { knex, propertyId: f.property.id, propertyHistoryEnabled: true });
    const next = await f.assessment(await f.visit(0), { confirmed_by_tech: false });
    expect((await confirm(next)).is_baseline).toBe(true);
    expect((await knex('lawn_assessments').where({ id: old.id }).first()).is_baseline).toBe(false);
  });

  test.each([true, false])('same-day empty reset clears the live baseline and preserves the earlier report (scoped=%s)', async (scoped) => {
    const f = await fixture(knex);
    const old = await f.assessment(await f.visit(0), { confirmed_by_tech: false });
    await confirm(old);
    const result = await resetBaseline(f.customerId, 'fixture', 'Fixture reset', {
      knex, propertyId: scoped ? f.property.id : undefined, propertyHistoryEnabled: true,
    });
    expect(result).toEqual({ oldBaselineId: old.id, newBaselineId: undefined });
    expect(await knex('lawn_assessments').where({ customer_id: f.customerId, is_baseline: true })).toEqual([]);
    expect(await history.latestForCustomer(f.customerId, {}, knex)).toEqual([]);
    expect((await history.historyForAssessment(old, { knex })).rows.map((row) => row.id)).toEqual([old.id]);
    const next = await f.assessment(await f.visit(0), { confirmed_by_tech: false });
    expect((await confirm(next)).is_baseline).toBe(true);
    expect((await history.latestForCustomer(f.customerId, {}, knex)).map((row) => row.id)).toEqual([next.id]);
    expect((await history.historyForAssessment(next, { knex })).rows.map((row) => row.id)).toEqual([next.id]);
    expect((await history.historyForAssessment(old, { knex, pinned: true })).current.id).toBe(old.id);
  });

  test.each([true, false])('empty-history reset records null baselines and permits the next confirm (scoped=%s)', async (scoped) => {
    const f = await fixture(knex);
    await expect(resetBaseline(f.customerId, 'fixture', 'Fixture reset', {
      knex, propertyId: scoped ? f.property.id : undefined, propertyHistoryEnabled: true,
    })).resolves.toEqual({ oldBaselineId: undefined, newBaselineId: undefined });
    const reset = await knex('lawn_baseline_resets').where({ customer_id: f.customerId }).first();
    expect(reset).toMatchObject({ property_id: scoped ? f.property.id : null, old_baseline_id: null, new_baseline_id: null });
    const next = await f.assessment(await f.visit(0), { confirmed_by_tech: false });
    expect((await confirm(next)).is_baseline).toBe(true);
  });

  test('a move during assessment invalidates a sole-property fallback at confirmation', async () => {
    const f = await fixture(knex);
    const visit = await f.visit(-1, { property_id: null });
    const assessment = await f.assessment(visit, { property_id: f.property.id, confirmed_by_tech: false });
    await knex('property_preferences').insert({ customer_id: f.customerId, irrigation_home_changed_at: new Date() });
    const confirmed = await confirm(assessment);
    expect(confirmed.property_id).toBeNull();
    expect(confirmed.is_baseline).toBe(false);
    const fields = await assessInsertFields({ customerId: f.customerId, scheduledService: visit, preAnalysisMoveStamp: null, premiseProven: true }, knex);
    expect(fields.property_id).toBeNull();
  });

  test('explicit visit property survives a move, while another customer property is refused', async () => {
    const f = await fixture(knex);
    const visit = await f.visit();
    const assessment = await f.assessment(visit, { property_id: null, confirmed_by_tech: false });
    await knex('property_preferences').insert({ customer_id: f.customerId, irrigation_home_changed_at: new Date() });
    expect((await confirm(assessment)).property_id).toBe(f.property.id);
    const other = await fixture(knex);
    await expect(resetBaseline(f.customerId, 'fixture', 'Fixture reset', { knex, propertyId: other.property.id, propertyHistoryEnabled: true })).rejects.toThrow('Property does not belong');
  });

  test('sole-property fallback requires compatible premise evidence', async () => {
    const f = await fixture(knex);
    const visit = await f.visit(-1, { property_id: null });
    expect((await assessInsertFields({ customerId: f.customerId, scheduledService: visit, premiseProven: true }, knex)).property_id).toBe(f.property.id);
    expect((await assessInsertFields({ customerId: f.customerId, scheduledService: { ...visit, service_address_line1: '999 Different Street' }, premiseProven: true }, knex)).property_id).toBeNull();
    expect((await assessInsertFields({ customerId: f.customerId, premiseProven: false }, knex)).property_id).toBeNull();
  });

  test('prior context refuses an incompatible visit and a standalone multi-property scope', async () => {
    const f = await fixture(knex);
    const previous = await f.assessment(await f.visit(-20));
    const visit = await f.visit(-1, { property_id: null });
    const args = { customerId: f.customerId, scheduledService: visit, throughVisitDate: require('../utils/datetime-et').etCalendarDayOf(visit.scheduled_date) };
    expect((await history.historyBeforeVisit(args, knex)).previous.id).toBe(previous.id);
    expect((await history.historyBeforeVisit({ ...args, scheduledService: { ...visit, service_address_line1: '999 Different Street' } }, knex)).previous).toBeNull();
    await knex('customer_properties').insert({ customer_id: f.customerId });
    expect((await history.historyBeforeVisit({ ...args, scheduledService: null }, knex)).previous).toBeNull();
  });

  describe('auto-reset pre-tech-scoring AI baseline on first tech-scored visit (owner 2026-12-04)', () => {
    const confirmTech = (row, updateData = {}) => installConfirmedBaseline(
      { assessmentId: row.id, updateData, autoResetPreTechBaseline: true },
      { knex },
    );

    async function insertRun(assessmentRow, { status = 'complete', reconciliation = {} } = {}) {
      await knex('lawn_assessment_runs').insert({
        assessment_id: assessmentRow.id,
        customer_id: assessmentRow.customer_id,
        service_id: assessmentRow.service_id,
        status,
        prompt_version: status === 'tech_scored' ? 'tech-scored-v1' : 'lawn-visit-v1-scale2',
        context_hash: '0'.repeat(64),
        reconciliation: JSON.stringify(reconciliation),
      });
    }

    test('first tech-scored visit resets prior scale-2 AI baseline, becomes Baseline #1, leaves old report intact, and Visit #2 compares against Visit #1', async () => {
      const f = await fixture(knex);
      const aiVisit = await f.visit(-30);
      const aiRow = await f.assessment(aiVisit, { confirmed_by_tech: false, score_scale: 2, overall_score: 91 });
      await insertRun(aiRow, { status: 'complete', reconciliation: {} });
      await confirm(aiRow);

      // Before the next visit confirms, customer keeps their existing AI history visible
      expect((await history.latestForCustomer(f.customerId, {}, knex)).map((r) => r.id)).toEqual([aiRow.id]);

      const techVisit1 = await f.visit(0);
      const techRow1 = await f.assessment(techVisit1, { confirmed_by_tech: false, score_scale: 2, overall_score: 68 });
      await insertRun(techRow1, { status: 'tech_scored', reconciliation: { score_source: 'tech' } });
      const confirmed1 = await confirmTech(techRow1);
      expect(confirmed1.is_baseline).toBe(true);
      expect((await knex('lawn_assessments').where({ id: aiRow.id }).first()).is_baseline).toBe(false);

      const resetsAfter1 = await knex('lawn_baseline_resets').where({ customer_id: f.customerId });
      expect(resetsAfter1).toHaveLength(1);
      expect(resetsAfter1[0]).toMatchObject({
        property_id: f.property.id,
        old_baseline_id: aiRow.id,
        new_baseline_id: techRow1.id,
        reset_by: history.TECH_SCORING_AUTO_RESET_BY,
      });

      // Tech visit #1 is Baseline #1 with no prior delta; older AI report keeps its own history
      const h1 = await history.historyForAssessment(confirmed1, { knex });
      expect(h1.rows.map((r) => r.id)).toEqual([techRow1.id]);
      expect(h1.previous).toBeNull();
      expect(h1.isBaseline).toBe(true);
      const oldReport = await history.historyForAssessment(await knex('lawn_assessments').where({ id: aiRow.id }).first(), { knex });
      expect(oldReport.rows.map((r) => r.id)).toEqual([aiRow.id]);

      // Idempotency: re-confirming techRow1 never inserts a duplicate reset
      await confirmTech(techRow1);
      expect(await knex('lawn_baseline_resets').where({ customer_id: f.customerId })).toHaveLength(1);

      // Visit #2 (tech-scored) must NOT reset again and must compare cleanly against Visit #1
      const techVisit2 = await f.visit(14);
      const techRow2 = await f.assessment(techVisit2, { confirmed_by_tech: false, score_scale: 2, overall_score: 76 });
      await insertRun(techRow2, { status: 'tech_scored', reconciliation: { score_source: 'tech' } });
      const confirmed2 = await confirmTech(techRow2);
      expect(confirmed2.is_baseline).toBe(false);
      expect(await knex('lawn_baseline_resets').where({ customer_id: f.customerId })).toHaveLength(1);
      const h2 = await history.historyForAssessment(confirmed2, { knex });
      expect(h2.rows.map((r) => r.id)).toEqual([techRow1.id, techRow2.id]);
      expect(h2.previous.id).toBe(techRow1.id);
      expect(h2.baseline.id).toBe(techRow1.id);
    });

    test('same-day earlier AI visit and next-day tech confirm both start cleanly as Baseline #1', async () => {
      // Case A: same-day earlier AI visit followed by tech-scored visit
      const f1 = await fixture(knex);
      const sameDayAi = await f1.assessment(await f1.visit(0), { confirmed_by_tech: false, score_scale: 2 });
      await insertRun(sameDayAi, { status: 'complete' });
      await confirm(sameDayAi);
      const sameDayTech = await f1.assessment(await f1.visit(0), { confirmed_by_tech: false, score_scale: 2 });
      await insertRun(sameDayTech, { status: 'tech_scored', reconciliation: { score_source: 'tech' } });
      const confirmedSameDay = await confirmTech(sameDayTech);
      expect(confirmedSameDay.is_baseline).toBe(true);
      expect((await history.historyForAssessment(confirmedSameDay, { knex })).rows.map((r) => r.id)).toEqual([sameDayTech.id]);
      expect((await history.historyForAssessment(await knex('lawn_assessments').where({ id: sameDayAi.id }).first(), { knex })).rows.map((r) => r.id)).toEqual([sameDayAi.id]);

      // Case B: yesterday's visit confirmed today (next-day confirm)
      const f2 = await fixture(knex);
      const oldAi = await f2.assessment(await f2.visit(-25), { confirmed_by_tech: false, score_scale: 2 });
      await insertRun(oldAi, { status: 'complete' });
      await confirm(oldAi);
      const yesterdayTech = await f2.assessment(await f2.visit(-1), { confirmed_by_tech: false, score_scale: 2 });
      await insertRun(yesterdayTech, { status: 'tech_scored', reconciliation: { score_source: 'tech' } });
      const confirmedNextDay = await confirmTech(yesterdayTech);
      expect(confirmedNextDay.is_baseline).toBe(true);
      const hNextDay = await history.historyForAssessment(confirmedNextDay, { knex });
      expect(hNextDay.rows.map((r) => r.id)).toEqual([yesterdayTech.id]);
      expect(hNextDay.previous).toBeNull();
      expect((await history.latestForCustomer(f2.customerId, {}, knex)).map((r) => r.id)).toEqual([yesterdayTech.id]);
    });

    test('skips auto-reset for scale-1-only history, empty history, AI-scored confirms, and backdated visits older than a newer confirmed visit', async () => {
      // Scale-1-only prior baseline: sameScoreScale already isolates scale-2; zero reset rows, scale-1 flag untouched
      const f1 = await fixture(knex);
      const scale1 = await f1.assessment(await f1.visit(-40), { confirmed_by_tech: false, score_scale: null });
      await confirm(scale1);
      const scale2Tech = await f1.assessment(await f1.visit(0), { confirmed_by_tech: false, score_scale: 2 });
      await insertRun(scale2Tech, { status: 'tech_scored', reconciliation: { score_source: 'tech' } });
      expect((await confirmTech(scale2Tech)).is_baseline).toBe(true);
      expect(await knex('lawn_baseline_resets').where({ customer_id: f1.customerId })).toEqual([]);
      expect((await knex('lawn_assessments').where({ id: scale1.id }).first()).is_baseline).toBe(true);

      // Backdated visit older than an existing confirmed AI visit: never auto-resets
      const f2 = await fixture(knex);
      const newerAi = await f2.assessment(await f2.visit(-5), { confirmed_by_tech: false, score_scale: 2 });
      await insertRun(newerAi, { status: 'complete' });
      await confirm(newerAi);
      const olderBackdated = await f2.assessment(await f2.visit(-20), { confirmed_by_tech: false, score_scale: 2 });
      await insertRun(olderBackdated, { status: 'tech_scored', reconciliation: { score_source: 'tech' } });
      await confirmTech(olderBackdated);
      expect(await knex('lawn_baseline_resets').where({ customer_id: f2.customerId })).toEqual([]);
    });
  });
});
