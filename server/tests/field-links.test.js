const { NOTICES_URL, visitAlertUrl } = require('../services/field-links');

describe('where a technician alert opens', () => {
  test('a visit opens on its day, and the link says it came from an alert', () => {
    expect(visitAlertUrl('v-1', '2026-12-24')).toBe('/admin/dispatch?tab=schedule&date=2026-12-24&appointment=v-1&alert=visit');
    expect(visitAlertUrl('v-1', '2026-12-24', 'arrival')).toMatch(/&alert=arrival$/);
  });
  test.each([[null, '2026-12-24'], ['v-1', null], ['v-1', 'Thu Dec 24']])('without a visit and a day it opens the cards (%s, %s)', (id, day) => {
    expect(visitAlertUrl(id, day)).toBe(NOTICES_URL);
  });
});
