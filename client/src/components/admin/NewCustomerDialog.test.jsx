// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NewCustomerDialog from './NewCustomerDialog';

vi.mock('../AddressAutocomplete', async (importOriginal) => ({
  ...await importOriginal(),
  default: ({ id, value, onChange, onSelect }) => (
    <>
      <input id={id} value={value} onChange={(event) => onChange(event.target.value)} />
      <button type="button" onClick={() => onSelect({ line1: '10 Palm Ave', line2: 'Unit 8', city: 'Naples', state: 'FL', zip: '34102' })}>Select unit address</button>
      <button type="button" onClick={() => onSelect({ line1: '20 Oak St', city: 'Naples', state: 'FL', zip: '34102' })}>Select street address</button>
    </>
  ),
}));

const UNIT = 'Unit, suite or apartment';
const box = (name) => screen.getByRole('textbox', { name });
const type = (name, value) => fireEvent.change(box(name), { target: { value } });
const choose = (name, value) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });
const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const sent = () => fetch.mock.calls.map(([, options]) => JSON.parse(options.body));

function open(props, ...answers) {
  vi.stubGlobal('fetch', vi.fn());
  answers.forEach((reply) => fetch.mockImplementationOnce(() => Promise.resolve(reply)));
  const calls = { onClose: vi.fn(), onCreated: vi.fn() };
  render(<NewCustomerDialog stages={[{ key: 'new_lead', label: 'New Lead' }, { key: 'won', label: 'Won' }]} {...calls} {...props} />);
  return calls;
}
function fillNeeded() {
  type('First name', 'Avery');
  type('Phone number', '9415550100');
}

describe('NewCustomerDialog', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('needs only a first name and a phone number', () => {
    open();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    // On a phone the footer keeps the lowest 140 px clear (tab bar and Safari).
    expect(screen.getByRole('button', { name: 'Save' }).closest('.ui-dialog-footer')).toHaveClass('max-md:portrait:pb-[140px]');
    expect(box('Phone number')).toBeRequired();
    fillNeeded();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('sends every field to the customer route and opens the new customer', async () => {
    const { onClose, onCreated } = open({}, answer(201, { id: 'customer-new' }));
    fillNeeded();
    type('Last name', ' Morgan ');
    type('Email address', 'avery@example.invalid');
    type('Address', '10 Palm Ave');
    type(UNIT, 'Unit 4');
    type('City', 'Naples');
    type('ZIP', '34102');
    choose('Property label', '__custom__');
    type('Custom property label', 'Rental - Cape Coral');
    choose('Lead source', 'referral');
    choose('Pipeline stage', 'won');
    choose('Tags', 'vip');
    type('Custom tag', 'Corner Lot');
    type('Notes', 'Side gate');
    press('Save');
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(fetch.mock.calls[0][0]).toMatch(/\/admin\/customers$/);
    expect(sent()[0]).toEqual({
      firstName: 'Avery', lastName: 'Morgan', phone: '9415550100', email: 'avery@example.invalid',
      addressLine1: '10 Palm Ave', addressLine2: 'Unit 4', city: 'Naples', state: 'FL', zip: '34102',
      profileLabel: 'Rental - Cape Coral', leadSource: 'referral', pipelineStage: 'won',
      tags: ['vip', 'corner_lot'], notes: 'Side gate',
    });
    expect(onCreated).toHaveBeenCalledWith({ id: 'customer-new' });
  });

  it('starts with the details of the call it was opened from', () => {
    open({ initialValues: { phone: '+19415550123', city: 'Lakewood Ranch' } });
    expect(box('Phone number')).toHaveValue('9415550123');
    expect(box('City')).toHaveValue('Lakewood Ranch');
    expect(box('State')).toHaveValue('FL');
  });

  it('keeps the form and shows the reason when the server refuses', async () => {
    const { onClose } = open({}, answer(400, { error: 'That phone number is not valid' }));
    fillNeeded();
    press('Save');
    expect(await screen.findByRole('alert')).toHaveTextContent('The customer was not saved: That phone number is not valid');
    expect(box('First name')).toHaveValue('Avery');
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['PHONE_MATCH_CONFIRM', 'Attach as additional property', { confirmAttach: true, confirmMatchedAccountId: 'acct-a' }],
    ['DUPLICATE_PROFILE', 'Create duplicate profile', { confirmDuplicate: true, confirmMatchedAccountId: 'acct-a' }],
    ['PHONE_MATCH_CONFIRM', 'Create separate account', { forceNewAccount: true, ignorePhoneMatch: true }],
  ])('asks before it saves a known phone (%s, %s)', async (code, choice, flags) => {
    const { onCreated } = open({}, answer(409, { code, match: { accountId: 'acct-a', name: 'Blake Sample', address: '10 Palm Ave' } }), answer(201, { id: 'customer-new' }));
    fillNeeded();
    press('Save');
    expect(await screen.findByRole('status')).toHaveTextContent('This phone belongs to Blake Sample at 10 Palm Ave.');
    expect(onCreated).not.toHaveBeenCalled();
    press(choice);
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(sent()[0]).not.toHaveProperty(Object.keys(flags)[0]);
    expect(sent()[1]).toMatchObject(flags);
  });

  it('asks again after the phone was changed', async () => {
    open({}, answer(409, { code: 'PHONE_MATCH_CONFIRM', match: { accountId: 'acct-a', name: 'Blake Sample' } }));
    fillNeeded();
    press('Save');
    const attach = await screen.findByRole('button', { name: 'Attach as additional property' });
    expect(attach.closest('.ui-dialog-footer')).toHaveClass('max-md:portrait:pb-[140px]');
    type('Phone number', '9415550101');
    expect(screen.queryByRole('button', { name: 'Attach as additional property' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('takes the unit from a chosen address, and clears it for another street', () => {
    open();
    press('Select unit address');
    expect(box(UNIT)).toHaveValue('Unit 8');
    press('Select street address');
    expect(box(UNIT)).toHaveValue('');
  });

  it('keeps a typed unit when leaving the street box looks up the same street', () => {
    open();
    type('Address', '20 Oak St');
    type(UNIT, 'Unit 5');
    press('Select street address');
    expect(box(UNIT)).toHaveValue('Unit 5');
  });

  it('drops the old unit when another street is typed over the chosen address', () => {
    open();
    press('Select unit address');
    type('Address', '20 Oak St');
    press('Select street address');
    expect(box(UNIT)).toHaveValue('');
  });

  it('keeps a unit typed for the new street after the old address was replaced', () => {
    open();
    press('Select unit address');
    type('Address', '20 Oak St');
    type(UNIT, 'Unit 5');
    press('Select street address');
    press('Select street address');
    expect(box(UNIT)).toHaveValue('Unit 5');
  });

  it('cannot be closed while a save is unanswered', () => {
    const { onClose } = open();
    fetch.mockImplementation(() => new Promise(() => {}));
    fillNeeded();
    press('Save');
    press('Cancel');
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes at once when nothing was typed', () => {
    const { onClose } = open({ initialValues: { phone: '+19415550100' } });
    press('Cancel');
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByText('Close without saving?')).toBeNull();
  });

  it.each([
    ['Cancel', () => press('Cancel')],
    ['Escape', () => fireEvent.keyDown(document.activeElement, { key: 'Escape' })],
    ['a tap outside', () => fireEvent.click(document.querySelector('.bg-zinc-900\\/30'))],
  ])('asks before %s drops what was typed', async (_, leave) => {
    const { onClose } = open();
    type('First name', 'Avery');
    leave();
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByText('Close without saving?')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(box('First name')).toHaveValue('Avery');
    leave();
    fireEvent.click(await screen.findByRole('button', { name: 'Close without saving' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('removes a chosen tag', async () => {
    open({}, answer(201, { id: 'customer-new' }));
    fillNeeded();
    choose('Tags', 'vip');
    press('Remove vip');
    press('Save');
    await waitFor(() => expect(sent()[0].tags).toEqual([]));
  });
});
