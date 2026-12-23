// The photo slider at the top of the lawn and tree & shrub reports (owner 2026-12-22): which photos it shows, read from
// a real database. Photos decide, never a score.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const { createLawnHistoryDb, fixture } = require('./helpers/lawn-history-db');
const { photoVisitsForAssessment, historyForAssessment } = require('../services/lawn-assessment-history');
const { COOL_SEASON_NOTE, loadLawnSlider, loadTreeShrubSlider, flagSliderPhoto } = require('../services/progress-slider');

const signUrl = async (key) => `https://signed.example/${key}?sig=${Math.random()}`;
const NO_SCORES = { turf_density: null, weed_suppression: null, color_health: null, stress_damage: null };

describeDb('progress slider', () => {
  let owned;
  let knex;
  beforeAll(async () => {
    owned = await createLawnHistoryDb();
    knex = owned.knex;
    for (const table of ['service_photos', 'tree_shrub_assessments']) {
      await knex.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING DEFAULTS)', [owned.schema, table, table]);
    }
  });
  afterAll(async () => { if (owned) await owned.dispose(); });

  async function lawnVisit(f, date, { zone = 'front', photo = {}, ...changes } = {}) {
    const row = await f.assessment(await f.visit(0, { scheduled_date: date }), { service_date: date, ...changes });
    if (zone) {
      await knex('lawn_assessment_photos').insert({
        assessment_id: row.id, customer_id: f.customerId, s3_key: `${date}-${zone}`, zone, customer_visible: true, ...photo,
      });
    }
    return row;
  }
  async function lawnSlider(row, options = {}) {
    const visits = await photoVisitsForAssessment(row, { knex });
    return loadLawnSlider({ visits, knex, signUrl, readVisitLights: async () => new Map(), ...options });
  }
  const dates = (slider) => (slider ? slider.frames.map((frame) => frame.date) : null);

  test('a visit with no scores, and one on the old score scale, both count', async () => {
    const f = await fixture(knex);
    await lawnVisit(f, '2026-10-12', { score_scale: null });
    await lawnVisit(f, '2026-11-10', { score_scale: 2, ...NO_SCORES });
    const last = await lawnVisit(f, '2026-12-09', { score_scale: 2 });
    expect(dates(await lawnSlider(last))).toEqual(['2026-10-12', '2026-11-10', '2026-12-09']);
    // the score history still drops the visit on the other scale: only the photos stopped depending on it
    const scored = await historyForAssessment(last, { knex });
    expect(scored.rows.map((row) => String(row.service_date.toISOString?.() || row.service_date).slice(0, 10))).not.toContain('2026-10-12');
  });

  test('only a photo labelled Front since the labels began: no other spot, no hidden or older photo', async () => {
    const f = await fixture(knex);
    await lawnVisit(f, '2026-09-20');
    await lawnVisit(f, '2026-10-12', { zone: 'back' });
    await lawnVisit(f, '2026-10-20', { zone: null });
    await lawnVisit(f, '2026-10-28', { photo: { customer_visible: false } });
    const only = await lawnVisit(f, '2026-11-10');
    expect(dates(await lawnSlider(only))).toEqual(['2026-11-10']);
    const noFront = await lawnVisit(f, '2026-12-09', { zone: 'close_up' });
    expect(await lawnSlider(noFront)).toBeNull();
    expect(dates(await lawnSlider(noFront, { endAtNewestPhoto: true }))).toEqual(['2026-11-10']);
  });

  test('an unconfirmed visit and another home of the same customer never appear', async () => {
    const f = await fixture(knex);
    await lawnVisit(f, '2026-10-12', { confirmed_by_tech: false });
    const [other] = await knex('customer_properties').insert({
      customer_id: f.customerId, address_line1: '200 Fixture Street', city: 'Fixture City', zip: '34201', is_primary: false,
    }).returning('*');
    const visit = await f.visit(0, { scheduled_date: '2026-10-28', property_id: other.id });
    const elsewhere = await f.assessment(visit, { service_date: '2026-10-28' });
    await knex('lawn_assessment_photos').insert({ assessment_id: elsewhere.id, customer_id: f.customerId, s3_key: 'other', zone: 'front', customer_visible: true });
    expect(dates(await lawnSlider(await lawnVisit(f, '2026-12-09')))).toEqual(['2026-12-09']);
  });

  test('an office baseline reset starts the photos over; the automatic score reset does not', async () => {
    const f = await fixture(knex);
    await lawnVisit(f, '2026-10-12');
    await lawnVisit(f, '2026-11-10');
    const last = await lawnVisit(f, '2026-12-09');
    const reset = (reset_by) => knex('lawn_baseline_resets').insert({
      customer_id: f.customerId, property_id: f.property.id, reset_by, created_at: new Date('2026-11-01T16:00:00Z'),
    });
    await reset(require('../services/lawn-assessment-history').TECH_SCORING_AUTO_RESET_BY);
    expect(dates(await lawnSlider(last))).toEqual(['2026-10-12', '2026-11-10', '2026-12-09']);
    await reset('office');
    expect(dates(await lawnSlider(last))).toEqual(['2026-11-10', '2026-12-09']);
  });

  test("the owner's cool-month sentence prints on December to February lawn visits only", async () => {
    const f = await fixture(knex);
    expect((await lawnSlider(await lawnVisit(f, '2026-11-30'))).note).toBeNull();
    expect((await lawnSlider(await lawnVisit(f, '2026-12-01'))).note).toBe(COOL_SEASON_NOTE);
    expect((await lawnSlider(await lawnVisit(f, '2027-02-28'))).note).toBe(COOL_SEASON_NOTE);
    expect((await lawnSlider(await lawnVisit(f, '2027-03-01'))).note).toBeNull();
    expect(COOL_SEASON_NOTE).toBe('Grass grows slower in cooler months, so it can look lighter between December and February.');
  });

  test('tree & shrub: the Front beds photo of each completed visit at the home, light from the reviewed photos', async () => {
    const f = await fixture(knex);
    async function treeVisit(date, { slot = 'front_beds', status = 'completed', light = null } = {}) {
      const record = await f.record(await f.visit(0, { scheduled_date: date }), { service_line: 'tree_shrub', status });
      await knex('service_photos').insert({ service_record_id: record.id, s3_key: `${date}-${slot}`, ai_tags: JSON.stringify({ slot }), photo_type: 'after' });
      if (light) {
        await knex('tree_shrub_assessments').insert({
          customer_id: f.customerId, service_record_id: record.id, service_date: date, confirmed_by_tech: true, composite_scores: JSON.stringify(light),
        });
      }
      return record;
    }
    await treeVisit('2026-05-19');
    await treeVisit('2026-06-10', { slot: 'closeup' });
    await treeVisit('2026-06-20', { status: 'incomplete' });
    const last = await treeVisit('2026-07-21');
    await treeVisit('2026-08-21');
    const slider = await loadTreeShrubSlider({ service: last, knex, signUrl });
    expect(dates(slider)).toEqual(['2026-05-19', '2026-07-21']);
    expect(slider).toMatchObject({ subject: 'plants', note: null });
  });

  test("the slider's own photo is flagged in the photo lists, whatever its signature, and nothing else is", async () => {
    const f = await fixture(knex);
    const slider = await lawnSlider(await lawnVisit(f, '2026-12-09'));
    const strip = [{ url: 'https://signed.example/2026-12-09-front?sig=other' }, { url: 'https://signed.example/2026-12-09-trouble?sig=1' }, { url: null }];
    flagSliderPhoto(slider, [strip, null, undefined]);
    expect(strip.map((photo) => photo.inSlider === true)).toEqual([true, false, false]);
    flagSliderPhoto(null, [strip]);
  });
});
