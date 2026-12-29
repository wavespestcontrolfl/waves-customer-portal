// Migration 20261229213000: one callout in the report email and one in the rain report. The report fixture is the live
// version of 2026-11-23, advanced by the migration that followed it (template blocks only, no customer data).
jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.raw = (sql) => ({ toString: () => sql });
  return mock;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const LIVE = require('./fixtures/email-wording-three-changes-live.json')['service.report_ready'];
const { _private: wording } = require('../models/migrations/20261124180000_email_wording_report_email');
const { _private: { CHANGES, planVersion } } = require('../models/migrations/20261229213000_lawn_watering_steps_in_emails');
const { renderTemplate } = require('../services/email-template-library');
const { serviceReportTemplatePayload } = require('../services/service-report/email-delivery');

const [REPORT, RAIN] = CHANGES;
const before = { ...LIVE, ...wording.planVersion(LIVE) };
const after = planVersion(before, REPORT);

test('report email: the box sits right after the re-entry box and nothing else moves', () => {
  expect(after.outcome).toBe('changed');
  const at = after.blocks.findIndex((b) => b.content === '{{watering_steps}}');
  expect(after.blocks[at - 1].content).toBe('{{reentry_summary}}');
  expect(after.blocks.filter((_, i) => i !== at)).toEqual(before.blocks);
});

test('a second run and an edited anchor both leave the template alone', () => {
  expect(planVersion({ ...before, blocks: after.blocks }, REPORT).outcome).toBe('already');
  const edited = before.blocks.map((b) => (b.content === '{{reentry_summary}}' ? { ...b, content: 'Edited {{reentry_summary}}' } : b));
  expect(planVersion({ ...before, blocks: edited }, REPORT).outcome).toBe('skipped');
  expect(planVersion({ blocks: [RAIN.after, { type: 'callout', content: '{{verdict_callout}}' }] }, RAIN).blocks.map((b) => b.content))
    .toEqual([RAIN.after.content, '{{visit_watering}}', '{{verdict_callout}}']);
});

test('the real payload shows the steps, and a blank value draws no box', () => {
  const render = (blocks, wateringSteps) => {
    const payload = serviceReportTemplatePayload({
      recipient: { name: 'Maria Sample' },
      data: { serviceType: 'Lawn', applications: [], advisory: {}, metrics: [], findings: [], technicianName: 'Jose', serviceDate: '2026-12-26' },
      reportUrl: 'https://example.test/r', serviceLabel: 'Lawn Care', wateringSteps,
    });
    return renderTemplate({ template: { template_key: REPORT.key, allowed_variables: Object.keys(payload), required_variables: [] }, version: { ...before, blocks }, payload }).html;
  };
  expect(render(after.blocks, REPORT.sample)).toContain('hold off until Sun, Dec 27 at 5 PM');
  expect(render(after.blocks, '')).toBe(render(before.blocks, ''));
});
