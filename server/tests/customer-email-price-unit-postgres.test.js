/**
 * No live customer email prices anything "per visit": the unit is "per application" (owner 2026-12-30). Reads every
 * published template and timed email from a migrated database, so a later migration that brings the words back fails.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

maybeDescribe('price unit in published customer emails', () => {
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(() => db.destroy());

  test('none says "per visit"', async () => {
    const templates = await db('email_templates as t').join('email_template_versions as v', 'v.id', 't.active_version_id')
      .select('t.template_key', 'v.subject', 'v.preview_text', 'v.blocks', 'v.text_body');
    const timed = await db('automation_steps').select('template_key', 'subject', 'preview_text', 'html_body', 'text_body');
    expect(templates.map((row) => row.template_key)).toContain('autopay.plan_choice_invitation');
    expect(timed.length).toBeGreaterThan(0);
    const wrong = [...templates, ...timed].filter((row) => /per[\s-]visit\b/i.test(JSON.stringify(row)));
    expect(wrong.map((row) => row.template_key)).toEqual([]);
  });
});
