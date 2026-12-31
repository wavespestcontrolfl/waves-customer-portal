// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PayrollSettings from './PayrollSettings';
import { adminFetch } from '../../lib/adminFetch';
import { etDateString } from '../../lib/timezone';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));

const reply = (body, ok = true, status = ok ? 200 : 400) => Promise.resolve({ ok, status, json: async () => body });
const W4 = {
  id: 'w4-1', formYear: 2026, filingStatus: 'married_jointly', step2Checkbox: true, step3Amount: '2000.00',
  step4aOtherIncome: '0.00', step4bDeductions: '0.00', step4cExtraWithholding: '5.00', exempt: false,
  signedOn: '2026-10-20', effectiveOn: '2026-11-01', note: null,
};
const TECHS = [
  { id: 'tech-a', name: 'Sample Alpha', payRate: '22.00', payMethod: 'check', payMethodConsentOn: null, employmentStatus: 'active', currentW4: W4 },
  { id: 'tech-b', name: 'Sample Beta', payRate: '25.50', payMethod: 'bank_transfer', payMethodConsentOn: '2026-09-15', employmentStatus: 'active', currentW4: null },
];

let writes;
beforeEach(() => {
  writes = [];
  adminFetch.mockReset();
  adminFetch.mockImplementation((path, options = {}) => {
    if (options.method === 'POST' || options.method === 'PUT') {
      writes.push({ path, method: options.method, body: options.body });
      return reply(options.method === 'POST' ? { election: W4 } : { technician: {} });
    }
    if (path === '/admin/payroll/technicians') return reply({ technicians: TECHS });
    if (path === '/admin/payroll/runs') return reply({ runs: [] });
    if (path === '/admin/payroll/technicians/tech-a/w4') return reply({ elections: [W4, { ...W4, id: 'w4-0', filingStatus: 'single', step2Checkbox: false, step4cExtraWithholding: '0.00', formYear: 2025, effectiveOn: '2025-01-06', signedOn: '2025-01-02' }] });
    return reply({}, false, 404);
  });
});
afterEach(cleanup);

const rowFor = name => screen.getByText(name).closest('tr');
// The pay settings of an employee sit in one dialog, opened from the employee card.
const openSettings = async name => {
  fireEvent.click(await screen.findByRole('button', { name: `Pay settings for ${name}` }));
  return screen.findByRole('dialog', { name: `Pay settings for ${name}` });
};

describe('Payroll tab table', () => {
  it('shows pay rate, pay method and the current W-4, or "No W-4 on file"', async () => {
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    const alpha = within(rowFor('Sample Alpha'));
    expect(alpha.getByText('$22.00/hr')).toBeInTheDocument();
    expect(alpha.getByText('Paper check')).toBeInTheDocument();
    expect(alpha.getByText(/Married filing jointly/)).toBeInTheDocument();
    expect(alpha.getByText(/Step 2 box checked/)).toBeInTheDocument();
    expect(alpha.getByText(/extra withholding \$5\.00/)).toBeInTheDocument();
    expect(alpha.getByText(/Form 2026 · applies from Nov 1, 2026/)).toBeInTheDocument();
    const beta = within(rowFor('Sample Beta'));
    expect(beta.getByText('No W-4 on file')).toBeInTheDocument();
    expect(beta.getByText(/Written OK Sep 15, 2026/)).toBeInTheDocument();
  });

  // A hidden (sr-only) label is placed absolutely. In a table that scrolls sideways it sat past the right edge of
  // a phone and made the whole page 99 px wider than the screen. The header carries its name as a label instead.
  it('names the actions column without a hidden label that can widen a phone page', async () => {
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    expect(screen.getAllByRole('columnheader', { name: 'Actions' }).length).toBeGreaterThan(0);
    expect(document.querySelector('table .sr-only')).toBeNull();
  });

  // Owner 2026-12-20: buttons never drop to a second row; a row slides sideways only when it does not fit.
  it('keeps the five actions of an employee on one swipe row', async () => {
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    const actions = within(rowFor('Sample Alpha')).getByRole('button', { name: 'Enter W-4' }).parentElement;
    expect(actions).toHaveClass('u-scroll-strip', 'flex');
    expect(actions).not.toHaveClass('flex-wrap');
    expect(within(actions).getAllByRole('button').map(button => button.textContent))
      .toEqual(['Enter W-4', 'History', 'SIMPLE IRA', 'Pay rate change', 'Pay method']);
  });
});

const SIMPLE_ROW = {
  id: 'simple-1', participant: true, deferralBp: 350, deferralCents: null, signedOn: '2026-12-01', effectiveOn: '2027-01-04', note: null,
};

describe('SIMPLE IRA', () => {
  beforeEach(() => {
    const base = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options = {}) => {
      if (path === '/admin/payroll/technicians') {
        return reply({ technicians: [{ ...TECHS[0], currentSimple: SIMPLE_ROW }, { ...TECHS[1], currentSimple: null }] });
      }
      if (path === '/admin/payroll/technicians/tech-a/simple-ira' && !options.method) {
        return reply({ elections: [SIMPLE_ROW, { ...SIMPLE_ROW, id: 'simple-0', participant: false, deferralBp: null, effectiveOn: '2027-01-01', note: 'Declined at first' }] });
      }
      if (path.endsWith('/simple-ira') && options.method === 'POST') {
        writes.push({ path, method: options.method, body: options.body });
        return reply({ election: SIMPLE_ROW });
      }
      return base(path, options);
    });
  });

  it('shows the election in force next to the W-4, or "Not set up"', async () => {
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    expect(within(rowFor('Sample Alpha')).getByText(/Takes part · saves 3\.5% of each check/)).toBeInTheDocument();
    expect(within(rowFor('Sample Alpha')).getByText(/Applies from Jan 4, 2027/)).toBeInTheDocument();
    expect(within(rowFor('Sample Beta')).getByText('Not set up')).toBeInTheDocument();
  });

  async function open(name = 'Sample Alpha') {
    render(<PayrollSettings view="employees" />);
    await screen.findByText(name);
    fireEvent.click(within(rowFor(name)).getByRole('button', { name: 'SIMPLE IRA' }));
    return screen.findByRole('dialog');
  }

  it('lists earlier entries newest first, says to enter every covered employee, and asks for no SSN or account number', async () => {
    const dialog = await open();
    // The 2% is owed for every covered employee, so a missing entry is a missing contribution.
    expect(dialog).toHaveTextContent('Enter every employee the plan covers, even one who saves nothing');
    const list = await within(dialog).findByRole('list', { name: /SIMPLE IRA history/ });
    const items = within(list).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('saves 3.5% of each check');
    expect(items[1]).toHaveTextContent('Not taking part');
    expect(items[1]).toHaveTextContent('Declined at first');
    expect(dialog.textContent).not.toMatch(/social security number|account number|routing/i);
  });

  it('starts signed today, keeps Save off without a date, then posts a percent, and a dollar amount sends dollars', async () => {
    const dialog = await open();
    const view = within(dialog);
    const save = view.getByRole('button', { name: 'Save SIMPLE IRA' });
    expect(view.getByLabelText(/Date the employee signed/)).toHaveValue(etDateString());
    fireEvent.change(view.getByLabelText(/Date the employee signed/), { target: { value: '' } });
    expect(save).toBeDisabled();
    fireEvent.change(view.getByLabelText(/Date the employee signed/), { target: { value: '2026-10-20' } });
    expect(save).toBeEnabled();
    fireEvent.change(view.getByLabelText('Saves from each check'), { target: { value: 'percent' } });
    expect(save).toBeDisabled();
    fireEvent.change(view.getByLabelText(/Percent of each check/), { target: { value: '3.5' } });
    fireEvent.click(save);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].path).toBe('/admin/payroll/technicians/tech-a/simple-ira');
    expect(writes[0].body).toEqual({ participant: true, deferralPercent: '3.5', signedOn: '2026-10-20' });
    await screen.findByText('SIMPLE IRA saved for Sample Alpha.');
  });

  it('sends dollars for a dollar amount, and nothing about savings for a non-participant', async () => {
    const dialog = await open();
    const view = within(dialog);
    fireEvent.change(view.getByLabelText(/Date the employee signed/), { target: { value: '2026-10-20' } });
    fireEvent.change(view.getByLabelText(/First pay date/), { target: { value: '2027-01-11' } });
    fireEvent.change(view.getByLabelText('Saves from each check'), { target: { value: 'dollars' } });
    fireEvent.change(view.getByLabelText(/Dollars from each check/), { target: { value: '25.50' } });
    fireEvent.click(view.getByLabelText('Takes part in the SIMPLE IRA'));
    expect(view.queryByLabelText(/Dollars from each check/)).toBeNull();
    expect(view.getByRole('note')).toHaveTextContent(/required 2% contribution/i);
    fireEvent.click(view.getByRole('button', { name: 'Save SIMPLE IRA' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].body).toEqual({ participant: false, signedOn: '2026-10-20', effectiveOn: '2027-01-11' });
  });

  it('shows the server message and stays open when the save is refused', async () => {
    const dialog = await open();
    const base = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options = {}) => (options.method === 'POST'
      ? reply({ error: 'First pay date cannot be before the plan starts (January 1, 2027)' }, false, 400)
      : base(path, options)));
    fireEvent.change(within(dialog).getByLabelText(/Date the employee signed/), { target: { value: '2026-10-20' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save SIMPLE IRA' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('before the plan starts');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('Enter W-4 dialog', () => {
  async function open() {
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    fireEvent.click(within(rowFor('Sample Alpha')).getByRole('button', { name: 'Enter W-4' }));
    return screen.findByRole('dialog');
  }

  it('shows the paper-form help line and every field in W-4 order, and asks for no SSN or bank number', async () => {
    const dialog = await open();
    const view = within(dialog);
    expect(view.getByText('Keep the signed paper W-4 for 4 years. The SSN stays on the paper.')).toBeInTheDocument();
    const labels = ['Form year', 'Step 1(c) filing status', 'Step 2(c) box checked', 'Step 3 total credits ($)', 'Step 4(a) other income ($)',
      'Step 4(b) deductions ($)', 'Step 4(c) extra withholding per pay period ($)', 'Exempt', 'Date the employee signed', 'First pay date (blank: date signed)', 'Note'];
    const found = labels.map(label => view.getByLabelText(new RegExp(`^${label.replace(/[()$]/g, '\\$&')}`)));
    const order = found.map(el => Array.prototype.indexOf.call(dialog.querySelectorAll('input, select, textarea, [role="switch"]'), el));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(Array.from(view.getByLabelText(/Step 1\(c\)/).querySelectorAll('option')).map(o => o.textContent))
      .toEqual(['Single or Married filing separately', 'Married filing jointly', 'Head of household']);
    expect(dialog.textContent).not.toMatch(/social security number|account number|routing/i);
  });

  it('starts signed today, keeps Save off without a date, then posts the elections', async () => {
    const dialog = await open();
    const view = within(dialog);
    const save = view.getByRole('button', { name: 'Save W-4' });
    expect(view.getByLabelText(/Date the employee signed/)).toHaveValue(etDateString());
    fireEvent.change(view.getByLabelText(/Date the employee signed/), { target: { value: '' } });
    expect(save).toBeDisabled();
    fireEvent.change(view.getByLabelText(/Step 1\(c\)/), { target: { value: 'married_jointly' } });
    fireEvent.click(view.getByLabelText('Step 2(c) box checked'));
    fireEvent.change(view.getByLabelText(/Step 3 total credits/), { target: { value: '2000' } });
    fireEvent.change(view.getByLabelText(/Step 4\(c\)/), { target: { value: '5.25' } });
    fireEvent.change(view.getByLabelText(/Date the employee signed/), { target: { value: '2026-10-20' } });
    fireEvent.change(view.getByLabelText('Note'), { target: { value: ' From the paper form ' } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].path).toBe('/admin/payroll/technicians/tech-a/w4');
    expect(writes[0].method).toBe('POST');
    expect(writes[0].body).toMatchObject({
      filingStatus: 'married_jointly', step2Checkbox: true, step3Amount: '2000', step4cExtraWithholding: '5.25',
      exempt: false, signedOn: '2026-10-20', note: 'From the paper form',
    });
    expect(writes[0].body).not.toHaveProperty('effectiveOn');
    await screen.findByText('W-4 saved for Sample Alpha.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the server message and stays open when the save is refused', async () => {
    const dialog = await open();
    adminFetch.mockImplementationOnce(() => reply({ error: 'Step 3 credits must be a dollar amount with at most 2 decimal places' }, false, 400));
    fireEvent.change(within(dialog).getByLabelText(/Date the employee signed/), { target: { value: '2026-10-20' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save W-4' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Step 3 credits must be a dollar amount');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('W-4 history', () => {
  it('lists the elections newest first', async () => {
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    fireEvent.click(within(rowFor('Sample Alpha')).getByRole('button', { name: 'History' }));
    const list = await screen.findByRole('list', { name: /newest first/ });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Form 2026');
    expect(items[1]).toHaveTextContent('Form 2025');
  });
});

describe('Pay method control', () => {
  async function open(name) {
    render(<PayrollSettings view="employees" />);
    await screen.findByText(name);
    fireEvent.click(within(rowFor(name)).getByRole('button', { name: 'Pay method' }));
    return screen.findByRole('dialog');
  }

  it('offers paper check and bank transfer, with the bank-number help line', async () => {
    const dialog = await open('Sample Alpha');
    const view = within(dialog);
    expect(view.getByText('Bank account numbers stay off the portal.')).toBeInTheDocument();
    expect(view.getByLabelText('Paper check')).toBeChecked();
    expect(view.getByLabelText('Bank transfer')).not.toBeChecked();
    expect(view.queryByLabelText(/Written OK received on/)).toBeNull();
  });

  it('needs the written OK date before a bank transfer can be saved, then sends it', async () => {
    const dialog = await open('Sample Alpha');
    const view = within(dialog);
    fireEvent.click(view.getByLabelText('Bank transfer'));
    const save = view.getByRole('button', { name: 'Save pay method' });
    expect(save).toBeDisabled();
    fireEvent.change(view.getByLabelText(/Written OK received on/), { target: { value: '2026-10-22' } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ path: '/admin/payroll/technicians/tech-a/pay-method', method: 'PUT', body: { payMethod: 'bank_transfer', consentOn: '2026-10-22' } });
    await screen.findByText('Pay method saved for Sample Alpha.');
  });

  it('sends no date for a paper check', async () => {
    const dialog = await open('Sample Beta');
    const view = within(dialog);
    expect(view.getByLabelText('Bank transfer')).toBeChecked();
    expect(view.getByLabelText(/Written OK received on/)).toHaveValue('2026-09-15');
    fireEvent.click(view.getByLabelText('Paper check'));
    expect(view.queryByLabelText(/Written OK received on/)).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Save pay method' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].body).toEqual({ payMethod: 'check', consentOn: null });
  });
});

describe('Family employee setting (GATE_PAYROLL_FAMILY_EMPLOYEE)', () => {
  const FAMILY = { relationship: 'parent', entity: 'single_member_llc', exemptFrom: '2027-01-04' };
  function serve(withFamily) {
    const base = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options = {}) => {
      if (path === '/admin/payroll/technicians' && !options.method) {
        return reply({ technicians: TECHS.map((tech, i) => (withFamily ? { ...tech, familyEmployment: i === 0 ? FAMILY : null } : tech)) });
      }
      return base(path, options);
    });
  }

  it('shows nothing with the gate off', async () => {
    serve(false);
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    expect(screen.queryByText('Family employee')).toBeNull();
    expect(screen.queryByText(/unemployment tax/)).toBeNull();
  });

  it('shows the setting, or "Not set", for each employee', async () => {
    serve(true);
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    expect(screen.getByText('Family employee')).toBeInTheDocument();
    expect(within(rowFor('Sample Alpha')).getByText('Parent, single-member LLC, from Jan 4, 2027')).toBeInTheDocument();
    expect(within(rowFor('Sample Beta')).getByText('Not set')).toBeInTheDocument();
  });

  it('saves a setting with the relationship, entity and start date', async () => {
    serve(true);
    render(<PayrollSettings view="employees" />);
    const row = within(await openSettings('Sample Beta'));
    fireEvent.click(row.getByRole('button', { name: 'Edit' }));
    expect(row.getByText(/Waves pays no federal or Florida unemployment tax on this person's pay; income tax, Social Security and Medicare stay\./)).toBeInTheDocument();
    expect(row.getByText(/Clear it if Waves elects S corporation status or takes a partner\./)).toBeInTheDocument();
    const save = row.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    expect(row.getByRole('button', { name: 'Clear' })).toBeDisabled();
    fireEvent.change(row.getByLabelText('Relationship to the owner for Sample Beta'), { target: { value: 'spouse' } });
    fireEvent.change(row.getByLabelText('Employer entity for Sample Beta'), { target: { value: 'sole_proprietorship' } });
    fireEvent.change(row.getByLabelText('Family employee start date for Sample Beta'), { target: { value: '2027-01-04' } });
    fireEvent.click(save);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({
      path: '/admin/payroll/technicians/tech-b/family-employment',
      method: 'PUT',
      body: { relationship: 'spouse', entity: 'sole_proprietorship', exemptFrom: '2027-01-04' },
    });
    await screen.findByText('Family employee setting saved for Sample Beta.');
  });

  it('clears a setting', async () => {
    serve(true);
    render(<PayrollSettings view="employees" />);
    const row = within(await openSettings('Sample Alpha'));
    fireEvent.click(row.getByRole('button', { name: 'Edit' }));
    expect(row.getByLabelText('Family employee start date for Sample Alpha')).toHaveValue('2027-01-04');
    fireEvent.click(row.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ path: '/admin/payroll/technicians/tech-a/family-employment', method: 'PUT', body: { relationship: null } });
    await screen.findByText('Family employee setting cleared for Sample Alpha.');
  });

  it('shows the server answer when a save is refused', async () => {
    serve(true);
    const base = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options = {}) => (options.method === 'PUT'
      ? reply({ error: 'The family employee setting is for W-2 employees.' }, false, 409)
      : base(path, options)));
    render(<PayrollSettings view="employees" />);
    const row = within(await openSettings('Sample Beta'));
    fireEvent.click(row.getByRole('button', { name: 'Edit' }));
    fireEvent.change(row.getByLabelText('Family employee start date for Sample Beta'), { target: { value: '2027-01-04' } });
    fireEvent.click(row.getByRole('button', { name: 'Save' }));
    expect(await row.findByRole('alert')).toHaveTextContent('The family employee setting is for W-2 employees.');
  });
});

describe('Mercury recipient id (GATE_PAYROLL_MERCURY_STATUS)', () => {
  const withMercury = () => adminFetch.mockImplementation((path, options = {}) => {
    if (options.method === 'PUT') {
      writes.push({ path, method: options.method, body: options.body });
      if (options.body.recipientId === 'bad') return reply({ error: 'Mercury has no recipient with that id.' }, false, 400);
      return reply({ technician: { id: 'tech-a', mercuryRecipientId: options.body.recipientId, recipientName: 'Sample Alpha', verified: true } });
    }
    if (path === '/admin/payroll/technicians') return reply({ technicians: TECHS.map(tech => ({ ...tech, mercuryRecipientId: tech.id === 'tech-b' ? '22222222-2222-4222-8222-222222222222' : null })) });
    if (path === '/admin/payroll/runs') return reply({ runs: [] });
    return reply({}, false, 404);
  });

  it('shows no column when the server sends no field (gate off)', async () => {
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    expect(screen.queryByRole('columnheader', { name: 'Mercury recipient id' })).toBeNull();
  });

  it('shows the saved id, and saves a new one, showing the name Mercury reports', async () => {
    withMercury();
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    expect(screen.getByRole('columnheader', { name: 'Mercury recipient id' })).toBeInTheDocument();
    // The card shows the value; the box to change it is in the Settings dialog of the employee.
    expect(within(rowFor('Sample Beta')).getByText('22222222-2222-4222-8222-222222222222')).toBeInTheDocument();
    expect(within(rowFor('Sample Alpha')).queryByRole('textbox')).toBeNull();
    const input = within(await openSettings('Sample Alpha')).getByLabelText('Mercury recipient id for Sample Alpha');
    const save = within(input.closest('form')).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: ' 33333333-3333-4333-8333-333333333333 ' } });
    fireEvent.click(save);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({ path: '/admin/payroll/technicians/tech-a/mercury-recipient', method: 'PUT', body: { recipientId: '33333333-3333-4333-8333-333333333333' } });
    await screen.findByText('Mercury recipient saved for Sample Alpha. Mercury shows the name Sample Alpha.');
  });

  // Owner 2026-12-20: buttons never drop to a second row. Settings joins the row of the other actions, first.
  it('puts Settings first on the swipe row of the other actions', async () => {
    withMercury();
    render(<PayrollSettings view="employees" />);
    await screen.findByText('Sample Alpha');
    const actions = within(rowFor('Sample Alpha')).getByRole('button', { name: 'Enter W-4' }).parentElement;
    expect(actions).toHaveClass('u-scroll-strip', 'flex');
    expect(actions).not.toHaveClass('flex-wrap');
    expect(within(actions).getAllByRole('button').map(button => button.textContent))
      .toEqual(['Settings', 'Enter W-4', 'History', 'SIMPLE IRA', 'Pay rate change', 'Pay method']);
  });

  it('shows the server answer when Mercury has no such recipient', async () => {
    withMercury();
    render(<PayrollSettings view="employees" />);
    const input = within(await openSettings('Sample Alpha')).getByLabelText('Mercury recipient id for Sample Alpha');
    fireEvent.change(input, { target: { value: 'bad' } });
    fireEvent.click(within(input.closest('form')).getByRole('button', { name: 'Save' }));
    await screen.findByText('Mercury has no recipient with that id.');
  });
});

