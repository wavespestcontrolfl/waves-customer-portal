// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PayrollSettings from './PayrollSettings';
import { defaultPayDate, lastFinishedWeekStart, weekLabel } from './payrollFormat';
import { adminFetch } from '../../lib/adminFetch';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));

const reply = (body, ok = true, status = ok ? 200 : 400) => Promise.resolve({
  ok, status, json: async () => body, blob: async () => new Blob([String(body)], { type: 'text/csv' }),
});

const check = (patch = {}) => ({
  id: 'check-a', technicianId: 'tech-a', name: 'Sample Alpha', status: 'draft', hourlyRate: '22.00',
  regularHours: '40.00', overtimeHours: '2.00', payMethod: 'check', checkNumber: null,
  grossCents: 94600, federalIncomeTaxCents: 6100, socialSecurityCents: 5865, medicareCents: 1372,
  additionalMedicareCents: 0, netCents: 81263, ...patch,
});
const totals = { checkCount: 1, grossCents: 94600, employeeTaxesCents: 13337, netCents: 81263, employerTaxesCents: 10359 };
const run = (patch = {}) => ({
  id: 'run-1', weekStart: '2026-10-12', weekEnd: '2026-10-18', payDate: '2026-10-23', status: 'draft',
  checks: [check()], blocked: [], waiting: [], stale: false, token: 'token-1', totals, voidReason: null, ...patch,
});
const listItem = (patch = {}) => ({ id: 'run-1', weekStart: '2026-10-12', weekEnd: '2026-10-18', payDate: '2026-10-23', status: 'draft', totals, ...patch });
const STUB = {
  checkId: 'check-a', runId: 'run-1',
  employer: { name: 'Waves Pest Control, LLC', addressLine: '13649 Luxe Ave #110, Bradenton, FL 34211' },
  employee: { name: 'Sample Alpha', ssnLast4: '4321' },
  payPeriod: { start: '2026-10-12', end: '2026-10-18' }, payDate: '2026-10-23',
  hours: { regular: '40.00', overtime: '2.00' }, hourlyRate: '22.00',
  earnings: { regularPayCents: 88000, overtimePayCents: 6600, grossCents: 94600 },
  taxes: { federalIncomeTaxCents: 6100, socialSecurityCents: 5865, medicareCents: 1372, additionalMedicareCents: 0, totalCents: 13337 },
  netCents: 81263, payMethod: 'check', checkNumber: '1001',
  ytd: { grossCents: 189200, federalIncomeTaxCents: 12200, socialSecurityCents: 11730, medicareCents: 2744, additionalMedicareCents: 0, netCents: 162526 },
};

let calls;
let runs;
let current;
let writeReply;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-25T15:00:00Z'));
  calls = [];
  runs = [];
  current = run();
  writeReply = null;
  adminFetch.mockReset();
  adminFetch.mockImplementation((path, options = {}) => {
    const method = options.method || 'GET';
    calls.push({ path, method, body: options.body });
    if (method !== 'GET') {
      if (writeReply) return writeReply(path, method, options);
      if (path.endsWith('/check-number')) return reply({ check: check({ status: 'finalized', checkNumber: options.body.checkNumber }) });
      return reply({ run: current });
    }
    if (path === '/admin/payroll/technicians') return reply({ technicians: [] });
    if (path === '/admin/payroll/runs') return reply({ runs });
    if (path === '/admin/payroll/runs/run-1') return reply({ run: current });
    if (path === '/admin/payroll/runs/run-1/export.csv') return reply('Employee\nSample Alpha');
    if (path === '/admin/payroll/checks/check-a/stub') return reply({ stub: STUB });
    return reply({}, false, 404);
  });
  URL.createObjectURL = vi.fn(() => 'blob:csv');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const writes = () => calls.filter(c => c.method !== 'GET');
let page;
const openForms = () => { page.rerender(<PayrollSettings view="forms" />); page.rerender(<PayrollSettings />); };
async function startRun(patch) {
  if (patch) current = run(patch);
  page = render(<PayrollSettings />);
  const section = await screen.findByRole('region', { name: 'Pay runs' });
  fireEvent.click(within(section).getByRole('button', { name: 'New pay run' }));
  return screen.findByLabelText(/Pay run for/);
}

describe('Pay runs section', () => {
  it('shows the four newest runs and the rest with Load', async () => {
    runs = Array.from({ length: 6 }, (_, n) => listItem({ id: `run-${n}`, status: 'finalized' }));
    render(<PayrollSettings />);
    const list = await screen.findByRole('table', { name: 'Pay runs list' });
    expect(within(list).getAllByRole('button')).toHaveLength(4);
    fireEvent.click(screen.getByRole('button', { name: 'Load more pay runs' }));
    expect(within(list).getAllByRole('button')).toHaveLength(6);
    expect(screen.queryByRole('button', { name: 'Load more pay runs' })).toBeNull();
  });

  it('shows the finished weeks and the Friday after as the default pay date', async () => {
    runs = [listItem({ status: 'finalized' }), listItem({ id: 'run-0', weekStart: '2026-10-05', payDate: '2026-10-16', status: 'voided' })];
    render(<PayrollSettings />);
    const section = await screen.findByRole('region', { name: 'Pay runs' });
    const week = within(section).getByLabelText('Week');
    expect(week).toHaveValue('2026-10-12');
    expect(Array.from(week.querySelectorAll('option'))[0].textContent).toBe('Oct 12, 2026 to Oct 18, 2026');
    expect(within(section).getByLabelText('Pay date')).toHaveValue('2026-10-23');
    fireEvent.change(week, { target: { value: '2026-10-05' } });
    expect(within(section).getByLabelText('Pay date')).toHaveValue('2026-10-16');
    const list = within(section).getByRole('table', { name: 'Pay runs list' });
    expect(within(list).getByText('Final')).toBeInTheDocument();
    expect(within(list).getByText('Voided')).toBeInTheDocument();
    expect(within(list).getAllByText('$946.00')).toHaveLength(2);
  });

  // Phone first: up to 1100px each pay run is a card, and each value names its column.
  it('labels each value of a pay run with its column heading, so a phone card names it', async () => {
    runs = [listItem({ status: 'finalized' })];
    render(<PayrollSettings />);
    const table = within(await screen.findByRole('region', { name: 'Pay runs' })).getByRole('table', { name: 'Pay runs list' });
    expect(table.parentElement.classList.contains('ui-records-table')).toBe(true);
    const headings = within(table).getAllByRole('columnheader').map(heading => heading.textContent);
    const labels = Array.from(table.querySelectorAll('tbody tr')[0].querySelectorAll('td')).map(cell => cell.getAttribute('data-label'));
    // The last column holds the actions: no caption, so the buttons get the full width of the card.
    expect(labels).toEqual([...headings.slice(0, -1), null]);
  });

  it('works out the default week and pay date from the calendar, not the clock zone', () => {
    expect(lastFinishedWeekStart('2026-10-25')).toBe('2026-10-12');
    expect(lastFinishedWeekStart('2026-10-26')).toBe('2026-10-19');
    expect(defaultPayDate('2026-12-28')).toBe('2027-01-08');
    expect(weekLabel('2026-12-28')).toBe('Dec 28, 2026 to Jan 3, 2027');
  });

  it('starts a pay run for the picked week and pay date, and shows one row per tech', async () => {
    const detail = await startRun();
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ path: '/admin/payroll/runs', method: 'POST', body: { weekStart: '2026-10-12', payDate: '2026-10-23' } });
    const table = within(detail).getByRole('table', { name: 'Paychecks' });
    const row = within(table.querySelector('tbody tr'));
    for (const text of ['Sample Alpha', '40.00 h', '2.00 h', '$22.00', '$946.00', '$61.00', '$58.65', '$13.72', '$812.63']) {
      expect(row.getByText(text)).toBeInTheDocument();
    }
    const totalsList = within(detail).getByLabelText('Run totals');
    expect(totalsList).toHaveTextContent('Gross pay$946.00');
    expect(totalsList).toHaveTextContent('Employer taxes (you pay these)$103.59');
    expect(within(detail).queryByRole('columnheader', { name: 'Check' })).toBeNull();
  });

  it('shows who is blocked or waiting with the reason, and keeps Finalize off', async () => {
    const detail = await startRun({
      waiting: [{ technicianId: 't2', name: 'Sample Waiting', reason: 'Timesheet for this week is not approved yet' }],
      blocked: [{ technicianId: 't3', name: 'Sample NoRate', reason: 'No pay rate set' }],
    });
    const view = within(detail);
    expect(view.getByRole('list', { name: 'Waiting for approval' })).toHaveTextContent('Sample WaitingTimesheet for this week is not approved yet');
    expect(view.getByRole('list', { name: 'Blocked' })).toHaveTextContent('Sample NoRateNo pay rate set');
    expect(view.getByRole('button', { name: 'Finalize' })).toBeDisabled();
  });

  it('asks for confirmation in the page before it finalizes, and sends the token it showed', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockImplementation(() => true);
    const detail = await startRun();
    const view = within(detail);
    await waitFor(() => expect(writes()).toHaveLength(1));
    fireEvent.click(view.getByRole('button', { name: 'Finalize' }));
    expect(writes()).toHaveLength(1);
    const group = view.getByRole('group', { name: 'Confirm finalize' });
    expect(group).toHaveTextContent('Finalize this pay run?');
    current = run({ status: 'finalized', checks: [check({ status: 'finalized' })] });
    fireEvent.click(within(group).getByRole('button', { name: 'Yes, finalize' }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toMatchObject({ path: '/admin/payroll/runs/run-1/finalize', method: 'POST', body: { token: 'token-1' } });
    await screen.findByText('Pay run finalized.');
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('can be cancelled at the confirm step without a write', async () => {
    const detail = await startRun();
    const view = within(detail);
    fireEvent.click(view.getByRole('button', { name: 'Finalize' }));
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(view.queryByRole('group', { name: 'Confirm finalize' })).toBeNull();
    expect(writes()).toHaveLength(1);
  });

  it('shows the server message and the new numbers when the hours changed', async () => {
    const detail = await startRun();
    const view = within(detail);
    writeReply = (path) => (path.endsWith('/finalize')
      ? reply({ error: 'Hours or settings changed. Review the new numbers.' }, false, 409)
      : reply({ run: current }));
    fireEvent.click(view.getByRole('button', { name: 'Finalize' }));
    current = run({ token: 'token-2', checks: [check({ regularHours: '41.00' })] });
    fireEvent.click(view.getByRole('button', { name: 'Yes, finalize' }));
    expect(await view.findByRole('alert')).toHaveTextContent('Hours or settings changed. Review the new numbers.');
    await waitFor(() => expect(view.getByText('41.00 h')).toBeInTheDocument());
    expect(view.queryByRole('group', { name: 'Confirm finalize' })).toBeNull();
  });

  it('turns Finalize off and asks for a recompute when the draft is out of date', async () => {
    const detail = await startRun({ stale: true });
    const view = within(detail);
    expect(view.getByRole('status')).toHaveTextContent('Press Recompute');
    expect(view.getByRole('button', { name: 'Finalize' })).toBeDisabled();
    fireEvent.click(view.getByRole('button', { name: 'Recompute' }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toMatchObject({ path: '/admin/payroll/runs/run-1/recompute', method: 'POST' });
  });

  // Pre-push audit P1: the tax form figures below the pay runs went stale after a finalize or a void.
  it('asks for the tax form figures again after it finalizes, and after a void, even a failed one', async () => {
    const formReads = () => calls.filter(c => c.path.startsWith('/admin/payroll/forms')).length;
    const detail = await startRun();
    const view = within(detail);
    // Forms has been looked at once, so it is loaded and follows the pay runs.
    openForms();
    await waitFor(() => expect(formReads()).toBe(1));
    fireEvent.click(view.getByRole('button', { name: 'Recompute' }));
    await screen.findByText('Pay run recomputed.');
    expect(formReads()).toBe(1);
    fireEvent.click(view.getByRole('button', { name: 'Finalize' }));
    current = run({ status: 'finalized', checks: [check({ status: 'finalized' })] });
    fireEvent.click(within(view.getByRole('group', { name: 'Confirm finalize' })).getByRole('button', { name: 'Yes, finalize' }));
    await screen.findByText('Pay run finalized.');
    await waitFor(() => expect(formReads()).toBe(2));
    writeReply = () => reply({ error: 'Network trouble' }, false, 502);
    fireEvent.click(view.getByRole('button', { name: 'Void' }));
    const form = view.getByRole('form', { name: 'Void pay run' });
    fireEvent.change(within(form).getByLabelText(/Why are you voiding/), { target: { value: 'Wrong hours' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Void pay run' }));
    await waitFor(() => expect(formReads()).toBe(3));
  });

  it('needs a reason before it voids, then sends it', async () => {
    const detail = await startRun();
    const view = within(detail);
    fireEvent.click(view.getByRole('button', { name: 'Void' }));
    const form = view.getByRole('form', { name: 'Void pay run' });
    const submit = within(form).getByRole('button', { name: 'Void pay run' });
    expect(submit).toBeDisabled();
    fireEvent.change(within(form).getByLabelText(/Why are you voiding/), { target: { value: '   ' } });
    expect(submit).toBeDisabled();
    fireEvent.change(within(form).getByLabelText(/Why are you voiding/), { target: { value: ' Wrong hours ' } });
    expect(submit).toBeEnabled();
    current = run({ status: 'voided', voidReason: 'Wrong hours', checks: [check({ status: 'voided' })] });
    fireEvent.click(submit);
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toMatchObject({ path: '/admin/payroll/runs/run-1/void', method: 'POST', body: { reason: 'Wrong hours' } });
    await screen.findByText('Pay run voided.');
    await waitFor(() => expect(view.getByText('Voided: Wrong hours')).toBeInTheDocument());
    expect(view.queryByRole('button', { name: 'Void' })).toBeNull();
    expect(view.queryByRole('button', { name: 'Export CSV' })).toBeNull();
  });
});

describe('Finalized run', () => {
  const finalRun = (patch) => run({
    status: 'finalized',
    checks: [
      check({ status: 'finalized' }),
      check({ id: 'check-b', technicianId: 'tech-b', name: 'Sample Beta', payMethod: 'bank_transfer', status: 'finalized' }),
    ],
    ...patch,
  });

  async function openFinal() {
    current = finalRun();
    runs = [listItem({ status: 'finalized' })];
    render(<PayrollSettings />);
    const section = await screen.findByRole('region', { name: 'Pay runs' });
    fireEvent.click(await within(section).findByRole('button', { name: /Open pay run for/ }));
    return screen.findByLabelText(/Pay run for/);
  }

  it('offers a check number for paper checks only, and saves it', async () => {
    const detail = await openFinal();
    const view = within(detail);
    expect(view.queryByRole('button', { name: 'Finalize' })).toBeNull();
    expect(view.getByText('Bank transfer')).toBeInTheDocument();
    expect(view.queryByLabelText('Check number for Sample Beta')).toBeNull();
    const input = view.getByLabelText('Check number for Sample Alpha');
    const save = view.getByRole('button', { name: 'Save number' });
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: ' 1001 ' } });
    fireEvent.click(save);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ path: '/admin/payroll/checks/check-a/check-number', method: 'PUT', body: { checkNumber: ' 1001 ' } });
    await screen.findByText('Check number saved for Sample Alpha.');
  });

  it('shows each final check its bank status only when the server sends one', async () => {
    let detail = await openFinal();
    expect(within(detail).queryByRole('columnheader', { name: 'Bank' })).toBeNull();
    cleanup();
    current = finalRun({
      checks: [
        check({ status: 'finalized', bank: { state: 'matched', date: '2026-10-28' } }),
        check({ id: 'check-b', technicianId: 'tech-b', name: 'Sample Beta', payMethod: 'bank_transfer', status: 'finalized', bank: { state: 'needs_pick' } }),
        check({ id: 'check-c', technicianId: 'tech-c', name: 'Sample Gamma', status: 'finalized', bank: { state: 'not_seen' } }),
      ],
    });
    render(<PayrollSettings />);
    const section = await screen.findByRole('region', { name: 'Pay runs' });
    fireEvent.click(await within(section).findByRole('button', { name: /Open pay run for/ }));
    detail = await screen.findByLabelText(/Pay run for/);
    const view = within(detail);
    expect(view.getByRole('columnheader', { name: 'Bank' })).toBeInTheDocument();
    expect(view.getByText('Bank: matched Oct 28, 2026')).toBeInTheDocument();
    expect(view.getByText('Bank: needs your pick (Tax page, Bank Import)')).toBeInTheDocument();
    expect(view.getByText('Bank: not seen yet')).toBeInTheDocument();
  });

  it('opens a printable stub with the year-to-date column and no employer taxes', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const detail = await openFinal();
    fireEvent.click(within(detail).getByRole('button', { name: 'Stub for Sample Alpha' }));
    const dialog = await screen.findByRole('dialog');
    const stub = await within(dialog).findByLabelText('Pay stub');
    const fieldDocument = stub.querySelector('.waves-field-document-body');
    expect(fieldDocument).toHaveClass('field-document-scroll', 'pay-stub');
    expect(within(fieldDocument).getByRole('heading', { level: 1, name: 'Pay stub' })).toBeInTheDocument();
    expect(within(fieldDocument).getByText('Controlled staff document')).toBeInTheDocument();
    expect(fieldDocument.querySelector('img[alt="Waves Pest Control"]')).not.toBeNull();
    expect(stub).toHaveTextContent('Waves Pest Control, LLC');
    expect(stub).toHaveTextContent('SSN ending 4321');
    expect(stub).toHaveTextContent('Pay period Oct 12, 2026 to Oct 18, 2026');
    const table = within(stub).getByRole('table', { name: 'Pay stub amounts' });
    expect(within(table).getByText('This pay')).toBeInTheDocument();
    expect(within(table).getByText('Year to date')).toBeInTheDocument();
    const gross = within(table).getByText('Gross pay').closest('tr');
    expect(gross).toHaveTextContent('$946.00$1,892.00');
    expect(within(table).getByText('Net pay').closest('tr')).toHaveTextContent('$812.63$1,625.26');
    expect(stub.textContent).not.toMatch(/employer tax|FUTA|reemployment/i);
    expect(stub).toHaveTextContent('Check number1001');
    const printButton = within(dialog).getByRole('button', { name: 'Print' });
    expect(fieldDocument).not.toContainElement(printButton);
    expect(printButton.closest('.waves-field-no-print')).not.toBeNull();
    fireEvent.click(printButton);
    expect(print).toHaveBeenCalledTimes(1);
    print.mockRestore();
  });

  it('shows the SIMPLE IRA line on the stub so gross less taxes less the line equals net pay, and the year to date after savings end', async () => {
    const saved = { ...STUB };
    Object.assign(STUB, {
      preTaxDeductions: { simpleIraCents: 2838 },
      netCents: 81263 - 2838,
      ytd: { ...STUB.ytd, simpleIraCents: 5676, netCents: 162526 - 5676 },
    });
    try {
      const detail = await openFinal();
      fireEvent.click(within(detail).getByRole('button', { name: 'Stub for Sample Alpha' }));
      const stub = await within(await screen.findByRole('dialog')).findByLabelText('Pay stub');
      const table = within(stub).getByRole('table', { name: 'Pay stub amounts' });
      expect(within(table).getByText('SIMPLE IRA (pre-tax)').closest('tr')).toHaveTextContent('$28.38$56.76');
      expect(within(table).getByText('Net pay').closest('tr')).toHaveTextContent('$784.25$1,568.50');
      // $946.00 - $133.37 taxes - $28.38 = $784.25: the printed lines add up.
      expect(94600 - 13337 - 2838).toBe(78425);
    } finally {
      for (const key of Object.keys(STUB)) delete STUB[key];
      Object.assign(STUB, saved);
    }
  });

  it('a later check with no savings shows only the year to date on the SIMPLE IRA line; no savings at all shows no line', async () => {
    const saved = { ...STUB };
    STUB.ytd = { ...STUB.ytd, simpleIraCents: 5676 };
    try {
      const detail = await openFinal();
      fireEvent.click(within(detail).getByRole('button', { name: 'Stub for Sample Alpha' }));
      const stub = await within(await screen.findByRole('dialog')).findByLabelText('Pay stub');
      expect(within(stub).getByText('SIMPLE IRA (pre-tax)').closest('tr')).toHaveTextContent('$0.00$56.76');
    } finally {
      for (const key of Object.keys(STUB)) delete STUB[key];
      Object.assign(STUB, saved);
    }
    cleanup();
    const detail = await openFinal();
    fireEvent.click(within(detail).getByRole('button', { name: 'Stub for Sample Alpha' }));
    expect(await within(await screen.findByRole('dialog')).findByLabelText('Pay stub')).not.toHaveTextContent('SIMPLE IRA');
  });

  it('shows the production share line and its breakdown on the stub; a stub with no share shows neither', async () => {
    const saved = { ...STUB };
    STUB.earnings = {
      ...STUB.earnings, productionShareCents: 16200, grossCents: 112100,
      productionShare: { creditedCents: 378000, barCents: 270000, aboveBarCents: 108000, rateBps: 1500, barType: 'per_shift', shifts: 3, shareCents: 16200 },
    };
    try {
      const detail = await openFinal();
      fireEvent.click(within(detail).getByRole('button', { name: 'Stub for Sample Alpha' }));
      const stub = await within(await screen.findByRole('dialog')).findByLabelText('Pay stub');
      const table = within(stub).getByRole('table', { name: 'Pay stub amounts' });
      expect(within(table).getByText('Production share').closest('tr')).toHaveTextContent('$162.00');
      const breakdown = within(stub).getByLabelText('Production share breakdown');
      expect(breakdown).toHaveTextContent('Credited production$3,780.00');
      expect(breakdown).toHaveTextContent('Bar (3 shifts)$2,700.00');
      expect(breakdown).toHaveTextContent('Above the bar$1,080.00');
      expect(breakdown).toHaveTextContent('Rate15%');
      expect(breakdown).toHaveTextContent('Production share$162.00');

      // 5 worked stop-days with 4-shift bar cap labels both the applied bar count and worked count
      cleanup();
      STUB.earnings.productionShare = { ...STUB.earnings.productionShare, shifts: 5, barShifts: 4 };
      const detail5 = await openFinal();
      fireEvent.click(within(detail5).getByRole('button', { name: 'Stub for Sample Alpha' }));
      const stub5 = await within(await screen.findByRole('dialog')).findByLabelText('Pay stub');
      expect(within(stub5).getByLabelText('Production share breakdown')).toHaveTextContent('Bar (4 shifts max; 5 worked)$2,700.00');
    } finally {
      for (const key of Object.keys(STUB)) delete STUB[key];
      Object.assign(STUB, saved);
    }
    cleanup();
    const detail = await openFinal();
    fireEvent.click(within(detail).getByRole('button', { name: 'Stub for Sample Alpha' }));
    const plain = await within(await screen.findByRole('dialog')).findByLabelText('Pay stub');
    expect(plain).not.toHaveTextContent('Production share');
  });

  it('a check whose only extra pay is a production share still labels its overtime "Overtime on additional earnings", on the run table and the stub', async () => {
    const shareOnly = check({
      productionShareCents: 16200, lineOvertimePremiumCents: 900, reviewBonusCents: 0, commissionCents: 0, healthAllowanceCents: 0,
      productionShare: { needsReviewCount: 0 },
    });
    const detail = await startRun({ checks: [shareOnly], totals: { ...totals, productionShareCents: 16200 } });
    const view = within(detail);
    expect(view.getByRole('columnheader', { name: 'Overtime on additional earnings' })).toBeInTheDocument();
    expect(view.getByRole('columnheader', { name: 'Production share' })).toBeInTheDocument();
    const cells = Array.from(view.getByRole('table', { name: 'Paychecks' }).querySelectorAll('tbody tr')[0].querySelectorAll('td')).map(cell => cell.textContent);
    expect(cells).toContain('$9.00');
    expect(cells).toContain('$162.00');
    cleanup();
    const saved = { ...STUB };
    STUB.earnings = { ...STUB.earnings, productionShareCents: 16200, lineOvertimePremiumCents: 900, grossCents: 112100 };
    try {
      const final = await openFinal();
      fireEvent.click(within(final).getByRole('button', { name: 'Stub for Sample Alpha' }));
      const stub = await within(await screen.findByRole('dialog')).findByLabelText('Pay stub');
      const table = within(stub).getByRole('table', { name: 'Pay stub amounts' });
      expect(within(table).getByText('Overtime on additional earnings').closest('tr')).toHaveTextContent('$9.00');
      expect(stub).not.toHaveTextContent('Overtime on bonus, commission and allowance');
    } finally {
      for (const key of Object.keys(STUB)) delete STUB[key];
      Object.assign(STUB, saved);
    }
  });

  it('shows the breakdown on a stub with a $0 share (under the bar) and no earning row', async () => {
    const saved = { ...STUB };
    STUB.earnings = {
      ...STUB.earnings,
      productionShare: { creditedCents: 50000, barCents: 90000, aboveBarCents: 0, rateBps: 1500, barType: 'per_shift', shifts: 1, shareCents: 0 },
    };
    try {
      const detail = await openFinal();
      fireEvent.click(within(detail).getByRole('button', { name: 'Stub for Sample Alpha' }));
      const stub = await within(await screen.findByRole('dialog')).findByLabelText('Pay stub');
      const table = within(stub).getByRole('table', { name: 'Pay stub amounts' });
      expect(within(table).queryByText('Production share')).toBeNull();
      const breakdown = within(stub).getByLabelText('Production share breakdown');
      expect(breakdown).toHaveTextContent('Credited production$500.00');
      expect(breakdown).toHaveTextContent('Bar (1 shift)$900.00');
      expect(breakdown).toHaveTextContent('Production share$0.00');
    } finally {
      for (const key of Object.keys(STUB)) delete STUB[key];
      Object.assign(STUB, saved);
    }
  });

  it('shows the eligible single-stop excess basis on the pay stub for full, bridge-bar, and below-bar weeks', async () => {
    const cases = [
      {
        figures: {
          creditedCents: 540000, pooledCreditedCents: 500000, barCents: 418180, aboveBarCents: 121820,
          rateBps: 2200, barType: 'per_shift', shifts: 4, shareCents: 22000,
          tier1CapCents: 500000, tier1Cents: 81820, tier1ShareCents: 18000, tier2RateBps: 1500, tier2Cents: 0, tier2ShareCents: 0,
          singleStopCapCents: 45000, singleStopExcessRateBps: 1000, singleStopExcessCents: 40000,
          singleStopExcessAboveBarCents: 40000, singleStopExcessShareCents: 4000,
        },
        expected: 'Over $450.00/stop (10% of $400.00)$40.00',
      },
      {
        figures: {
          creditedCents: 130000, pooledCreditedCents: 90000, barCents: 104545, aboveBarCents: 25455,
          rateBps: 2200, barType: 'per_shift', shifts: 1, shareCents: 2546,
          tier1CapCents: 125000, tier1Cents: 0, tier1ShareCents: 0, tier2RateBps: 1500, tier2Cents: 0, tier2ShareCents: 0,
          singleStopCapCents: 45000, singleStopExcessRateBps: 1000, singleStopExcessCents: 40000,
          singleStopExcessAboveBarCents: 25455, singleStopExcessShareCents: 2546,
        },
        expected: 'Over $450.00/stop (10% of $254.55 above bar; $145.45 toward bar)$25.46',
      },
      {
        figures: {
          creditedCents: 85000, pooledCreditedCents: 45000, barCents: 104545, aboveBarCents: 0,
          rateBps: 2200, barType: 'per_shift', shifts: 1, shareCents: 0,
          tier1CapCents: 125000, tier1Cents: 0, tier1ShareCents: 0, tier2RateBps: 1500, tier2Cents: 0, tier2ShareCents: 0,
          singleStopCapCents: 45000, singleStopExcessRateBps: 1000, singleStopExcessCents: 40000,
          singleStopExcessAboveBarCents: 0, singleStopExcessShareCents: 0,
        },
        expected: 'Over $450.00/stop ($0.00 above bar; $400.00 toward bar)$0.00',
      },
    ];
    for (const c of cases) {
      const saved = { ...STUB };
      STUB.earnings = { ...STUB.earnings, productionShareCents: c.figures.shareCents, productionShare: c.figures };
      try {
        const detail = await openFinal();
        fireEvent.click(within(detail).getByRole('button', { name: 'Stub for Sample Alpha' }));
        const stub = await within(await screen.findByRole('dialog')).findByLabelText('Pay stub');
        expect(within(stub).getByLabelText('Production share breakdown')).toHaveTextContent(c.expected);
      } finally {
        for (const key of Object.keys(STUB)) delete STUB[key];
        Object.assign(STUB, saved);
        cleanup();
      }
    }
  });

  it('adds a production share column and run total only when a check paid one, and lists the stops to review on a draft', async () => {
    const detail = await startRun({
      checks: [check({ productionShareCents: 16200, productionShare: { needsReviewCount: 2 } }), check({ id: 'check-b', name: 'Sample Beta' })],
      totals: { ...totals, productionShareCents: 16200 },
      productionShareNotes: ['Sample Alpha: 2 stops need review for the production share. They pay $0 in the share until fixed.'],
    });
    const view = within(detail);
    expect(view.getByRole('columnheader', { name: 'Production share' })).toBeInTheDocument();
    const rows = view.getByRole('table', { name: 'Paychecks' }).querySelectorAll('tbody tr');
    expect(rows[0]).toHaveTextContent('$162.00');
    expect(view.getByLabelText('Run totals')).toHaveTextContent('Production share (in gross pay)$162.00');
    expect(view.getByLabelText('Production share stops to review')).toHaveTextContent('Sample Alpha: 2 stops need review');
    // the run can still be finalized with stops to review
    expect(view.getByRole('button', { name: 'Finalize' })).toBeEnabled();
    cleanup();
    const plain = await startRun({});
    expect(within(plain).queryByRole('columnheader', { name: 'Production share' })).toBeNull();
    expect(within(plain).getByLabelText('Run totals')).not.toHaveTextContent('Production share');
    expect(within(plain).queryByLabelText('Production share stops to review')).toBeNull();
  });

  it('says so on a check drafted with no W-4 on file (the IRS default)', async () => {
    const detail = await startRun({ checks: [check({ w4Default: true }), check({ id: 'check-b', name: 'Sample Beta' })] });
    const rows = within(detail).getByRole('table', { name: 'Paychecks' }).querySelectorAll('tbody tr');
    expect(rows[0]).toHaveTextContent('No W-4 on file: withheld as single, no adjustments (IRS default)');
    expect(rows[1]).not.toHaveTextContent('No W-4 on file');
  });

  it('says so on the stub only when the check had no W-4 election', async () => {
    const detail = await openFinal();
    fireEvent.click(within(detail).getByRole('button', { name: 'Stub for Sample Alpha' }));
    expect(await within(await screen.findByRole('dialog')).findByLabelText('Pay stub')).not.toHaveTextContent('No W-4 on file');
  });

  it('shows the no-W-4 note on the stub when the stub says so', async () => {
    STUB.w4Default = true;
    try {
      const detail = await openFinal();
      fireEvent.click(within(detail).getByRole('button', { name: 'Stub for Sample Alpha' }));
      const stub = await within(await screen.findByRole('dialog')).findByLabelText('Pay stub');
      expect(stub).toHaveTextContent('No W-4 on file: withheld as single, no adjustments (IRS default)');
    } finally {
      delete STUB.w4Default;
    }
  });

  it('downloads the CSV from the export route', async () => {
    const detail = await openFinal();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fireEvent.click(within(detail).getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(calls.some(c => c.path === '/admin/payroll/runs/run-1/export.csv' && c.method === 'GET')).toBe(true);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    click.mockRestore();
  });
});

describe('Mercury paychecks', () => {
  const pay = (patch = {}) => ({ state: 'none', canPaper: true, canSendAgain: null, ...patch });
  const info = (patch = {}) => ({ payEnabled: true, configured: true, eligibleCount: 1, missingRecipient: [], canSend: true, ...patch });
  const mercuryRun = (checks, mercury) => run({
    status: 'finalized',
    checks: checks.map(([id, name, patch]) => check({ id, technicianId: `tech-${id}`, name, payMethod: 'bank_transfer', status: 'finalized', ...patch })),
    ...(mercury ? { mercury } : {}),
  });
  const PREVIEW = {
    eligible: [{ checkId: 'check-a', name: 'Sample Alpha', netCents: 81263 }], skipped: [],
    funding: { short: true, text: 'Mercury shows $10.00 available. This run needs $812.63: $812.63 in all.' },
    key: { stale: true, text: 'First payment: check the Mercury key still allows payment requests.' },
    approveBy: { text: 'Approve in Mercury by Wed, Oct 21 at 5 PM ET so the pay lands on Fri, Oct 23.' },
  };

  async function openFinal(checks, mercury = info()) {
    current = mercuryRun(checks, mercury);
    runs = [listItem({ status: 'finalized' })];
    render(<PayrollSettings />);
    const section = await screen.findByRole('region', { name: 'Pay runs' });
    fireEvent.click(await within(section).findByRole('button', { name: /Open pay run for/ }));
    return within(await screen.findByLabelText(/Pay run for/));
  }

  it('shows nothing about Mercury when the server sends no payment (gates off)', async () => {
    const view = await openFinal([['check-a', 'Sample Alpha', {}]], null);
    expect(view.queryByRole('columnheader', { name: 'Mercury' })).toBeNull();
    expect(view.queryByRole('button', { name: 'Send to Mercury' })).toBeNull();
  });

  it.each([
    [{ state: 'requested' }, 'Waiting for your approval in Mercury'],
    [{ state: 'approved' }, 'Approved'],
    [{ state: 'sent', postedOn: '2026-10-23' }, 'Sent Oct 23, 2026'],
    [{ state: 'failed', error: 'Mercury refused the request (HTTP 400)' }, 'Failed'],
    [{ state: 'rejected' }, 'Rejected'],
    [{ state: 'cancelled' }, 'Cancelled'],
    [{ state: 'returned' }, 'Returned'],
    [{ state: 'unknown' }, 'Outcome unknown'],
    [{ state: 'paper', checkNumber: '1001' }, 'Paid by check #1001'],
    [{ state: 'none' }, 'Not sent'],
  ])('shows the chip for %j', async (payment, words) => {
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay(payment) }]], info({ canSend: false }));
    expect(view.getByRole('columnheader', { name: 'Mercury' })).toBeInTheDocument();
    expect(view.getByText(words)).toBeInTheDocument();
    if (payment.error) expect(view.getByText(payment.error)).toBeInTheDocument();
  });

  it('Send to Mercury shows the three warnings first, sends nothing until confirmed, then reports each check', async () => {
    writeReply = (path) => reply({ results: [{ checkId: 'check-a', name: 'Sample Alpha', outcome: 'requested' }, { checkId: 'check-b', name: 'Sample Beta', outcome: 'skipped', reason: 'no_recipient' }], run: current });
    const base = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => (path === '/admin/payroll/runs/run-1/send-preview' ? (calls.push({ path, method: 'GET' }), reply({ preview: PREVIEW })) : base(path, options)));
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay() }]]);
    fireEvent.click(view.getByRole('button', { name: 'Send to Mercury' }));
    const confirm = within(await screen.findByRole('group', { name: 'Confirm send to Mercury' }));
    expect(confirm.getByText(/Nothing is paid until you approve each one in the Mercury app/)).toBeInTheDocument();
    expect(confirm.getByText(PREVIEW.funding.text)).toBeInTheDocument();
    expect(confirm.getByText(PREVIEW.key.text)).toBeInTheDocument();
    expect(confirm.getByText(PREVIEW.approveBy.text)).toBeInTheDocument();
    expect(writes()).toHaveLength(0);
    fireEvent.click(confirm.getByRole('button', { name: 'Yes, send to Mercury' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ path: '/admin/payroll/runs/run-1/send', method: 'POST' });
    await screen.findByText('Asked Mercury for 1 payment. Approve them in the Mercury app.');
    const results = within(await screen.findByRole('list', { name: 'Send results' }));
    expect(results.getByText(/Sample Beta: no Mercury recipient id/)).toBeInTheDocument();
  });

  it.each([
    [['unknown'], 'We cannot tell if Mercury got 1 request. Look in Mercury before you send again.'],
    [['requested', 'unknown', 'unknown'], 'Asked Mercury for 1 payment. Approve them in the Mercury app. We cannot tell if Mercury got 2 requests. Look in Mercury before you send again.'],
    [['failed'], 'Mercury did not take 1 request. Look at the payments below.'],
    [['skipped'], 'Nothing was sent to Mercury.'],
  ])('after Send, %j: never "nothing was sent" when a request may have reached Mercury', async (outcomes, message) => {
    writeReply = () => reply({ results: outcomes.map((outcome, i) => ({ checkId: `check-${i}`, name: `Sample ${i}`, outcome, ...(outcome === 'skipped' ? { reason: 'no_recipient' } : {}) })), run: current });
    const base = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => (path.endsWith('/send-preview') ? reply({ preview: PREVIEW }) : base(path, options)));
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay() }]]);
    fireEvent.click(view.getByRole('button', { name: 'Send to Mercury' }));
    fireEvent.click(within(await screen.findByRole('group', { name: 'Confirm send to Mercury' })).getByRole('button', { name: 'Yes, send to Mercury' }));
    await screen.findByText(message);
  });

  it('can be cancelled at the confirm step without a write, and names who has no recipient id', async () => {
    const base = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => (path.endsWith('/send-preview') ? reply({ preview: PREVIEW }) : base(path, options)));
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay() }]], info({ missingRecipient: ['Sample Beta'] }));
    expect(view.getByText(/No Mercury recipient id yet for Sample Beta/)).toBeInTheDocument();
    fireEvent.click(view.getByRole('button', { name: 'Send to Mercury' }));
    fireEvent.click(within(await screen.findByRole('group', { name: 'Confirm send to Mercury' })).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: 'Confirm send to Mercury' })).toBeNull();
    expect(writes()).toHaveLength(0);
  });

  it('has no Send button when the pay gate is off, or nothing can be sent', async () => {
    let view = await openFinal([['check-a', 'Sample Alpha', { payment: pay() }]], info({ payEnabled: false }));
    expect(view.queryByRole('button', { name: 'Send to Mercury' })).toBeNull();
    cleanup();
    view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ state: 'requested', canPaper: false }) }]], info({ canSend: false, eligibleCount: 0 }));
    expect(view.queryByRole('button', { name: 'Send to Mercury' })).toBeNull();
  });

  it('Send again after a failure asks first, then posts', async () => {
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ state: 'failed', canSendAgain: 'yes' }) }]], info({ canSend: false }));
    fireEvent.click(view.getByRole('button', { name: 'Send again for Sample Alpha' }));
    expect(writes()).toHaveLength(0);
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm send again for Sample Alpha' })).getByRole('button', { name: 'Yes, send again' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ path: '/admin/payroll/checks/check-a/send-again', method: 'POST', body: {} });
  });

  it('Send again after an unknown outcome needs the "Nothing is waiting in Mercury" box', async () => {
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ state: 'unknown', canSendAgain: 'confirm' }) }]], info({ canSend: false }));
    expect(view.getByText(/Look in Mercury for a request of this amount before you send again/)).toBeInTheDocument();
    fireEvent.click(view.getByRole('button', { name: 'Send again for Sample Alpha' }));
    const group = within(screen.getByRole('group', { name: 'Confirm send again for Sample Alpha' }));
    const go = group.getByRole('button', { name: 'Yes, send again' });
    expect(go).toBeDisabled();
    fireEvent.click(group.getByLabelText('Nothing is waiting in Mercury'));
    expect(go).toBeEnabled();
    fireEvent.click(go);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ path: '/admin/payroll/checks/check-a/send-again', body: { confirmNothingWaiting: true } });
  });

  it('records a paper check instead, and offers neither action while a payment is open', async () => {
    let view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ state: 'requested', canPaper: false }) }]], info({ canSend: false }));
    expect(view.queryByRole('button', { name: /Paid by paper check instead/ })).toBeNull();
    expect(view.queryByRole('button', { name: /Send again/ })).toBeNull();
    cleanup();
    view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ state: 'failed', canSendAgain: 'yes' }) }]], info({ canSend: false }));
    fireEvent.click(view.getByRole('button', { name: 'Paid by paper check instead for Sample Alpha' }));
    const form = within(screen.getByRole('form', { name: 'Paper check for Sample Alpha' }));
    const save = form.getByRole('button', { name: 'Save paper check' });
    expect(save).toBeDisabled();
    fireEvent.change(form.getByLabelText('Paper check number for Sample Alpha'), { target: { value: '2001' } });
    fireEvent.click(save);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ path: '/admin/payroll/checks/check-a/paper', method: 'POST', body: { checkNumber: '2001' } });
    await screen.findByText('Recorded a paper check for Sample Alpha.');
  });

  it('Send again says so when Mercury did not take the new request', async () => {
    writeReply = () => reply({ result: { outcome: 'failed' }, run: current });
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ state: 'failed', canSendAgain: 'yes' }) }]], info({ canSend: false }));
    fireEvent.click(view.getByRole('button', { name: 'Send again for Sample Alpha' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm send again for Sample Alpha' })).getByRole('button', { name: 'Yes, send again' }));
    await screen.findByText('Mercury did not take the new request for Sample Alpha. Look at the payment below.');
    expect(screen.queryByText(/Approve it in the Mercury app/)).toBeNull();
  });

  it('an unknown outcome can be linked to the Mercury request by its id', async () => {
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ id: 'pay-1', state: 'unknown', canSendAgain: 'confirm' }) }]], info({ canSend: false }));
    fireEvent.click(view.getByRole('button', { name: 'Link the Mercury request for Sample Alpha' }));
    const form = within(screen.getByRole('form', { name: 'Link request for Sample Alpha' }));
    const save = form.getByRole('button', { name: 'Link request' });
    expect(save).toBeDisabled();
    fireEvent.change(form.getByLabelText('Mercury request id for Sample Alpha'), { target: { value: 'req-123' } });
    fireEvent.click(save);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ path: '/admin/payroll/payments/pay-1/link-request', method: 'POST', body: { requestId: 'req-123' } });
    await screen.findByText('Linked the Mercury request for Sample Alpha.');
  });

  it('labels each figure of a paycheck with its column heading, so a phone card names the figure', async () => {
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ id: 'pay-1', state: 'unknown', canSendAgain: 'confirm' }) }]], info({ canSend: false }));
    const table = view.getByRole('table', { name: 'Paychecks' });
    const headings = within(table).getAllByRole('columnheader').map(heading => heading.textContent);
    const labels = Array.from(table.querySelectorAll('tbody tr')[0].querySelectorAll('td')).map(cell => cell.getAttribute('data-label'));
    expect(headings).toEqual(expect.arrayContaining(['Employee', 'Regular', 'Net', 'Check', 'Mercury']));
    expect(labels).toEqual([null, ...headings.slice(1)]);
  });

  // Owner 2026-12-20: buttons never drop to a second row; a row slides sideways only when it does not fit.
  it('keeps the three actions of an unknown outcome on one swipe row, and the Yes or Cancel pair fully visible', async () => {
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ id: 'pay-1', state: 'unknown', canSendAgain: 'confirm' }) }]], info({ canSend: false }));
    const sendAgain = view.getByRole('button', { name: 'Send again for Sample Alpha' });
    expect(within(sendAgain.parentElement).getAllByRole('button')).toHaveLength(3);
    expect(sendAgain.parentElement).toHaveClass('u-scroll-strip', 'flex');
    expect(sendAgain.parentElement).not.toHaveClass('flex-wrap');
    fireEvent.click(sendAgain);
    const pair = within(screen.getByRole('group', { name: 'Confirm send again for Sample Alpha' })).getByRole('button', { name: 'Yes, send again' }).parentElement;
    expect(within(pair).getAllByRole('button')).toHaveLength(2);
    expect(pair).not.toHaveClass('u-scroll-strip');
  });

  it('offers the link only for an unknown outcome', async () => {
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ id: 'pay-1', state: 'failed', canSendAgain: 'yes' }) }]], info({ canSend: false }));
    expect(view.queryByRole('button', { name: /Link the Mercury request/ })).toBeNull();
  });

  it('shows the server message when an action is refused', async () => {
    writeReply = () => reply({ error: 'Confirm that nothing is waiting in Mercury first.' }, false, 409);
    const view = await openFinal([['check-a', 'Sample Alpha', { payment: pay({ state: 'failed', canSendAgain: 'yes' }) }]], info({ canSend: false }));
    fireEvent.click(view.getByRole('button', { name: 'Send again for Sample Alpha' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm send again for Sample Alpha' })).getByRole('button', { name: 'Yes, send again' }));
    await screen.findByText('Confirm that nothing is waiting in Mercury first.');
  });
});

describe('Payroll setup readiness checks', () => {
  it('renders readiness warnings on draft runs and hides them on finalized runs or when empty', async () => {
    const warnings = [
      { technicianId: 'tech-a', code: 'simple_not_participating', name: 'Sample Alpha', message: 'SIMPLE IRA is marked not participating — Waves\' 2% nonelective contribution is $0.' },
      { technicianId: 'tech-a', code: 'minimum_week_missing', name: 'Sample Alpha', message: 'No weekly minimum-hour floor set — short weeks pay actual hours only.' },
    ];
    const detail = await startRun({ readinessWarnings: warnings });
    const list = within(detail).getByRole('list', { name: 'Payroll setup checks' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(list).getByText(/SIMPLE IRA is marked not participating/)).toBeInTheDocument();
    expect(within(list).getByText(/No weekly minimum-hour floor set/)).toBeInTheDocument();

    cleanup();
    current = run({ status: 'finalized', readinessWarnings: warnings });
    runs = [listItem({ status: 'finalized' })];
    render(<PayrollSettings />);
    const section = await screen.findByRole('region', { name: 'Pay runs' });
    fireEvent.click(await within(section).findByRole('button', { name: /Open pay run for/ }));
    const finalDetail = await screen.findByLabelText(/Pay run for/);
    expect(within(finalDetail).queryByRole('list', { name: 'Payroll setup checks' })).toBeNull();
  });
});
