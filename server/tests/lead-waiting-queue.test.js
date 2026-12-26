const kx = require('knex')({ client: 'pg' });
const {
  applyLeadsAwaitingContactFilter,
  applySpeedToLeadBacklogFilter,
  waitingPersonKey,
} = require('../services/lead-waiting-queue');
const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');

describe('applySpeedToLeadBacklogFilter', () => {
  test('the Speed-to-Lead backlog leaves out internal / test leads, as the waiting queue does', () => {
    const { sql, bindings } = applySpeedToLeadBacklogFilter(kx('leads'), kx).toSQL();
    expect(sql).toContain('"status" = ?');
    expect(sql).toContain('"response_time_minutes" is null');
    expect(sql).toContain('"first_contact_at" >= ?');
    expect(sql).toContain("LOWER(COALESCE(first_name, '') || ' ' || COALESCE(last_name, '')) not in");
    expect(bindings).toEqual(expect.arrayContaining(['new', ...INTERNAL_TEST_CUSTOMERS]));
    expect(sql).not.toContain('INTERVAL');
  });

  test('a new start keeps the people of the week before it', () => {
    const { SPEED_TO_LEAD_FRESH_START: start } = require('../utils/speed-to-lead-fresh-start');
    const { bindings } = applySpeedToLeadBacklogFilter(kx('leads'), kx).toSQL();
    const from = bindings.find((value) => value instanceof Date);
    expect((start - from) / 86400000).toBe(7);
  });

  test('the waiting queue is that same backlog less the 30-minute wait', () => {
    const backlog = applySpeedToLeadBacklogFilter(kx('leads'), kx).toSQL().sql;
    const queue = applyLeadsAwaitingContactFilter(kx('leads'), kx).toSQL().sql;
    expect(queue.startsWith(backlog)).toBe(true);
    expect(queue).toContain("first_contact_at <= NOW() - INTERVAL '30 minutes'");
  });
});

describe('waitingPersonKey', () => {
  const countWaitingPeople = (rows) => new Set(rows.map(waitingPersonKey)).size;

  test('leads on one phone line are one person, whatever the format', () => {
    expect(countWaitingPeople([
      { id: 'a', phone: '+19415551234' },
      { id: 'b', phone: '(941) 555-1234' },
      { id: 'c', phone: '941.555.1234' },
      { id: 'd', phone: '1-941-555-1234' },
    ])).toBe(1);
  });

  test('different lines are different people', () => {
    expect(countWaitingPeople([
      { id: 'a', phone: '+19415551234' },
      { id: 'b', phone: '+19415550000' },
    ])).toBe(2);
  });

  test('a lead with no phone, a blank phone or a fragment is its own person', () => {
    expect(countWaitingPeople([
      { id: 'a', phone: null },
      { id: 'b', phone: undefined },
      { id: 'c', phone: '' },
      { id: 'd', phone: '555-1234' },
      { id: 'e', phone: '555-1234' },
      { id: 'f', phone: '94155512' },
      { id: 'g', phone: '94155512' },
    ])).toBe(7);
  });

  test('an international number groups by all its digits, never by a NANP suffix', () => {
    expect(countWaitingPeople([
      { id: 'a', phone: '+447911123456' },
      { id: 'b', phone: '+44 7911 123456' },
      { id: 'c', phone: '7911123456' }, // same last 10 digits, but a NANP line: another person
    ])).toBe(2);
  });

  test('an empty queue holds nobody', () => {
    expect(countWaitingPeople([])).toBe(0);
  });
});
