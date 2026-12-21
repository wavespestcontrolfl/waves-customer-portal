/**
 * irrigation.weekly_plan renders end-to-end from the sender's payload with no
 * unresolved placeholders, for each plan outcome. With DUMP_DIR set, writes
 * the rendered HTML for the ui-verify screenshot pass.
 */
jest.mock('../models/db', () => { const m = jest.fn(); m.raw = jest.fn((e) => e); m.fn = { now: () => 'now()' }; return m; });
jest.mock('../config/feature-gates', () => ({ gateEnvValue: jest.fn(() => false), isEnabled: jest.fn(() => true) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const fs = require('fs');
const path = require('path');
const EmailTemplates = require('../services/email-template-library');
const seed = require('../models/migrations/20260828000004_seed_irrigation_week_plan_email_template');
const { buildWeeklyEmailDecision, TEMPLATE_WEEK_PLAN } = require('../services/irrigation-weekly-email');

const PLACEHOLDER_RE = /\{\{\s*[a-zA-Z][a-zA-Z0-9_]*\s*\}\}/;
const NOW = new Date('2026-08-28T12:00:00Z');

function seedRows() {
  const t = seed.__private.TEMPLATE;
  const template = { id: 'tmpl-plan', ...seed.__private.templateRow(t) };
  template.allowed_variables = JSON.parse(template.allowed_variables);
  template.required_variables = JSON.parse(template.required_variables);
  return { template, version: { id: 'ver-plan', subject: t.subject, preview_text: t.preview, blocks: t.blocks, text_body: '' } };
}

const BASE = {
  firstName: 'Dana', grassType: 'st_augustine', weekEnding: '2026-08-23', et0Inches: 1.6,
  irrigationSystem: true, irrigationRunMinutes: 20, wateringDays: ['Mon', 'Wed', 'Fri', 'Sun'], irrigationSystemType: ['spray'],
  weekPlanEnabled: true, county: 'Sarasota', forecastEt0Inches: 1.6, now: NOW,
};

describe('irrigation.weekly_plan template', () => {
  test.each([
    ['plan_run', { irrigationInchesPerWeek: null, rainfallInches7d: 0.6, forecastRainInches: 0.3 }],
    ['plan_conditional', { irrigationInchesPerWeek: null, rainfallInches7d: 0.6, forecastRainInches: 1.4 }],
    ['plan_hold', { irrigationInchesPerWeek: null, rainfallInches7d: 1.5, forecastRainInches: 0.1, weekEnding: '2026-01-18', et0Inches: 0.8, forecastEt0Inches: 0.8, now: new Date('2026-01-19T12:00:00Z') }],
  ])('%s renders with no unresolved placeholders', (reason, water) => {
    // January is outside the checked-in order's window — configure a
    // year-round policy so the hold case has a legal ceiling to plan under.
    process.env.IRRIGATION_RESTRICTION_POLICY = JSON.stringify({ maxDaysPerWeek: 1, expiresOn: '2027-12-31', label: 'test year-round rule', hoursNote: 'on your assigned day', coverage: 'all' });
    let decision;
    try {
      decision = buildWeeklyEmailDecision({ ...BASE, ...water });
    } finally {
      delete process.env.IRRIGATION_RESTRICTION_POLICY;
    }
    expect(decision.templateKey).toBe(TEMPLATE_WEEK_PLAN);
    expect(decision.reason).toBe(reason);
    const { template, version } = seedRows();
    const rendered = EmailTemplates.renderTemplate({ template, version, payload: decision.payload });
    expect(rendered.missingPayload || []).toEqual([]);
    expect(rendered.subject).toBe(decision.payload.plan_subject);
    expect(rendered.subject).not.toMatch(PLACEHOLDER_RE);
    expect(rendered.bodyHtml || rendered.html).not.toMatch(PLACEHOLDER_RE);
    expect(rendered.bodyHtml || rendered.html).toContain('turf zone');
    if (process.env.DUMP_DIR) {
      fs.writeFileSync(path.join(process.env.DUMP_DIR, `email-${reason}.html`), rendered.html || rendered.bodyHtml);
    }
  });
  test('the watering-time line renders once in the email, text and HTML, escaped', () => {
    const LINE = 'On your watering day, start watering between 4 and 6 AM, not in the evening. A lawn that stays wet all night gets more fungus.';
    process.env.IRRIGATION_RESTRICTION_POLICY = JSON.stringify({
      maxDaysPerWeek: 1, expiresOn: '2027-12-31', label: 'test rule & order', hoursNote: 'on your assigned day', coverage: 'all',
      allowedHours: [{ start: '00:01', end: '04:00' }, { start: '20:00', end: '23:59' }],
    });
    let decision;
    try {
      decision = buildWeeklyEmailDecision({ ...BASE, irrigationInchesPerWeek: null, rainfallInches7d: 0.6, forecastRainInches: 0.3 });
    } finally {
      delete process.env.IRRIGATION_RESTRICTION_POLICY;
    }
    expect(decision.payload.restriction_note).toMatch(/Water on your assigned day only\. On your watering day, start watering between 4 and 6 AM/);
    const { template, version } = seedRows();
    const rendered = EmailTemplates.renderTemplate({ template, version, payload: decision.payload });
    expect(rendered.missingPayload || []).toEqual([]);
    expect(rendered.text.split(LINE)).toHaveLength(2);
    expect(rendered.html.split(LINE)).toHaveLength(2);
    // The label's ampersand is escaped in the HTML and left plain in the text.
    expect(rendered.html).toContain('test rule &amp; order: lawn watering is limited');
    expect(rendered.text).toContain('test rule & order: lawn watering is limited');
    expect(rendered.html).not.toMatch(PLACEHOLDER_RE);
  });

  test('without allowedHours the email carries no watering-time line', () => {
    process.env.IRRIGATION_RESTRICTION_POLICY = JSON.stringify({ maxDaysPerWeek: 1, expiresOn: '2027-12-31', label: 'test rule', hoursNote: 'on your assigned day', coverage: 'all' });
    let decision;
    try {
      decision = buildWeeklyEmailDecision({ ...BASE, irrigationInchesPerWeek: null, rainfallInches7d: 0.6, forecastRainInches: 0.3 });
    } finally {
      delete process.env.IRRIGATION_RESTRICTION_POLICY;
    }
    const { template, version } = seedRows();
    const rendered = EmailTemplates.renderTemplate({ template, version, payload: decision.payload });
    expect(rendered.text).not.toContain('between 4 and 6 AM');
    expect(rendered.html).not.toContain('between 4 and 6 AM');
  });

  test('20261221073000 policy-neutral migration renders complete weekly_plan and sprinkler_timer emails cleanly in both unrestricted and restricted modes', () => {
    const policyNeutral = require('../models/migrations/20261221073000_irrigation_templates_policy_neutral');
    const sprinklerSeed = require('../models/migrations/20260905000010_seed_sprinkler_timer_prep_email_template');
    const { renderWateringBlock } = require('../services/prep-guide-sender');
    const { UNRESTRICTED_POLICY } = require('../config/irrigation-restrictions');

    expect(policyNeutral.__private.AUDIT_ACTION.length).toBeLessThanOrEqual(96);

    // 1. Complete irrigation.weekly_plan email after policy-neutral migration.
    const { template: planTemplate, version: rawPlanVersion } = seedRows();
    const migratedPlanVersion = {
      ...rawPlanVersion,
      preview_text: policyNeutral.__private.transformText('irrigation.weekly_plan', rawPlanVersion.preview_text),
      blocks: policyNeutral.__private.withBlocks('irrigation.weekly_plan', rawPlanVersion.blocks),
    };
    // Idempotent on second pass.
    expect(policyNeutral.__private.transformText('irrigation.weekly_plan', migratedPlanVersion.preview_text)).toBe(migratedPlanVersion.preview_text);
    expect(policyNeutral.__private.withBlocks('irrigation.weekly_plan', migratedPlanVersion.blocks)).toEqual(migratedPlanVersion.blocks);

    process.env.IRRIGATION_RESTRICTION_POLICY = 'none';
    let freeDecision;
    try {
      freeDecision = buildWeeklyEmailDecision({ ...BASE, irrigationInchesPerWeek: null, rainfallInches7d: 0.6, forecastRainInches: 0.3 });
    } finally {
      delete process.env.IRRIGATION_RESTRICTION_POLICY;
    }
    const freeEmail = EmailTemplates.renderTemplate({ template: planTemplate, version: migratedPlanVersion, payload: freeDecision.payload });
    expect(freeEmail.missingPayload || []).toEqual([]);
    const freeCopy = `${migratedPlanVersion.preview_text} ${freeEmail.subject} ${freeEmail.text} ${freeEmail.html}`;
    expect(freeCopy).toContain('Start watering between 4 and 6 AM, not in the evening.');
    expect(freeCopy).not.toMatch(/SWFWMD|watering rules|watering restrictions|permitted|assigned day|allowed hours/i);

    process.env.IRRIGATION_RESTRICTION_POLICY = JSON.stringify({
      maxDaysPerWeek: 1, expiresOn: '2027-12-31', label: 'test rule', hoursNote: 'on your assigned day', coverage: 'all',
      allowedHours: [{ start: '00:01', end: '04:00' }],
    });
    let restrictedDecision;
    try {
      restrictedDecision = buildWeeklyEmailDecision({ ...BASE, irrigationInchesPerWeek: null, rainfallInches7d: 0.6, forecastRainInches: 0.3 });
    } finally {
      delete process.env.IRRIGATION_RESTRICTION_POLICY;
    }
    const restrictedEmail = EmailTemplates.renderTemplate({ template: planTemplate, version: migratedPlanVersion, payload: restrictedDecision.payload });
    expect(restrictedEmail.text).toContain('test rule: lawn watering is limited to one day a week');
    expect(restrictedEmail.text).toContain('between 4 and 6 AM');

    // 2. Complete prep.sprinkler_timer email after policy-neutral migration (both prod v3 and seed v1 text).
    const st = sprinklerSeed.__private.TEMPLATE;
    const stTemplate = { id: 'tmpl-st', ...sprinklerSeed.__private.templateRow(st) };
    stTemplate.allowed_variables = JSON.parse(stTemplate.allowed_variables);
    stTemplate.required_variables = JSON.parse(stTemplate.required_variables);
    const prodV3Blocks = st.blocks.map((b) => {
      if (b.type === 'paragraph' && String(b.content).includes('Your county sets the day.')) {
        return { ...b, content: b.content.replace('Your county sets the day.', 'Your water district and your address set the day.') };
      }
      if (b.type === 'paragraph' && String(b.content).includes('One rule that matters:')) {
        return { ...b, content: b.content.replace('Where the hours are overnight', 'The one exception: when your lawn service report says water in today. Where the hours are overnight') };
      }
      return b;
    });
    for (const sourceBlocks of [st.blocks, prodV3Blocks]) {
      const migratedStVersion = {
        id: 'ver-st',
        subject: st.subject,
        preview_text: policyNeutral.__private.transformText('prep.sprinkler_timer', st.preview),
        blocks: policyNeutral.__private.withBlocks('prep.sprinkler_timer', sourceBlocks),
        text_body: '',
      };
      expect(policyNeutral.__private.withBlocks('prep.sprinkler_timer', migratedStVersion.blocks)).toEqual(migratedStVersion.blocks);

      const freeGuide = EmailTemplates.renderTemplate({
        template: stTemplate,
        version: migratedStVersion,
        payload: {
          first_name: 'Dana',
          watering_block: renderWateringBlock({ policy: UNRESTRICTED_POLICY, minutes: 35 }),
          company_phone: '(941) 297-5749',
        },
      });
      expect(freeGuide.missingPayload || []).toEqual([]);
      expect(freeGuide.text).toContain('Run each grass zone about 35 minutes.');
      expect(freeGuide.text).toContain('If your lawn service report says water in today, follow that first.');
      expect(freeGuide.text).toContain('between 4 and 6 AM');
      expect(freeGuide.text).not.toMatch(/once a week|water district|assigned day|allowed hours|county/i);
      expect(freeGuide.html).not.toMatch(/once a week|water district|assigned day|allowed hours|county/i);

      const restrictedGuide = EmailTemplates.renderTemplate({
        template: stTemplate,
        version: migratedStVersion,
        payload: {
          first_name: 'Dana',
          watering_block: renderWateringBlock({
            policy: { maxDaysPerWeek: 1, label: 'test order', hoursNote: 'on your assigned day, during your area\'s allowed hours', expiresOn: '2027-03-31', allowedHours: [{ start: '00:01', end: '04:00' }] },
            minutes: 35,
          }),
          company_phone: '(941) 297-5749',
        },
      });
      expect(restrictedGuide.text).toContain('Right now your area allows one watering day a week');
      expect(restrictedGuide.text).toContain('If your lawn service report says water in today, follow that first.');
      expect(restrictedGuide.text).toContain('between 4 and 6 AM');
    }

    // 3. Unscheduled weekly templates drop the hardcoded local-restrictions footer sentence.
    for (const key of ['irrigation.weekly_rain_report', 'irrigation.weekly_setup_schedule', 'irrigation.weekly_setup_system']) {
      const footer = 'This check-in is based on rainfall and weather measured near your home and University of Florida turf guidance. Local watering restrictions still apply — check your county\'s assigned days. Prefer not to get these weekly check-ins? Just reply to this email and we\'ll take care of it.';
      const cleaned = policyNeutral.__private.transformText(key, footer);
      expect(cleaned).toBe('This check-in is based on rainfall and weather measured near your home and University of Florida turf guidance. Prefer not to get these weekly check-ins? Just reply to this email and we\'ll take care of it.');
      expect(policyNeutral.__private.transformText(key, cleaned)).toBe(cleaned);
    }
  });

  test('20261221073000 publishCopy bumps active version, archives prior, audits, and is idempotent on re-run', async () => {
    const policyNeutral = require('../models/migrations/20261221073000_irrigation_templates_policy_neutral');
    const auditLog = require('../services/audit-log');
    const auditSpy = jest.spyOn(auditLog, 'recordAuditEvent').mockResolvedValue({});
    const templates = [{ id: 'tmpl-1', template_key: 'irrigation.weekly_plan', active_version_id: 'v-6' }];
    const versions = [{
      id: 'v-6',
      template_id: 'tmpl-1',
      version_number: 6,
      status: 'active',
      subject: '{{plan_subject}}',
      preview_text: 'Your lawn\'s watering plan for this week, based on rain near your home and your area\'s watering rules.',
      blocks: [{ type: 'small_note', content: 'This plan is based on the irrigation details you shared in your customer portal, rainfall and weather measured near your home, your area\'s current watering restrictions, and University of Florida turf guidance.' }],
      text_body: null,
    }];
    const makeQuery = (table) => {
      const store = table === 'email_templates' ? templates : versions;
      let predicate = () => true;
      let sortDesc = false;
      const q = {
        where(cond) {
          const prev = predicate;
          predicate = (row) => prev(row) && Object.entries(cond).every(([k, v]) => row[k] === v);
          return q;
        },
        forUpdate() { return q; },
        orderBy(_col, dir) { sortDesc = dir === 'desc'; return q; },
        async first() {
          const hits = store.filter(predicate);
          if (sortDesc) hits.sort((a, b) => b.version_number - a.version_number);
          return hits[0] || null;
        },
        async update(patch) {
          for (const row of store.filter(predicate)) Object.assign(row, patch);
          return 1;
        },
        insert(row) {
          const created = { id: `v-${row.version_number}`, ...row };
          store.push(created);
          return { returning: async () => [created] };
        },
      };
      return q;
    };
    const fakeKnex = { transaction: async (fn) => fn((table) => makeQuery(table)) };

    try {
      expect(await policyNeutral.__private.publishCopy(fakeKnex, 'irrigation.weekly_plan')).toBe('published');
      expect(templates[0].active_version_id).toBe('v-7');
      expect(versions.find((v) => v.id === 'v-6').status).toBe('archived');
      const v7 = versions.find((v) => v.id === 'v-7');
      expect(v7.status).toBe('active');
      expect(v7.preview_text).toBe('Your lawn\'s watering plan for this week, based on rain near your home and University of Florida turf guidance.');
      expect(v7.blocks).not.toContain('current watering restrictions');
      expect(auditSpy).toHaveBeenCalledWith(expect.objectContaining({
        action: 'email_template.publish',
        resource_id: 'tmpl-1',
        critical: true,
      }));
      expect(await policyNeutral.__private.publishCopy(fakeKnex, 'irrigation.weekly_plan')).toBe('already');
      expect(versions).toHaveLength(2);
    } finally {
      auditSpy.mockRestore();
    }
  });

  test('20261221074500 keeps zero-day sprinkler guide free of 4-6 AM timing and makes all 7 non-plan weekly templates conditional on policy mode', async () => {
    const firstMig = require('../models/migrations/20261221073000_irrigation_templates_policy_neutral');
    const completeMig = require('../models/migrations/20261221074500_irrigation_templates_complete');
    const sprinklerSeed = require('../models/migrations/20260905000010_seed_sprinkler_timer_prep_email_template');
    const { renderWateringBlock } = require('../services/prep-guide-sender');
    const { UNRESTRICTED_POLICY } = require('../config/irrigation-restrictions');

    expect(completeMig.__private.AUDIT_ACTION.length).toBeLessThanOrEqual(96);

    // 1. prep.sprinkler_timer after 073000 -> 074500 never recommends 4-6 AM scheduling during a zero-day ban.
    const st = sprinklerSeed.__private.TEMPLATE;
    const stTemplate = { id: 'tmpl-st2', ...sprinklerSeed.__private.templateRow(st) };
    stTemplate.allowed_variables = JSON.parse(stTemplate.allowed_variables);
    stTemplate.required_variables = JSON.parse(stTemplate.required_variables);
    const after073000 = firstMig.__private.withBlocks('prep.sprinkler_timer', st.blocks);
    const after074500 = completeMig.__private.withBlocks('prep.sprinkler_timer', after073000);
    expect(completeMig.__private.withBlocks('prep.sprinkler_timer', after074500)).toEqual(after074500);
    const stVersion = { id: 'ver-st2', subject: st.subject, preview_text: st.preview, blocks: after074500, text_body: '' };

    const zeroDayGuide = EmailTemplates.renderTemplate({
      template: stTemplate,
      version: stVersion,
      payload: {
        first_name: 'Dana',
        watering_block: renderWateringBlock({
          policy: { maxDaysPerWeek: 0, label: 'Emergency Ban', expiresOn: '2027-03-31', allowedHours: [{ start: '00:01', end: '04:00' }] },
          minutes: 35,
        }),
        company_phone: '(941) 297-5749',
      },
    });
    expect(zeroDayGuide.text).toContain('not allowed in your area (Emergency Ban)');
    expect(zeroDayGuide.text).not.toMatch(/4 and 6 AM|between 4 and 6/i);
    expect(zeroDayGuide.html).not.toMatch(/4 and 6 AM|between 4 and 6/i);

    const freeGuide = EmailTemplates.renderTemplate({
      template: stTemplate,
      version: stVersion,
      payload: {
        first_name: 'Dana',
        watering_block: renderWateringBlock({ policy: UNRESTRICTED_POLICY, minutes: 35 }),
        company_phone: '(941) 297-5749',
      },
    });
    expect(freeGuide.text).toContain('Start watering between 4 and 6 AM');
    expect(freeGuide.text).not.toMatch(/once a week|water district|assigned day|allowed hours|county/i);

    // 2. All 7 non-plan weekly templates get conditional {{restriction_footer_note}} and weekly_add_water drops "allowed watering days".
    const sampleBlocks = (isAddWater) => [
      ...(isAddWater ? [{ type: 'callout', content: 'This week: add a few minutes per zone on your allowed watering days. Longer runs reach the roots better than short ones.' }] : []),
      { type: 'small_note', content: 'This check-in is based on rainfall and weather measured near your home and University of Florida turf guidance. Local watering restrictions still apply — check your county\'s assigned days. Prefer not to get these weekly check-ins? Just reply to this email and we\'ll take care of it.' },
    ];
    for (const key of completeMig.__private.CONDITIONAL_FOOTER_KEYS) {
      const migrated = completeMig.__private.withBlocks(key, sampleBlocks(key === 'irrigation.weekly_add_water'));
      expect(completeMig.__private.withBlocks(key, migrated)).toEqual(migrated);
      expect(migrated.some((b) => b.type === 'small_note' && b.content === '{{restriction_footer_note}}')).toBe(true);
      const renderedFree = EmailTemplates.renderTemplate({
        template: { id: key, template_key: key, allowed_variables: ['restriction_footer_note'], required_variables: [] },
        version: { id: 'v', subject: 's', preview_text: '', blocks: migrated, text_body: '' },
        payload: { restriction_footer_note: '' },
      });
      expect(renderedFree.text).not.toMatch(/watering restrictions|allowed watering days|assigned days/i);

      const renderedRestricted = EmailTemplates.renderTemplate({
        template: { id: key, template_key: key, allowed_variables: ['restriction_footer_note'], required_variables: [] },
        version: { id: 'v', subject: 's', preview_text: '', blocks: migrated, text_body: '' },
        payload: { restriction_footer_note: 'Local watering restrictions still apply — check your county\'s assigned days.' },
      });
      expect(renderedRestricted.text).toContain('Local watering restrictions still apply — check your county\'s assigned days.');
    }

    // 3. buildWeeklyEmailDecision populates restriction_footer_note conditionally for reachable non-plan templates.
    process.env.IRRIGATION_RESTRICTION_POLICY = 'none';
    let freeFallback;
    try {
      freeFallback = buildWeeklyEmailDecision({
        ...BASE, weekPlanEnabled: false, irrigationInchesPerWeek: 0.4, rainfallInches7d: 0.1, forecastRainInches: 0.0,
      });
    } finally {
      delete process.env.IRRIGATION_RESTRICTION_POLICY;
    }
    expect(freeFallback.templateKey).toBe('irrigation.weekly_add_water');
    expect(freeFallback.payload.restriction_footer_note).toBe('');

    const restrictedFallback = buildWeeklyEmailDecision({
      ...BASE, weekPlanEnabled: false, irrigationInchesPerWeek: 0.4, rainfallInches7d: 0.1, forecastRainInches: 0.0,
    });
    expect(restrictedFallback.templateKey).toBe('irrigation.weekly_add_water');
    expect(restrictedFallback.payload.restriction_footer_note).toBe('Local watering restrictions still apply — check your county\'s assigned days.');

    // 4. Zero-day ban on fallback path (including a ban active Monday that expires midweek) reroutes to explicit no-watering guidance.
    for (const [expiresOn, weekPlanEnabled] of [['2027-12-31', false], ['2026-08-29', true], ['2026-08-29', false]]) {
      process.env.IRRIGATION_RESTRICTION_POLICY = JSON.stringify({
        maxDaysPerWeek: 0, expiresOn, label: 'Emergency Ban', hoursNote: 'no irrigation', coverage: 'all',
      });
      let zeroDayFallback;
      try {
        zeroDayFallback = buildWeeklyEmailDecision({
          ...BASE, weekPlanEnabled, planWeekEnd: '2026-08-30', irrigationInchesPerWeek: 0.4, rainfallInches7d: 0.1, forecastRainInches: 0.0,
        });
      } finally {
        delete process.env.IRRIGATION_RESTRICTION_POLICY;
      }
      expect(zeroDayFallback.templateKey).toBe('irrigation.weekly_rain_report');
      expect(zeroDayFallback.reason).toBe('restriction_prohibits');
      expect(zeroDayFallback.payload.verdict_callout).toMatch(/skip your turf watering.*not permitted/i);
      expect(zeroDayFallback.payload.rain_sentence).toContain('0.1"');
    }
  });
});
