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
});
