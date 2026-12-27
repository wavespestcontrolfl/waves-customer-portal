// AR aging (get_outstanding_balances: the Billing Recovery aging card and the
// Intelligence Bar tool). invoices.due_date is a Postgres DATE; on the UTC
// server pg returns it as a JS Date at UTC midnight. Reading that instant in
// ET put every due date one day early: a bill due today counted as overdue
// and "Current" read $0, and a 60-day-old bill landed in 61-90.
jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((sql) => sql);
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const { executeDashboardTool } = require('../services/intelligence-bar/dashboard-tools');

function rowsQB(rows) {
  const qb = {};
  ['leftJoin', 'whereNull', 'whereNotIn', 'whereRaw', 'select', 'orderByRaw'].forEach((m) => { qb[m] = jest.fn(() => qb); });
  qb.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
  return qb;
}

// What pg hands back for a DATE column on the UTC server.
const pgDate = (y, m, d) => new Date(Date.UTC(y, m - 1, d));
const invoice = (id, amount, dueDate) => ({
  id, invoice_number: `WPC-${id}`, total: String(amount), amount_due: String(amount), status: 'sent', due_date: dueDate,
  created_at: new Date('2026-06-01T12:00:00Z'), customer_id: `cust-${id}`, first_name: 'Synthetic', last_name: id,
});

describe('get_outstanding_balances aging', () => {
  afterEach(() => { jest.useRealTimers(); });

  test.each([
    ['in the ET morning', '2026-10-24T13:00:00Z'],
    ['in the ET evening, after UTC midnight', '2026-10-25T02:00:00Z'],
  ])('a DATE due date ages from its own calendar day (%s)', async (_label, now) => {
    jest.useFakeTimers({ now: new Date(now) });
    db.mockImplementation(() => rowsQB([
      invoice('due-today', 480, pgDate(2026, 10, 24)),
      invoice('due-today-string', 117, '2026-10-24'),
      invoice('no-due-date', 50, null),
      invoice('16-days', 350, pgDate(2026, 10, 8)),
      invoice('60-days', 129, pgDate(2026, 8, 25)),
      invoice('145-days', 996, pgDate(2026, 6, 1)),
    ]));

    const result = await executeDashboardTool('get_outstanding_balances', { min_amount: 0 });

    expect(result.error).toBeUndefined();
    expect(result.total_outstanding).toBe(2122);
    expect(result.aging).toEqual({ current: 647, days_30: 350, days_60: 129, days_90: 0, over_90: 996 });
    expect(result.top_balances.map((row) => [row.invoice_id, row.days_past_due])).toEqual([
      ['due-today', 0], ['due-today-string', 0], ['no-due-date', 0], ['16-days', 16], ['60-days', 60], ['145-days', 145],
    ]);
    // A bill due today is not overdue.
    expect(result.total_overdue).toBe(1475);
    // The 60-day alert starts where the 61-90 bucket does.
    expect(result).toEqual(expect.objectContaining({ overdue_count: 3, over_60_count: 1, over_60_amount: 996 }));
  });

  test('names the payer that owes a bill, and a customer with no last name by the first name alone', async () => {
    db.mockImplementation(() => rowsQB([
      { ...invoice('payer-bill', 620, null), last_name: 'Resident', payer_name: 'Synthetic Property Management' },
      { ...invoice('own-bill', 80, null), last_name: null, payer_name: null },
    ]));
    const result = await executeDashboardTool('get_outstanding_balances', {});
    expect(result.top_balances.map((row) => [row.customer, row.payer])).toEqual([
      ['Synthetic Resident', 'Synthetic Property Management'], ['Synthetic', null],
    ]);
  });

  test('lists the 15 largest, or every bill for the page that shows the whole list', async () => {
    jest.useFakeTimers({ now: new Date('2026-10-24T13:00:00Z') });
    const bills = Array.from({ length: 17 }, (_, i) => invoice(`bill-${i + 1}`, 100 - i, pgDate(2026, 10, 23 - i)));
    const qb = rowsQB(bills);
    db.mockImplementation(() => qb);
    const top = await executeDashboardTool('get_outstanding_balances', {});
    const every = await executeDashboardTool('get_outstanding_balances', { list_all: true });
    expect(top.top_balances.map((row) => row.invoice_id)).toEqual(bills.slice(0, 15).map((bill) => bill.id));
    expect(every.top_balances.map((row) => [row.invoice_id, row.invoice_number, row.days_past_due])).toEqual(bills.map((bill, i) => [bill.id, bill.invoice_number, i + 1]));
    expect(qb.select.mock.calls[0]).toContain('i.invoice_number');
    expect(every.top_balances).toHaveLength(every.invoice_count);
    expect({ ...every, top_balances: null }).toEqual({ ...top, top_balances: null });
  });

  test.each([
    ['clocks go back', '2026-11-02T13:00:00Z', [2026, 9, 3]],
    ['clocks go forward', '2026-03-09T13:00:00Z', [2026, 1, 8]],
  ])('60 days is still 60 days across the night the %s', async (_label, now, due) => {
    jest.useFakeTimers({ now: new Date(now) });
    const [y, m, d] = due;
    db.mockImplementation(() => rowsQB([
      invoice('60-days', 10, pgDate(y, m, d)), invoice('61-days', 100, pgDate(y, m, d - 1)),
    ]));
    const result = await executeDashboardTool('get_outstanding_balances', {});
    expect(result.aging).toEqual(expect.objectContaining({ days_60: 10, days_90: 100 }));
    expect(result).toEqual(expect.objectContaining({ over_60_count: 1, over_60_amount: 100 }));
  });

  test('average days open counts from the day the invoice was made, and is empty when nothing is owed', async () => {
    jest.useFakeTimers({ now: new Date('2026-06-21T12:00:00Z') });
    db.mockImplementation(() => rowsQB([invoice('a', 10, pgDate(2026, 7, 1)), invoice('b', 10, null)]));
    expect((await executeDashboardTool('get_outstanding_balances', {})).avg_days_open).toBe(20);
    db.mockImplementation(() => rowsQB([]));
    expect((await executeDashboardTool('get_outstanding_balances', {})).avg_days_open).toBeNull();
  });
});
