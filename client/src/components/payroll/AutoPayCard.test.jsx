// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AutoPayCard, { headline } from './AutoPayCard';

const row = (patch = {}) => ({ technicianId: 'a', name: 'Sample Alpha', netCents: 81263, hours: '42.00', status: 'left', ...patch });
const weekOf = (patch = {}) => ({
  weekStart: '2026-09-14', mode: 'live', payDate: '2026-09-25', sendOn: '2026-09-23', noticed: true, held: false,
  checks: [row(), row({ technicianId: 'c', name: 'Sample Gamma', netCents: 70155, status: 'hand', hours: '38.50' })], canHold: true, canRelease: false, token: 'token-1', ...patch,
});
const view = (patch = {}) => ({ mode: 'live', stopped: false, problems: [], limits: { check: 1500, week: 4000 }, payees: [], week: weekOf(), ...patch });

let call;
function Screen({ start }) {
  const [autoPay, setAutoPay] = useState(start);
  return <AutoPayCard call={call} autoPay={autoPay} onChanged={setAutoPay} />;
}
beforeEach(() => { call = vi.fn(async () => ({ autoPay: view() })); });
afterEach(cleanup);
const press = name => fireEvent.click(screen.getByRole('button', { name }));

describe('the sentence on top', () => {
  it.each([
    ['the day it goes out', {}, '$812.63 goes to 1 person Wed, Sep 23'],
    ['a test run', { mode: 'shadow' }, 'Test run: $812.63 would go to 1 person Wed, Sep 23'],
    ['a hold', { week: weekOf({ held: true }) }, 'You are holding $812.63 to 1 person'],
    ['a stop', { stopped: true }, 'Automatic pay is stopped'],
    ['a problem', { problems: [{ key: 'balance', why: 'x' }] }, 'Last week\'s pay needs you'],
    ['pay that left', { week: weekOf({ checks: [row({ status: 'out' })] }) }, '$812.63 to 1 person is on its way'],
    ['a payment Mercury did not confirm', { week: weekOf({ checks: [row({ status: 'unsure' }), row({ status: 'out' })] }) }, 'Mercury did not confirm $812.63 to 1 person'],
    ['nothing this week', { week: null }, 'No pay is on its way'],
    ['before the notice', { week: weekOf({ noticed: false }) }, 'Working out last week\'s pay'],
  ])('says %s', (_what, patch, words) => { expect(headline(view(patch))).toBe(words); });
});

describe('automatic pay', () => {
  it('shows nothing while automatic pay is off', () => {
    const { container } = render(<Screen start={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows each person, and who is paid by hand; Hold holds the week', async () => {
    render(<Screen start={view()} />);
    const list = within(screen.getByRole('list', { name: 'Last week\'s pay' })).getAllByRole('listitem');
    expect(list.map(item => item.textContent)).toEqual(['Sample Alpha42 hours$812.63', 'Sample Gamma38.5 hours, you pay by hand$701.55']);
    expect(screen.queryByRole('button', { name: 'Release' })).toBeNull();
    call.mockResolvedValue({ alreadyOut: 0, autoPay: view({ week: weekOf({ held: true, canHold: false, canRelease: true }) }) });
    press('Hold');
    expect(await screen.findByText('You are holding $812.63 to 1 person')).toBeVisible();
    expect(call).toHaveBeenCalledWith('/auto-pay/weeks/2026-09-14/hold', { method: 'POST', body: undefined });
    expect(screen.queryByRole('button', { name: 'Hold' })).toBeNull();
  });

  it('says so when a Hold came too late for some', async () => {
    render(<Screen start={view()} />);
    call.mockResolvedValue({ alreadyOut: 1, autoPay: view({ week: weekOf({ held: true, canHold: false }) }) });
    press('Hold');
    expect(await screen.findByRole('alert')).toHaveTextContent('1 person may already have this pay. Nothing more goes out.');
  });

  it('Release asks first, sends the numbers on screen, and keeps the question up when they changed', async () => {
    render(<Screen start={view({ week: weekOf({ held: true, canHold: false, canRelease: true }) })} />);
    press('Release');
    const box = within(screen.getByRole('dialog'));
    expect(box.getByText('Release $812.63 to 1 person?')).toBeVisible();
    expect(call).not.toHaveBeenCalled();
    call.mockRejectedValueOnce(new Error('The numbers just changed. Look at the new ones first.'));
    fireEvent.click(box.getByRole('button', { name: 'Release' }));
    expect(await box.findByRole('alert')).toHaveTextContent('The numbers just changed.');
    fireEvent.click(box.getByRole('button', { name: 'Release' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(call).toHaveBeenLastCalledWith('/auto-pay/weeks/2026-09-14/release', { method: 'POST', body: { token: 'token-1' } });
  });

  it('asks for missing limits and saves them', async () => {
    render(<Screen start={view({ limits: { check: null, week: null }, problems: [{ key: 'limits', why: 'Set the limits. Nothing goes out without them.' }], week: null })} />);
    expect(screen.getByText('Set the limits. Nothing goes out without them.')).toBeVisible();
    press('Limits');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Most per paycheck/), { target: { value: '$1,500' } });
    fireEvent.change(screen.getByLabelText(/Most per week/), { target: { value: '4000' } });
    press('Save');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(call.mock.calls).toEqual([['/auto-pay/settings', { method: 'PUT', body: { stopped: false, check: '1500', week: '4000' } }]]);
    expect(screen.queryByText('Set the limits. Nothing goes out without them.')).toBeNull();
  });

  it('the switch waits for Save, and Cancel leaves pay as it was', async () => {
    render(<Screen start={view()} />);
    press('Limits');
    fireEvent.click(screen.getByRole('switch', { name: 'Send pay by itself' }));
    press('Cancel');
    expect(call).not.toHaveBeenCalled();
    press('Limits');
    fireEvent.click(screen.getByRole('switch', { name: 'Send pay by itself' }));
    call.mockResolvedValue({ autoPay: view({ stopped: true }) });
    press('Save');
    expect(await screen.findByText('Automatic pay is stopped')).toBeVisible();
    expect(call.mock.calls).toEqual([['/auto-pay/settings', { method: 'PUT', body: { stopped: true } }]]);
  });

  it('Hold works while Mercury is slow to answer a Check', async () => {
    render(<Screen start={view({ payees: [{ technicianId: 'a', name: 'Sample Alpha' }] })} />);
    call.mockReturnValueOnce(new Promise(() => {}));
    press('Check where Sample Alpha is paid');
    expect(screen.getByRole('button', { name: 'Check where Sample Alpha is paid' })).toBeDisabled();
    press('Hold');
    await waitFor(() => expect(call).toHaveBeenLastCalledWith('/auto-pay/weeks/2026-09-14/hold', { method: 'POST', body: undefined }));
  });

  it('shows the name Mercury has before the OK', async () => {
    render(<Screen start={view({ payees: [{ technicianId: 'a', name: 'Sample Alpha' }] })} />);
    call.mockResolvedValueOnce({ payee: { token: 'salt:seal', mercuryName: 'S Alpha' } });
    press('Check where Sample Alpha is paid');
    expect(await screen.findByText('S Alpha')).toBeVisible();
    expect(call).toHaveBeenCalledTimes(1);
    press('OK');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(call).toHaveBeenLastCalledWith('/auto-pay/payees/a/ok', { method: 'POST', body: { token: 'salt:seal' } });
    expect(screen.queryByRole('button', { name: 'Check where Sample Alpha is paid' })).toBeNull();
  });
});
