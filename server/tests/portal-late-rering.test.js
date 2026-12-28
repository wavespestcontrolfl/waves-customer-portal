// The owed-estimate re-ring: the due time. The SQL, the
// witnesses and the single-ring fence run against Postgres in portal-item-close-postgres.test.js.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockDb = jest.fn(() => { throw new Error('the due time reads nothing'); });
jest.mock('../models/db', () => mockDb);

const { estimateDueAtFor } = require('../services/portal-late-rering');

// Eastern wall-clock times in November 2026 (EST, UTC-5): 8 AM-8 PM is 13:00-01:00 UTC.
const est = (day, hhmm) => new Date(`2026-11-${day}T${hhmm}:00-05:00`);

describe('the owed-estimate due time: 24 business hours on the 8 AM-8 PM ET clock (owner 2026-11-02)', () => {
  test.each([
    ['10:00 AM Mon -> 10:00 AM Wed', est('02', '10:00'), est('04', '10:00')],
    ['7:30 PM Mon -> 7:30 PM Wed (half an hour left Mon, all of Tue, the rest Wed)', est('02', '19:30'), est('04', '19:30')],
    ['7:00 AM Mon (before opening) -> 8:00 PM Tue (the clock starts at 8:00 AM Mon)', est('02', '07:00'), est('03', '20:00')],
    ['8:00 PM Mon sharp -> 8:00 PM Wed', est('02', '20:00'), est('04', '20:00')],
    ['a Friday 10:00 AM -> Sunday 10:00 AM (weekends count)', est('06', '10:00'), est('08', '10:00')],
  ])('%s', (_label, asked, due) => {
    expect(estimateDueAtFor(asked).getTime()).toBe(due.getTime());
  });

  test('a bad time has no due time', () => {
    expect(estimateDueAtFor(new Date('not a date'))).toBeNull();
  });
});
