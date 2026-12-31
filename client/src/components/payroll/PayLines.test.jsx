// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PayrollSettings from './PayrollSettings';
import { dollarsToCents } from './PayLinesPanel';
import { adminFetch } from '../../lib/adminFetch';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));

const reply = (body, ok = true, status = ok ? 200 : 400) => Promise.resolve({ ok, status, json: async () => body });

const TECHS = [
  { id: 'tech-a', name: 'Sample Alpha', payRate: '22.00', payMethod: 'check', payMethodConsentOn: null, employmentStatus: 'active', currentW4: null, flsaOvertimeCovered: null },
  { id: 'tech-b', name: 'Sample Beta', payRate: '25.00', payMethod: 'check', payMethodConsentOn: null, employmentStatus: 'active', currentW4: null, flsaOvertimeCovered: true },
];
const line = (patch = {}) => ({
  id: 'line-1', technicianId: 'tech-a', name: 'Sample Alpha', kind: 'commission', amountCents: 40000, earnedWeekStart: '2026-10-05',
  coversFrom: '2026-09-14', coversTo: '2026-10-11', note: 'Sample note', status: 'open', checkId: null, ...patch,
});
const check = (patch = {}) => ({
  id: 'check-a', technicianId: 'tech-a', name: 'Sample Alpha', status: 'finalized', hourlyRate: '23.00', regularHours: '40.00',
  overtimeHours: '2.00', payMethod: 'check', checkNumber: '1001', grossCents: 102696, federalIncomeTaxCents: 6100,
  socialSecurityCents: 5456, medicareCents: 1276, additionalMedicareCents: 0, netCents: 89864,
  reviewBonusCents: 3000, commissionCents: 0, healthAllowanceCents: 4615, hsaEmployerCents: 20000, lineOvertimePremiumCents: 181, payLines: [],
  ...patch,
});
const totals = { checkCount: 1, grossCents: 102696, employeeTaxesCents: 12832, netCents: 89864, employerTaxesCents: 7000 };
const RUN = {
  id: 'run-1', weekStart: '2026-10-12', weekEnd: '2026-10-18', payDate: '2026-10-23', status: 'finalized',
  checks: [check()], blocked: [], waiting: [], stale: false, token: 't1', totals, voidReason: null,
};
const STUB = {
  checkId: 'check-a', runId: 'run-1',
  employer: { name: 'Waves Pest Control, LLC', addressLine: '1 Sample Way' },
  employee: { name: 'Sample Alpha', ssnLast4: null },
  payPeriod: { start: '2026-10-12', end: '2026-10-18' }, payDate: '2026-10-23',
  hours: { regular: '40.00', overtime: '2.00' }, hourlyRate: '23.00',
  earnings: {
    regularPayCents: 92000, overtimePayCents: 6900, reviewBonusCents: 3000, commissionCents: 0, healthAllowanceCents: 4615,
    lineOvertimePremiumCents: 181, grossCents: 106696,
  },
  employerContributions: { hsaCents: 20000 },
  taxes: { federalIncomeTaxCents: 6100, socialSecurityCents: 5456, medicareCents: 1276, additionalMedicareCents: 0, totalCents: 12832 },
  netCents: 93864, payMethod: 'check', checkNumber: '1001',
  ytd: { grossCents: 106696, federalIncomeTaxCents: 6100, socialSecurityCents: 5456, medicareCents: 1276, additionalMedicareCents: 0, netCents: 93864 },
};

let calls;
let gateOn;
let open;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-25T15:00:00Z'));
  calls = [];
  gateOn = true;
  open = [line()];
  adminFetch.mockReset();
  adminFetch.mockImplementation((path, options = {}) => {
    const method = options.method || 'GET';
    calls.push({ path, method, body: options.body });
    if (path.startsWith('/admin/payroll/pay-lines') && !gateOn) return reply({ enabled: false }, false, 404);
    if (path === '/admin/payroll/technicians') {
      return reply({ technicians: gateOn ? TECHS : TECHS.map(({ flsaOvertimeCovered, ...rest }) => rest) });
    }
    if (path === '/admin/payroll/pay-lines/technicians') {
      return reply({ technicians: [...TECHS, { id: 'tech-c', name: 'Sample Former', employmentStatus: 'inactive' }] });
    }
    if (path === '/admin/payroll/runs') return reply({ runs: [] });
    if (path === '/admin/payroll/runs/run-1') return reply({ run: RUN });
    if (path === '/admin/payroll/pay-lines?status=open') return reply({ payLines: open });
    if (path === '/admin/payroll/pay-lines?status=paid') return reply({ payLines: [line({ id: 'line-0', kind: 'review_bonus', amountCents: 3000, status: 'paid', coversFrom: null, coversTo: null, note: null })] });
    if (path === '/admin/payroll/pay-lines' && method === 'POST') return reply({ payLine: line({ id: 'line-9' }) }, true, 201);
    if (path.startsWith('/admin/payroll/pay-lines/') && method === 'PUT') return reply({ payLine: line() });
    if (path.startsWith('/admin/payroll/pay-lines/') && method === 'DELETE') return reply({ deleted: true });
    if (path === '/admin/payroll/technicians/tech-a/flsa-coverage') return reply({ technician: { id: 'tech-a', flsaOvertimeCovered: true } });
    if (path === '/admin/payroll/checks/check-a/stub') return reply({ stub: STUB });
    return reply({}, false, 404);
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const writes = () => calls.filter(c => c.method !== 'GET');
const panel = () => screen.findByRole('region', { name: 'Pay lines' });

describe('dollarsToCents', () => {
  it('reads dollars with at most 2 decimals and nothing else', () => {
    expect(dollarsToCents('46.15')).toBe(4615);
    expect(dollarsToCents(' 30 ')).toBe(3000);
    expect(dollarsToCents('0.5')).toBe(50);
    for (const bad of ['', 'abc', '1.234', '-5', '1e3', '$5']) expect(dollarsToCents(bad)).toBeNull();
  });
});

describe('Pay lines panel (GATE_PAYROLL_PAY_LINES on)', () => {
  // Phone first: up to 1100px each pay line is a card, and each value names its column.
  it('labels each value of a pay line with its column heading, so a phone card names it', async () => {
    render(<PayrollSettings />);
    const view = within(await panel());
    const table = await view.findByRole('table', { name: 'Pay lines waiting' });
    expect(table.parentElement.classList.contains('ui-records-table')).toBe(true);
    const headings = within(table).getAllByRole('columnheader').map(heading => heading.textContent);
    const labels = Array.from(table.querySelectorAll('tbody tr')[0].querySelectorAll('td')).map(cell => cell.getAttribute('data-label'));
    // The last column holds the actions: no caption, so the buttons get the full width of the card.
    expect(labels).toEqual([...headings.slice(0, -1), null]);
  });

  it('lists the lines waiting for a pay run and the last paid ones', async () => {
    render(<PayrollSettings />);
    const view = within(await panel());
    const waiting = await view.findByRole('table', { name: 'Pay lines waiting' });
    expect(within(waiting).getByText('Commission')).toBeInTheDocument();
    expect(within(waiting).getByText('$400.00')).toBeInTheDocument();
    expect(within(waiting).getByText('Sep 14, 2026 to Oct 11, 2026')).toBeInTheDocument();
    expect(within(waiting).getByText('Sample note')).toBeInTheDocument();
    const paid = view.getByRole('table', { name: 'Pay lines paid' });
    expect(within(paid).getByText('Review bonus')).toBeInTheDocument();
    expect(within(paid).getByText('Earned week only')).toBeInTheDocument();
    expect(within(paid).queryByRole('button', { name: /Remove/ })).toBeNull();
  });

  it('lists monthly score bonus, busy-season top prize, stay bonus and legacy reward lines in plain words without Remove', async () => {
    open = [
      line({ id: 'l-m', kind: 'monthly_score_bonus', amountCents: 20000 }),
      line({ id: 'l-p', kind: 'season_top_prize', amountCents: 50000 }),
      line({ id: 'l-y', kind: 'stay_bonus', amountCents: 150000 }),
      line({ id: 'l-s', kind: 'season_bonus', amountCents: 150000 }),
      line({ id: 'l-d', kind: 'december_gift', amountCents: 30000 }),
    ];
    render(<PayrollSettings />);
    const view = within(await panel());
    const waiting = await view.findByRole('table', { name: 'Pay lines waiting' });
    for (const word of ['Monthly score bonus', 'Busy-season top prize', 'Stay bonus', 'Season bonus', 'December gift']) {
      expect(within(waiting).getByText(word)).toBeInTheDocument();
    }
    // the pay run works these out itself: no Remove button for them (the commission line of the default fixture is not in this list)
    expect(within(waiting).queryByRole('button', { name: /Remove/ })).toBeNull();
  });

  it('adds a line and sends whole cents, the earned week and the span', async () => {
    render(<PayrollSettings />);
    const view = within(await panel());
    const form = await view.findByRole('form', { name: 'Add pay line' });
    expect(within(form).getByRole('button', { name: 'Add pay line' })).toBeDisabled();
    fireEvent.change(within(form).getByLabelText(/Employee/), { target: { value: 'tech-a' } });
    fireEvent.change(within(form).getByLabelText(/Kind/), { target: { value: 'health_allowance' } });
    fireEvent.change(within(form).getByLabelText(/Amount/), { target: { value: '46.15' } });
    fireEvent.change(within(form).getByLabelText('Covers from'), { target: { value: '2026-10-01' } });
    // A span with only one date stays closed.
    expect(within(form).getByRole('button', { name: 'Add pay line' })).toBeDisabled();
    fireEvent.change(within(form).getByLabelText('Covers to'), { target: { value: '2026-10-31' } });
    // The earned week follows the last covered date until the person picks one.
    expect(within(form).getByLabelText(/Earned in the week of/)).toHaveValue('2026-10-26');
    fireEvent.change(within(form).getByLabelText('Note'), { target: { value: ' Sample ' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add pay line' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ path: '/admin/payroll/pay-lines', method: 'POST' });
    expect(writes()[0].body).toEqual({
      kind: 'health_allowance', technicianId: 'tech-a', amountCents: 4615, earnedWeekStart: '2026-10-26',
      coversFrom: '2026-10-01', coversTo: '2026-10-31', note: 'Sample',
    });
    expect(await screen.findByText(/Pay line added/)).toBeInTheDocument();
  });

  it('offers an employee who has left, marked as a former employee', async () => {
    render(<PayrollSettings />);
    const form = await within(await panel()).findByRole('form', { name: 'Add pay line' });
    const employee = within(form).getByLabelText(/Employee/);
    expect(await within(employee).findByRole('option', { name: 'Sample Former (former employee)' })).toBeInTheDocument();
    expect(within(employee).getByRole('option', { name: 'Sample Alpha' })).toBeInTheDocument();
    expect(calls.some(c => c.path === '/admin/payroll/pay-lines/technicians')).toBe(true);
    fireEvent.change(employee, { target: { value: 'tech-c' } });
    fireEvent.change(within(form).getByLabelText(/Amount/), { target: { value: '400' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add pay line' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0].body).toMatchObject({ technicianId: 'tech-c', amountCents: 40000 });
  });

  it('corrects a waiting line and offers no Edit on one the portal wrote', async () => {
    open = [line({ editable: true }), line({ id: 'line-2', name: 'Sample Beta', editable: false })];
    render(<PayrollSettings />);
    const view = within(await panel());
    fireEvent.click(await view.findByRole('button', { name: 'Edit Commission for Sample Alpha' }));
    expect(view.queryByRole('button', { name: 'Edit Commission for Sample Beta' })).toBeNull();
    const form = await screen.findByRole('form', { name: 'Edit pay line' });
    expect(within(form).queryByLabelText(/Employee/)).toBeNull();
    expect(within(form).getByLabelText(/Amount/)).toHaveValue('400.00');
    expect(within(form).getByLabelText('Covers to')).toHaveValue('2026-10-11');
    fireEvent.change(within(form).getByLabelText(/Amount/), { target: { value: '450' } });
    fireEvent.submit(form);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({
      path: '/admin/payroll/pay-lines/line-1', method: 'PUT',
      body: { kind: 'commission', amountCents: 45000, earnedWeekStart: '2026-10-05', coversFrom: '2026-09-14', coversTo: '2026-10-11', note: 'Sample note' },
    });
    expect(await screen.findByText('Pay line saved.')).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Edit pay line' })).toBeNull();
  });

  it('removes a waiting line once the question is answered', async () => {
    render(<PayrollSettings />);
    const view = within(await panel());
    fireEvent.click(await view.findByRole('button', { name: 'Remove Commission for Sample Alpha' }));
    expect(await screen.findByText('Remove the $400.00 commission for Sample Alpha?')).toBeInTheDocument();
    expect(writes()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ path: '/admin/payroll/pay-lines/line-1', method: 'DELETE' });
    expect(await screen.findByText('Pay line removed.')).toBeInTheDocument();
  });

  it('shows the server answer when a line is refused', async () => {
    const original = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options = {}) => (path === '/admin/payroll/pay-lines' && options.method === 'POST'
      ? reply({ error: 'Pay lines are for W-2 employees.' }, false, 409)
      : original(path, options)));
    render(<PayrollSettings />);
    const form = await within(await panel()).findByRole('form', { name: 'Add pay line' });
    fireEvent.change(within(form).getByLabelText(/Employee/), { target: { value: 'tech-a' } });
    fireEvent.change(within(form).getByLabelText(/Amount/), { target: { value: '30' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add pay line' }));
    expect(await screen.findByText('Pay lines are for W-2 employees.')).toBeInTheDocument();
  });
});

describe('with the gate off', () => {
  it('shows no pay lines panel and no overtime coverage column', async () => {
    gateOn = false;
    const { rerender } = render(<PayrollSettings />);
    await waitFor(() => expect(calls.some(c => c.path.startsWith('/admin/payroll/pay-lines'))).toBe(true));
    expect(screen.queryByRole('region', { name: 'Pay lines' })).toBeNull();
    rerender(<PayrollSettings view="employees" />);
    await screen.findByRole('table', { name: 'W-2 employees' });
    expect(screen.queryByText('Federal overtime law covers')).toBeNull();
  });

  it('does not open the panel on a failure that is not the gate answer', async () => {
    const original = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => {
      if (!path.startsWith('/admin/payroll/pay-lines')) return original(path, options);
      calls.push({ path, method: 'GET' });
      return reply({ error: 'Payroll failed. Try again.' }, false, 500);
    });
    render(<PayrollSettings />);
    await waitFor(() => expect(calls.some(c => c.path.startsWith('/admin/payroll/pay-lines'))).toBe(true));
    expect(screen.queryByRole('region', { name: 'Pay lines' })).toBeNull();
  });
});

describe('overtime coverage setting', () => {
  it('shows each employee, saves a change and sends yes, no or cleared', async () => {
    render(<PayrollSettings view="employees" />);
    const table = await screen.findByRole('table', { name: 'W-2 employees' });
    expect(within(table).getByText('Federal overtime law covers')).toBeInTheDocument();
    // The card shows the value; the box to change it is in the Settings dialog of the employee.
    const cell = name => within(table).getByText(name).closest('tr').querySelector('[data-label="Federal overtime law covers"]');
    expect(cell('Sample Alpha')).toHaveTextContent('Not set');
    expect(cell('Sample Beta')).toHaveTextContent('Covered');
    fireEvent.click(within(table).getByRole('button', { name: 'Pay settings for Sample Alpha' }));
    const alpha = within(await screen.findByRole('dialog', { name: 'Pay settings for Sample Alpha' })).getByLabelText('Federal overtime law covers Sample Alpha');
    expect(alpha).toHaveValue('unset');
    fireEvent.change(alpha, { target: { value: 'yes' } });
    const row = alpha.closest('form');
    fireEvent.click(within(row).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ path: '/admin/payroll/technicians/tech-a/flsa-coverage', method: 'PUT' });
    expect(writes()[0].body).toEqual({ covered: true });
    expect(await screen.findByText('Overtime coverage saved for Sample Alpha.')).toBeInTheDocument();
  });
});

describe('pay run with pay lines', () => {
  async function openRun() {
    const original = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => (path === '/admin/payroll/runs'
      ? reply({ runs: [{ id: 'run-1', weekStart: '2026-10-12', payDate: '2026-10-23', status: 'finalized', totals }] })
      : original(path, options)));
    render(<PayrollSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /Open pay run for/ }));
    return screen.findByRole('table', { name: 'Paychecks' });
  }

  it('shows the lines and the HSA money on the check row', async () => {
    const table = await openRun();
    expect(within(table).getByText('Bonus, commission, allowance')).toBeInTheDocument();
    expect(within(table).getByText('$76.15')).toBeInTheDocument();
    expect(within(table).getByText('Overtime on additional earnings')).toBeInTheDocument();
    expect(within(table).getByText('$1.81')).toBeInTheDocument();
    expect(within(table).getByText('HSA from Waves')).toBeInTheDocument();
    expect(within(table).getByText('$200.00')).toBeInTheDocument();
  });

  it('adds tech rewards pay to the check row and the stub when a check holds it', async () => {
    const original = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => {
      if (path === '/admin/payroll/runs/run-1') return reply({ run: { ...RUN, checks: [check({ reviewBonusCents: 0, healthAllowanceCents: 0, hsaEmployerCents: 0, lineOvertimePremiumCents: 0, techRewardsCents: 30000 })] } });
      if (path === '/admin/payroll/checks/check-a/stub') return reply({ stub: { ...STUB, earnings: { ...STUB.earnings, techRewardsCents: 30000 } } });
      return original(path, options);
    });
    const table = await openRun();
    expect(within(table).getByText('$300.00')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Stub for Sample Alpha' }));
    const stub = within(await screen.findByLabelText('Pay stub'));
    const amounts = within(stub.getByRole('table', { name: 'Pay stub amounts' }));
    expect(amounts.getByText('Tech rewards')).toBeInTheDocument();
  });

  it('lists a gift that waits, and shows no such list on a run with none', async () => {
    await openRun();
    expect(screen.queryByRole('list', { name: 'Bonuses waiting' })).toBeNull();
    cleanup();
    const original = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => {
      if (path === '/admin/payroll/runs/run-1') return reply({ run: { ...RUN, techRewardsNotes: ['December gift for Sample Alpha waits: the week of Nov 2, 2026 is not paid yet. Only a pay run dated Feb 16, 2027 or earlier can add it'] } });
      return original(path, options);
    });
    await openRun();
    const list = await screen.findByRole('list', { name: 'Bonuses waiting' });
    expect(within(list).getByText('December gift for Sample Alpha waits: the week of Nov 2, 2026 is not paid yet. Only a pay run dated Feb 16, 2027 or earlier can add it')).toBeInTheDocument();
  });

  it('shows the lines and the employer HSA contribution on the stub, outside gross pay', async () => {
    await openRun();
    fireEvent.click(await screen.findByRole('button', { name: 'Stub for Sample Alpha' }));
    const stub = within(await screen.findByLabelText('Pay stub'));
    const amounts = within(stub.getByRole('table', { name: 'Pay stub amounts' }));
    expect(amounts.getByText('Review bonus')).toBeInTheDocument();
    expect(amounts.getByText('Health allowance')).toBeInTheDocument();
    expect(amounts.getByText('Overtime on additional earnings')).toBeInTheDocument();
    expect(amounts.queryByText('Commission')).toBeNull();
    expect(stub.getByText('Employer contributions')).toBeInTheDocument();
    expect(stub.getByText('HSA from Waves (not part of gross pay or taxes)')).toBeInTheDocument();
  });

  it('reloads the pay lines when the open run is finalized or voided', async () => {
    let status = 'draft';
    let paid = [];
    const original = adminFetch.getMockImplementation();
    const runNow = () => ({ ...RUN, status, checks: [check({ status })] });
    adminFetch.mockImplementation((path, options = {}) => {
      const method = options.method || 'GET';
      if (path === '/admin/payroll/runs') return reply({ runs: [{ id: 'run-1', weekStart: '2026-10-12', payDate: '2026-10-23', status, totals }] });
      if (path === '/admin/payroll/runs/run-1') return reply({ run: runNow() });
      if (path === '/admin/payroll/pay-lines?status=paid') return reply({ payLines: paid });
      if (path === '/admin/payroll/runs/run-1/finalize' && method === 'POST') {
        status = 'finalized'; paid = open.map(l => ({ ...l, status: 'paid', checkId: 'check-a' })); open = [];
        return reply({ run: runNow() });
      }
      if (path === '/admin/payroll/runs/run-1/void' && method === 'POST') {
        status = 'voided'; open = paid.map(l => ({ ...l, status: 'open', checkId: null })); paid = [];
        return reply({ run: runNow() });
      }
      return original(path, options);
    });
    render(<PayrollSettings />);
    const view = within(await panel());
    await view.findByRole('table', { name: 'Pay lines waiting' });
    fireEvent.click(await screen.findByRole('button', { name: /Open pay run for/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finalize' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, finalize' }));
    // The finalized run paid the line: it leaves the waiting list for the paid one.
    await waitFor(() => expect(view.queryByRole('table', { name: 'Pay lines waiting' })).toBeNull());
    expect(within(view.getByRole('table', { name: 'Pay lines paid' })).getByText('Commission')).toBeInTheDocument();

    fireEvent.click(await screen.findByRole('button', { name: 'Void' }));
    fireEvent.change(screen.getByLabelText(/Why are you voiding this pay run/), { target: { value: 'Redo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Void pay run' }));
    // The void reopened it: it waits again, with its Remove button.
    expect(await view.findByRole('button', { name: 'Remove Commission for Sample Alpha' })).toBeInTheDocument();
    expect(view.queryByRole('table', { name: 'Pay lines paid' })).toBeNull();
  });

  it('keeps the newest pay lines when an older request answers last', async () => {
    let reads = 0;
    let releaseOld;
    const original = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options = {}) => {
      if (path === '/admin/payroll/runs') return reply({ runs: [{ id: 'run-1', weekStart: '2026-10-12', payDate: '2026-10-23', status: 'finalized', totals }] });
      if (path === '/admin/payroll/pay-lines?status=open') {
        reads += 1;
        // The first read is slow. Its answer still holds a line that a pay run has paid since.
        if (reads === 1) return new Promise(resolve => { releaseOld = () => resolve(reply({ payLines: [line()] })); });
        return reply({ payLines: [] });
      }
      return original(path, options);
    });
    render(<PayrollSettings />);
    await waitFor(() => expect(releaseOld).toBeTypeOf('function'));
    // Opening a run starts a newer read, and it answers first.
    fireEvent.click(await screen.findByRole('button', { name: /Open pay run for/ }));
    const view = within(await panel());
    await waitFor(() => expect(reads).toBe(2));
    await act(async () => { releaseOld(); await new Promise(resolve => { setTimeout(resolve, 0); }); });
    expect(view.queryByRole('table', { name: 'Pay lines waiting' })).toBeNull();
    expect(view.queryByRole('button', { name: 'Remove Commission for Sample Alpha' })).toBeNull();
  });

  it('keeps the newest paid lines when an older request answers last', async () => {
    let reads = 0;
    let releaseOld;
    const original = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options = {}) => {
      if (path === '/admin/payroll/runs') return reply({ runs: [{ id: 'run-1', weekStart: '2026-10-12', payDate: '2026-10-23', status: 'finalized', totals }] });
      if (path === '/admin/payroll/pay-lines?status=open') return reply({ payLines: [] });
      if (path === '/admin/payroll/pay-lines?status=paid') {
        reads += 1;
        // The first read is slow. Its answer is from before a pay run paid the line.
        if (reads === 1) return new Promise(resolve => { releaseOld = () => resolve(reply({ payLines: [] })); });
        return reply({ payLines: [line({ status: 'paid', checkId: 'check-a' })] });
      }
      return original(path, options);
    });
    render(<PayrollSettings />);
    await waitFor(() => expect(releaseOld).toBeTypeOf('function'));
    fireEvent.click(await screen.findByRole('button', { name: /Open pay run for/ }));
    const view = within(await panel());
    expect(within(await view.findByRole('table', { name: 'Pay lines paid' })).getByText('Commission')).toBeInTheDocument();
    await act(async () => { releaseOld(); await new Promise(resolve => { setTimeout(resolve, 0); }); });
    expect(within(view.getByRole('table', { name: 'Pay lines paid' })).getByText('Commission')).toBeInTheDocument();
  });

  it('shows none of it when the checks carry no pay line figures', async () => {
    const original = adminFetch.getMockImplementation();
    const plain = check({ reviewBonusCents: 0, healthAllowanceCents: 0, hsaEmployerCents: 0, lineOvertimePremiumCents: 0 });
    adminFetch.mockImplementation((path, options) => (path === '/admin/payroll/runs/run-1'
      ? reply({ run: { ...RUN, checks: [plain] } })
      : original(path, options)));
    const table = await openRun();
    expect(within(table).queryByText('Bonus, commission, allowance')).toBeNull();
    expect(within(table).queryByText('HSA from Waves')).toBeNull();
  });
});
