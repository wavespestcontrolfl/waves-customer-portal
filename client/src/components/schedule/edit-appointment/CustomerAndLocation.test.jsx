// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EditServiceModal } from '../../../pages/admin/SchedulePage';

vi.mock('../../../hooks/useIsMobile', () => ({ default: () => true }));

const service = { id: 'fixture-visit', customerId: 'fixture-account', customerName: 'Fixture account', customerPhone: '+19415550100', serviceType: 'Pest Control', scheduledDate: '2035-01-02', windowStart: '08:00', windowEnd: '09:00', status: 'confirmed', notes: '', address: '100 Sample St, Bradenton, FL 34201', city: 'Bradenton', state: 'FL' };
const HOME = { id: 'home-2', address_line1: '200 Sample St', address_line2: 'Unit 4', city: 'Venice', state: 'FL', zip: '34285' };
const answers = (own) => vi.stubGlobal('fetch', vi.fn(async (url) => {
  const key = Object.keys(own).find((part) => url.includes(part));
  if (key) return own[key] === 'fail' ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, json: async () => own[key] };
  return { ok: true, json: async () => (url.endsWith('/admin/discounts') ? [] : {}) };
}));
const open = (visit = {}) => render(<EditServiceModal service={{ ...service, ...visit }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
const customer = () => within(screen.getByRole('complementary'));
const location = () => within(screen.getByRole('region', { name: 'Location' }));

beforeEach(() => vi.stubGlobal('scrollTo', vi.fn()));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('leaves out history and the no-cards line when the customer has neither', async () => {
  answers({ 'fixture-account?': { customer: { id: 'fixture-account', email: 'sample@example.com' }, cards: [], scheduled: [] } });
  open();
  await customer().findByText('sample@example.com');
  expect(customer().getByRole('link', { name: '(941) 555-0100' })).toHaveAttribute('href', 'tel:+19415550100');
  expect(customer().getByRole('link', { name: 'Customer details' })).toHaveAttribute('href', '/admin/customers?customerId=fixture-account');
  expect(customer().getByRole('heading', { name: 'Cards' })).toBeInTheDocument();
  expect(customer().queryByText(/history/i)).not.toBeInTheDocument();
  expect(customer().queryByText(/no cards/i)).not.toBeInTheDocument();
  expect(customer().queryByRole('alert')).not.toBeInTheDocument();
});

it('says cards and history did not load instead of looking like none', async () => {
  answers({ 'fixture-account?': 'fail' });
  open();
  expect(customer().getByText('Loading history…')).toBeInTheDocument();
  expect(await customer().findByRole('alert')).toHaveTextContent('Cards and history did not load. Reopen this appointment to try again.');
  expect(customer().queryByText('Loading history…')).not.toBeInTheDocument();
});

it('writes history statuses the way staff say them and marks this visit', async () => {
  answers({ 'fixture-account?': { customer: { id: 'fixture-account' }, scheduled: [
    { id: 'fixture-visit', service_type: 'Pest Control', scheduled_date: '2035-01-02', window_start: '13:30:00', status: 'on_site' },
    { id: 'older', service_type: 'Lawn Care', scheduled_date: '2024-01-02', window_start: null, status: 'completed' },
  ] } });
  open();
  const [current, older] = await customer().findAllByRole('listitem');
  expect(current).toHaveTextContent('Pest ControlTue, Jan 2, 2035, 1:30 PM · On site');
  expect(current).toHaveAttribute('aria-current', 'true');
  expect(older).toHaveTextContent('Lawn CareTue, Jan 2, 2024 · Completed');
  expect(older).not.toHaveAttribute('aria-current');
});

it.each([[false, /Saving changes this appointment’s address\./], [true, /all upcoming appointments in this plan, including ones created later\./]])('shows the picked address and which visits it changes (plan: %s)', async (isRecurring, scope) => {
  answers({ '/properties?': { properties: [HOME] } });
  open({ isRecurring });
  expect(location().getByText('100 Sample St, Bradenton, FL 34201')).toBeInTheDocument();
  expect(location().queryByText('Bradenton, FL')).not.toBeInTheDocument();
  fireEvent.change(await location().findByLabelText('Service address'), { target: { value: 'home-2' } });
  expect(location().getByText('200 Sample St Unit 4')).toBeInTheDocument();
  expect(location().getByText('Venice, FL')).toBeInTheDocument();
  expect(location().getByText(scope)).toHaveTextContent('Services grouped at the same stop stay together.');
});

it('says so when the saved addresses did not load', async () => {
  answers({ '/properties?': 'fail' });
  open();
  expect(await location().findByRole('alert')).toHaveTextContent('Saved addresses did not load. Reopen this appointment to try again.');
});
