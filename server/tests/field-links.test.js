const { NOTICES_URL, visitAlertUrl } = require('../services/field-links');

describe('where a technician alert opens', () => {
  const saved = process.env.GATE_TECH_ALERTS;
  beforeEach(() => { process.env.GATE_TECH_ALERTS = 'true'; });
  afterAll(() => { if (saved === undefined) delete process.env.GATE_TECH_ALERTS; else process.env.GATE_TECH_ALERTS = saved; });

  test('a visit opens on its day, and the link says it came from an alert', () => {
    expect(visitAlertUrl('v-1', '2026-12-24')).toBe('/admin/dispatch?tab=schedule&date=2026-12-24&appointment=v-1&alert=visit');
    expect(visitAlertUrl('v-1', '2026-12-24', 'arrival')).toMatch(/&alert=arrival$/);
  });
  test.each([[null, '2026-12-24'], ['v-1', null], ['v-1', 'Thu Dec 24']])('without a visit and a day it opens the cards (%s, %s)', (id, day) => {
    expect(visitAlertUrl(id, day)).toBe(NOTICES_URL);
  });
  test('with technician alerts off there are no cards, so it opens the schedule', () => {
    delete process.env.GATE_TECH_ALERTS;
    expect(visitAlertUrl(null, '2026-12-24')).toBe('/admin/dispatch?tab=schedule');
  });
});
