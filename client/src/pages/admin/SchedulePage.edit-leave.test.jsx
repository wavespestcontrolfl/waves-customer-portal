// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EditServiceModal } from './SchedulePage';

const phone = vi.hoisted(() => ({ on: true }));
vi.mock('../../hooks/useIsMobile', () => ({ default: () => phone.on }));

const service = { id: 'fixture-visit', customerId: 'fixture-account', customerName: 'Fixture account', serviceType: 'Pest Control', scheduledDate: '2035-01-02', windowStart: '08:00', windowEnd: '09:00', status: 'on_site', notes: '' };
const noteWrites = () => fetch.mock.calls.filter(([url, options]) => url.endsWith('/home-note') && options?.method === 'PUT');

beforeEach(() => {
  phone.on = true;
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('fetch', vi.fn(async (url, options) => ({
    ok: true,
    json: async () => {
      if (url.endsWith('/admin/discounts')) return [];
      if (url.endsWith('/home-note')) {
        return options?.method === 'PUT'
          ? { note: { id: 'note-1', body: JSON.parse(options.body).body, revision: 1 } }
          : { note: null, editable: true, customerId: 'fixture-account' };
      }
      if (url.includes('/admin/customers/fixture-account')) {
        return { customer: { id: 'fixture-account', crmNotes: 'Prefers mornings' }, cards: [{ id: 'c1', method_type: 'card', last_four: '4242' }] };
      }
      return {};
    },
  })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function open(props = {}) {
  const onComplete = vi.fn();
  render(<EditServiceModal service={service} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} onComplete={onComplete} {...props} />);
  return onComplete;
}
const press = (element) => { fireEvent.pointerDown(element); fireEvent.click(element); };
const editDuration = async () => {
  const input = await screen.findByDisplayValue('60');
  fireEvent.pointerDown(input);
  fireEvent.change(input, { target: { value: '45' } });
};

it('completes an unedited visit from the phone bar without a question', async () => {
  const onComplete = open();
  await screen.findByText('Prefers mornings');
  press(within(screen.getByTestId('edit-mobile-bottom-bar')).getByRole('button', { name: 'Complete visit' }));
  await waitFor(() => expect(onComplete).toHaveBeenCalledWith(service));
  expect(screen.queryByText('Leave without saving?')).not.toBeInTheDocument();
});

it.each([true, false])('asks before Complete visit drops unsaved edits (phone: %s)', async (isPhone) => {
  phone.on = isPhone;
  const onComplete = open();
  await editDuration();
  press(screen.getByRole('button', { name: 'Complete visit' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
  await waitFor(() => expect(screen.queryByText('Leave without saving?')).not.toBeInTheDocument());
  expect(onComplete).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('45')).toBeInTheDocument();
  press(screen.getByRole('button', { name: 'Complete visit' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Leave without saving' }));
  await waitFor(() => expect(onComplete).toHaveBeenCalledWith(service));
});

it('offers no Complete visit on a finished visit', async () => {
  open({ service: { ...service, status: 'completed' } });
  await screen.findByText('Prefers mornings');
  expect(screen.queryByRole('button', { name: 'Complete visit' })).not.toBeInTheDocument();
});

it('saves a customer note from Add note', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Add note' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'About this home' }), { target: { value: 'Two dogs' } });
  fireEvent.click(within(screen.getByTestId('home-note-editor')).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByTestId('home-note-editor')).not.toBeInTheDocument());
  expect(screen.getByText('Two dogs')).toBeInTheDocument();
  expect(noteWrites()).toHaveLength(1);
  expect(noteWrites()[0][0]).toMatch(/\/admin\/customers\/fixture-account\/home-note$/);
});

it('shows the saved card number, and Add card opens the Auto Pay links after the unsaved question', async () => {
  open();
  expect(await screen.findByText('Card ending in 4242')).toBeInTheDocument();
  const link = screen.getByRole('link', { name: 'Add card' });
  expect(link).toHaveAttribute('href', '/admin/customers?customerId=fixture-account&tab=contracts');
  await editDuration();
  press(link);
  expect(await screen.findByText('Leave without saving?')).toBeInTheDocument();
});
