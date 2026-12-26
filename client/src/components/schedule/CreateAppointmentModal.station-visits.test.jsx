// @vitest-environment jsdom
// A bait station service added to a pest visit books as its own appointment, so the pest sheet can finish both.
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: false, known: true })),
}));
vi.mock('../../utils/ibImages', () => ({
  MAX_ATTACHMENTS: 4, filesToImageParts: async () => ({ parts: [{ data: 'nest', name: 'nest.jpg', previewUrl: 'blob:nest' }], failed: [], skipped: 0 }),
}));
import CreateAppointmentModal from './CreateAppointmentModal.jsx';
import { SHARED } from '../../../../server/services/stop-reports.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const service = (id, service_key, name, base_price) => ({ id, service_key, name, base_price, billing_type: 'recurring', frequency: 'quarterly', default_duration_minutes: 30 });
const CATALOG = [
  service('p', 'pest_general_quarterly', 'Pest plan', 117), service('t', 'termite_bait_quarterly', 'Termite stations', 99),
  { ...service('s', 'termite_bait_quarterly', 'Seasonal stations', 60), frequency: 'seasonal_feb_oct' },
  service('r', 'rodent_bait_quarterly', 'Rodent stations', 89), service('l', 'lawn_care_recurring', 'Lawn plan', 70),
  { ...service('s2', 'tree_shrub_program', 'Shrub plan', 85), default_duration_minutes: 45 }, service('m', 'mosquito_monthly', 'Mosquito plan', 75),
  service('x', 'rodent_trapping', 'Trapping job', 350), service('e', 'rodent_exclusion', 'Exclusion job', 495),
  service('w', 'lawn_soil_test', 'Soil test', 125), service('a', 'area_addon_fire_ant_yard', 'Ant yard', 60),
];

async function book(names, { live = ['termite', 'rodent'], replies = [], visitPerService } = {}) {
  const posts = [];
  vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
    const url = String(input);
    if (url.includes('/admin/services?')) return json({ services: CATALOG.filter(({ name }) => url.includes(name.split(' ')[0])) });
    if (url.endsWith('/admin/schedule') && options.method === 'POST') {
      posts.push(JSON.parse(options.body));
      return replies[posts.length - 1] || json({ id: `visit-${posts.length}` });
    }
    if (url.endsWith('/card-request-availability')) return json({ enabled: false, stationsWithPest: live, visitPerService });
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

// The list the server sends while GATE_BOOK_EACH_SERVICE is on.
const visitPerService = SHARED.map(({ source }) => source);
const services = (posts) => posts.map(({ serviceType, serviceAddons }) => [serviceType, ...serviceAddons.map(({ name }) => name)]);
it.each([
  [['Lawn plan', 'Pest plan', 'Shrub plan'], [['Pest plan'], ['Lawn plan'], ['Shrub plan']]],
  [['Lawn plan', 'Shrub plan'], [['Lawn plan'], ['Shrub plan']]],
  [['Pest plan', 'Mosquito plan', 'Termite stations'], [['Pest plan'], ['Mosquito plan'], ['Termite stations']]],
  [['Trapping job', 'Exclusion job'], [['Trapping job'], ['Exclusion job']]],
  [['Lawn plan', 'Termite stations', 'Seasonal stations'], [['Lawn plan', 'Termite stations'], ['Seasonal stations']]],
  [['Pest plan', 'Soil test', 'Ant yard', 'Lawn plan'], [['Pest plan', 'Soil test', 'Ant yard'], ['Lawn plan']]],
])('books %j as %j', async (names, expected) => {
  const { posts, save } = await book(names, { visitPerService });
  await save(expected.length);
  expect(services(posts)).toEqual(expected);
  expect(posts.map(({ sendConfirmationSms }) => sendConfirmationSms)).toEqual(expected.map((_, i) => i === 0));
});

it('keeps each price, one start and one technician, and the first visit holds the whole stop', async () => {
  const { posts, save } = await book(['Pest plan', 'Lawn plan', 'Shrub plan'], { visitPerService, replies: [json({ id: 'visit-1', autoAssign: { technicianId: 'tech-1' } })] });
  await save(3);
  expect(posts.map(({ estimatedPrice }) => estimatedPrice)).toEqual([117, 70, 85]);
  expect(posts.map(({ windowStart, windowEnd }) => [windowStart, windowEnd])).toEqual([['09:00', '10:45'], ['09:00', '09:30'], ['09:00', '09:45']]);
  expect(posts[0].sameTechnicianServices.map(({ name }) => name)).toEqual(['Lawn plan', 'Shrub plan']);
  expect(posts.slice(1).map(({ technicianId }) => technicianId)).toEqual(['tech-1', 'tech-1']);
});

it('saves a picture on the internal note once, after every visit of the stop is booked', async () => {
  const { save } = await book(['Pest plan', 'Termite stations']);
  const photoPosts = () => fetch.mock.calls.filter(([url]) => String(url).endsWith('/home-note/photos'));
  fireEvent.change([...document.querySelectorAll('input[type=file]')].at(-1), { target: { files: [new File(['x'], 'nest.jpg', { type: 'image/jpeg' })] } });
  await screen.findByAltText('nest.jpg');
  expect(photoPosts()).toHaveLength(0);
  await save(2);
  await waitFor(() => expect(photoPosts()).toHaveLength(1));
  expect(String(photoPosts()[0][0])).toContain('/admin/customers/c/home-note/photos');
  expect(JSON.parse(photoPosts()[0][1].body)).toEqual({ data: 'nest', expectedCustomerId: 'c' });
});
