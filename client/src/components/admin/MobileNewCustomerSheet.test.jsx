// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MobileNewCustomerSheet from './MobileNewCustomerSheet';

vi.mock('../AddressAutocomplete', async (importOriginal) => ({
  ...await importOriginal(),
  default: ({ id, value, onChange, onSelect, placeholder }) => (
    <>
      <input id={id} placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
      <button type="button" onClick={() => onSelect({ line1: '10 Palm Ave', line2: 'Unit 8', city: 'Naples', state: 'FL', zip: '34102' })}>
        Select unit address
      </button>
      <button type="button" onClick={() => onSelect({ line1: '20 Oak St', city: 'Naples', state: 'FL', zip: '34102' })}>
        Select street address
      </button>
    </>
  ),
}));

describe('MobileNewCustomerSheet', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('keeps a single Save available with only first name and phone', () => {
    render(<MobileNewCustomerSheet open onClose={vi.fn()} onCreated={vi.fn()} />);
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    expect(screen.getByLabelText('Phone number')).toBeRequired();
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Avery' } });
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '9415550100' } });
    expect(save).toBeEnabled();
  });

  it('sends address line 2 when creating a customer', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      customer: { id: 'customer-a' },
    }), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    })));
    vi.stubGlobal('fetch', fetchMock);
    localStorage.setItem('waves_admin_token', 'test-token');

    render(
      <MobileNewCustomerSheet open onClose={vi.fn()} onCreated={vi.fn()} />,
    );

    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Avery' } });
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '9415550100' } });
    fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: '10 Palm Ave' } });
    fireEvent.change(screen.getByLabelText('Address line 2'), { target: { value: 'Unit 4' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [, options] = fetchMock.mock.calls[0];
    expect(JSON.parse(options.body)).toMatchObject({
      address: '10 Palm Ave',
      addressLine2: 'Unit 4',
    });
  });

  it('surfaces the server error message instead of a bare HTTP status', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      error: 'That phone number already belongs to another account',
    }), {
      status: 409,
      headers: { 'Content-Type': 'application/json' },
    }))));

    render(<MobileNewCustomerSheet open onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Avery' } });
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '9415550100' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);

    expect(await screen.findByText('That phone number already belongs to another account')).toBeInTheDocument();
  });

  it('replaces and clears address line 2 from autocomplete selections', () => {
    render(<MobileNewCustomerSheet open onClose={vi.fn()} onCreated={vi.fn()} />);

    const line2 = screen.getByLabelText('Address line 2');
    fireEvent.click(screen.getByRole('button', { name: 'Select unit address' }));
    expect(line2).toHaveValue('Unit 8');
    fireEvent.click(screen.getByRole('button', { name: 'Select street address' }));
    expect(line2).toHaveValue('');
  });

  it('keeps a typed unit when leaving the street box looks up the same street', () => {
    render(<MobileNewCustomerSheet open onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: '20 Oak St' } });
    fireEvent.change(screen.getByLabelText('Address line 2'), { target: { value: 'Unit 5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Select street address' }));
    expect(screen.getByLabelText('Address line 2')).toHaveValue('Unit 5');
  });

  it('drops the old unit when another street is typed over the chosen address', () => {
    render(<MobileNewCustomerSheet open onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select unit address' }));
    fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: '20 Oak St' } });
    fireEvent.click(screen.getByRole('button', { name: 'Select street address' }));
    expect(screen.getByLabelText('Address line 2')).toHaveValue('');
  });

  it('keeps a unit typed for the new street after the old address was replaced', () => {
    render(<MobileNewCustomerSheet open onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select unit address' }));
    fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: '20 Oak St' } });
    fireEvent.change(screen.getByLabelText('Address line 2'), { target: { value: 'Unit 5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Select street address' }));
    expect(screen.getByLabelText('Address line 2')).toHaveValue('Unit 5');
    fireEvent.click(screen.getByRole('button', { name: 'Select street address' }));
    expect(screen.getByLabelText('Address line 2')).toHaveValue('Unit 5');
  });

  it('cannot be closed while a save is unanswered', () => {
    const onClose = vi.fn();
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    render(<MobileNewCustomerSheet open onClose={onClose} onCreated={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Avery' } });
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '9415550188' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps every form label visible and associated after values are entered', () => {
    render(<MobileNewCustomerSheet open onClose={vi.fn()} onCreated={vi.fn()} />);

    const labeledValues = [
      ['First name', 'Avery'],
      ['Last name', 'Morgan'],
      ['Phone number', '9415550100'],
      ['Email address', 'avery@example.com'],
      ['Address line 1', '10 Palm Ave'],
      ['Address line 2', 'Unit 4'],
      ['City', 'Naples'],
      ['State', 'FL'],
      ['ZIP', '34102'],
    ];

    labeledValues.forEach(([label, value]) => {
      const field = screen.getByLabelText(label);
      fireEvent.change(field, { target: { value } });
      expect(field).toHaveAccessibleName(label);
      expect(screen.getByText(label, { selector: 'label' })).toBeVisible();
    });

    const propertyLabel = screen.getByLabelText('Property label');
    fireEvent.change(propertyLabel, { target: { value: '__custom__' } });
    expect(propertyLabel).toHaveAccessibleName('Property label');

    const customLabel = screen.getByLabelText('Custom property label');
    fireEvent.change(customLabel, { target: { value: 'Rental - Cape Coral' } });
    expect(customLabel).toHaveAccessibleName('Custom property label');
    expect(screen.getByText('Custom property label', { selector: 'label' })).toBeVisible();
  });
});
