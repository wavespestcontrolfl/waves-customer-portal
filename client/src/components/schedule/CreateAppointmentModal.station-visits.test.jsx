// @vitest-environment jsdom
// A bait station service added to a pest visit books as its own appointment, so the pest sheet can finish both.
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: false, known: true })),
}));
import CreateAppointmentModal from './CreateAppointmentModal.jsx';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const service = (id, service_key, name, base_price) => ({ id, service_key, name, base_price, billing_type: 'recurring', frequency: 'quarterly', default_duration_minutes: 30 });
const CATALOG = [
  service('p', 'pest_general_quarterly', 'Pest plan', 117), service('t', 'termite_bait_quarterly', 'Termite stations', 99),
  { ...service('s', 'termite_bait_quarterly', 'Seasonal stations', 60), frequency: 'seasonal_feb_oct' },
  service('r', 'rodent_bait_quarterly', 'Rodent stations', 89), service('l', 'lawn_care_recurring', 'Lawn plan', 70),
];

async function book(names, { live = ['termite', 'rodent'], replies = [] } = {}) {
  const posts = [];
  vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
    const url = String(input);
    if (url.includes('/admin/services?')) return json({ services: CATALOG.filter(({ name }) => url.includes(name.split(' ')[0])) });
    if (url.endsWith('/admin/schedule') && options.method === 'POST') {
      posts.push(JSON.parse(options.body));
      return replies[posts.length - 1] || json({ id: `visit-${posts.length}` });
    }
    if (url.endsWith('/card-request-availability')) return json({ enabled: false, stationsWithPest: live });
    if (url.endsWith('/admin/discounts')) return json([]);
    if (url.endsWith('/slot-check')) return json({ results: [{ conflicts: [] }] });
    return json({ items: [], properties: [], estimates: [], technicians: [], enabled: false, gated: true });
  }));
  const date = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  render(<CreateAppointmentModal defaultCustomer={{ id: 'c', firstName: 'Ada', lastName: 'Lovelace' }} defaultDate={date} defaultWindowStart="09:00" onClose={vi.fn()} onCreated={vi.fn()} onChange={vi.fn()} />);
  for (const [i, name] of names.entries()) {
    if (i) fireEvent.click(screen.getByRole('button', { name: '+ Service' }));
    fireEvent.change(screen.getByLabelText(i ? 'Search to add service' : 'Search services'), { target: { value: name.split(' ')[0] } });
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(name) }));
  }
  const save = async (count) => {
    const button = screen.getByRole('button', { name: 'Schedule appointment' });
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(posts).toHaveLength(count));
  };
  return { posts, save };
}
const booked = ({ serviceType, serviceAddons, estimatedPrice }) => [serviceType, serviceAddons.length, estimatedPrice];

it('books pest, termite and rodent as three visits at one time, priced apart, with one confirmation text', async () => {
  const { posts, save } = await book(['Pest plan', 'Termite stations', 'Rodent stations']);
  expect(screen.getAllByText(/^Next: /)).toHaveLength(1);
  await save(3);
  expect(posts.map(booked)).toEqual([['Pest plan', 0, 117], ['Termite stations', 0, 99], ['Rodent stations', 0, 89]]);
  expect(new Set(posts.map(({ scheduledDate, windowStart }) => `${scheduledDate} ${windowStart}`)).size).toBe(1);
  expect(posts.map(({ sendConfirmation, sendConfirmationSms }) => sendConfirmation ?? sendConfirmationSms)).toEqual([true, false, false]);
});

it.each([
  ['the technician Auto gave the pest visit', { technicianId: 'tech-1' }, ['auto', 'tech-1']],
  ['no technician when Auto found none', {}, ['unassigned', undefined]],
])('gives the station visit %s', async (_what, autoAssign, expected) => {
  const { posts, save } = await book(['Pest plan', 'Termite stations'], { replies: [json({ id: 'visit-1', autoAssign })] });
  await save(2);
  expect(posts[0].assignmentMode).toBe('auto');
  expect(posts[0].sameTechnicianServices.map(({ name }) => name)).toEqual(['Termite stations']);
  expect([posts[1].assignmentMode, posts[1].technicianId]).toEqual(expected);
});

it('leaves a kind on two schedules as it was: the server refuses a second plan of its own', async () => {
  const { posts, save } = await book(['Pest plan', 'Termite stations', 'Seasonal stations', 'Rodent stations']);
  await save(3);
  expect(posts.map(({ serviceType, serviceAddons }) => [serviceType, serviceAddons.map(({ name }) => name)]))
    .toEqual([['Pest plan', ['Termite stations']], ['Seasonal stations', []], ['Rodent stations', []]]);
});

it('a station visit that did not save is retried alone', async () => {
  const { posts, save } = await book(['Pest plan', 'Termite stations'], {
    replies: [json({ id: 'visit-1', autoAssign: { technicianId: 'tech-1' } }), json({ error: 'busy' }, 500)],
  });
  await save(2);
  await save(3);
  expect(posts.map(({ serviceType }) => serviceType)).toEqual(['Pest plan', 'Termite stations', 'Termite stations']);
  expect(posts[2].technicianId).toBe('tech-1');
});

it.each([
  ['its switch is off', ['Pest plan', 'Termite stations'], ['rodent']],
  ['there is no pest visit', ['Lawn plan', 'Termite stations'], ['termite', 'rodent']],
])('keeps one appointment when %s', async (_why, names, live) => {
  const { posts, save } = await book(names, { live });
  await save(1);
  expect(posts.map(booked)).toEqual([[names[0], 1, expect.any(Number)]]);
});
