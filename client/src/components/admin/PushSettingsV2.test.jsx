// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import PushSettingsV2 from './PushSettingsV2';
import { ensurePushSubscription } from '../../lib/push-subscribe.js';

// Their own requests and their own tests.
vi.mock('./SpokenAlertsCard', () => ({ default: () => null }));
vi.mock('./GlassesCommandsCard', () => ({ default: () => null }));
vi.mock('./GlassesAlertsCard', () => ({ default: () => null }));
vi.mock('../../lib/push-subscribe.js', () => ({
  ensurePushSubscription: vi.fn(async () => ({})),
}));

const row = (id, name, level, sound) => ({ id, name, level, sound, options: ['ring', 'list', 'off'] });
const settings = () => ({ on: true, lanes: [
  { name: 'Office', sections: [
    { name: 'People', alerts: [row('sms_reply', 'Customer text', 'ring', 'text'), row('new_job_application', 'New applicant', 'list', 'lead')],
      groups: [{ id: 'group:leads', name: 'Leads', level: 'main', options: ['all', 'main', 'off'] }] },
    { name: 'Money', alerts: [row('payment_failed', 'Payment failed', 'ring', 'payment-problem')], groups: [] },
  ] },
  { name: 'Tech', sections: [{ name: 'Route', alerts: [row('tech_leave_now', 'Leave now', 'ring', 'route')], groups: [] }] },
] });
const answer = (body, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => body });
const pickOf = (name, level) => within(screen.getByRole('radiogroup', { name })).getByRole('radio', { name: level });

let played;
beforeEach(() => {
  played = [];
  global.Audio = class {
    constructor(src) { this.src = src; this.pause = vi.fn(); played.push(this); }
    play() { return Promise.resolve(); }
  };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); delete window.webkit; });

it('saves a pick on the tap and says so', async () => {
  global.fetch = vi.fn(async (_url, options) => answer(options.method === 'PUT' ? { ok: true } : settings()));
  render(<PushSettingsV2 />);
  await screen.findByText('Customer text');
  fireEvent.click(pickOf('Customer text', 'Off'));
  expect(await screen.findByText('Saved')).toBeInTheDocument();
  expect(pickOf('Customer text', 'Off')).toBeChecked();
  expect(global.fetch).toHaveBeenLastCalledWith(expect.stringMatching(/\/admin\/push\/alert-settings$/), expect.objectContaining({
    method: 'PUT', body: JSON.stringify({ id: 'sms_reply', level: 'off' }),
  }));
  fireEvent.click(pickOf('Leads', 'All'));
  await waitFor(() => expect(global.fetch).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ body: JSON.stringify({ id: 'group:leads', level: 'all' }) })));
});

it('a save that fails says so and shows what is really saved', async () => {
  global.fetch = vi.fn(async (_url, options) => (options.method === 'PUT' ? answer({}, false) : answer(settings())));
  render(<PushSettingsV2 />);
  await screen.findByText('Customer text');
  fireEvent.click(pickOf('Customer text', 'Off'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm the change to Customer text');
  await waitFor(() => expect(pickOf('Customer text', 'Ring')).toBeChecked());
  expect(screen.queryByText('Saved')).toBeNull();
});

it('settings that could not be read show no alerts to change, only Retry', async () => {
  let reads = 0;
  global.fetch = vi.fn(async () => (++reads === 1 ? answer({}, false) : answer(settings())));
  render(<PushSettingsV2 />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your alerts.');
  expect(screen.queryByRole('radio')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Customer text')).toBeInTheDocument();
});

it('switches lanes and sections; a login with one lane sees no lane row', async () => {
  global.fetch = vi.fn(async () => answer(settings()));
  const { unmount } = render(<PushSettingsV2 />);
  await screen.findByText('Customer text');
  fireEvent.click(screen.getByRole('button', { name: 'Money' }));
  expect(screen.getByText('Payment failed')).toBeInTheDocument();
  expect(screen.queryByText('Bell only')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Tech' }));
  expect(screen.getByText('Leave now')).toBeInTheDocument();
  unmount();
  global.fetch = vi.fn(async () => answer({ on: true, lanes: [settings().lanes[1]] }));
  render(<PushSettingsV2 />);
  await screen.findByText('Leave now');
  expect(screen.queryByRole('navigation', { name: 'Alerts for' })).toBeNull();
});

it('plays the sound of an alert that rings, one at a time; a quiet alert has none to play', async () => {
  global.fetch = vi.fn(async () => answer({ on: true, lanes: [{ name: 'Office', sections: [{ name: 'People', groups: [],
    alerts: [row('a', 'First', 'ring', 'text'), row('b', 'Second', 'ring', 'win'), row('c', 'Third', 'list', 'lead')] }] }] }));
  render(<PushSettingsV2 />);
  await screen.findByText('First');
  expect(screen.queryByRole('button', { name: 'Play the sound for Third' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Play the sound for First' }));
  fireEvent.click(screen.getByRole('button', { name: 'Play the sound for Second' }));
  expect(played.map((audio) => audio.src)).toEqual(['/audio/alerts/text.mp3', '/audio/alerts/win.mp3']);
  expect(played[0].pause).toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Play the sound for First' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByRole('button', { name: 'Play the sound for Second' })).toHaveAttribute('aria-pressed', 'true');
});

it('one switch turns everything off and back on, and nothing on the page explains itself', async () => {
  global.fetch = vi.fn(async (_url, options) => answer(options.method === 'PUT' ? { ok: true } : settings()));
  render(<PushSettingsV2 />);
  const all = await screen.findByRole('switch', { name: 'All notifications' });
  expect(all).toBeChecked();
  expect(document.querySelector('#notifications p')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Test' })).toBeNull();
  fireEvent.click(all);
  await waitFor(() => expect(global.fetch).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ body: JSON.stringify({ id: 'all', level: 'off' }) })));
  expect(screen.queryByText('Customer text')).toBeNull();
  await waitFor(() => expect(all).toBeEnabled());
  fireEvent.click(all);
  expect(await screen.findByText('Customer text')).toBeInTheDocument();
  await waitFor(() => expect(ensurePushSubscription).toHaveBeenCalledTimes(1));
});

it('asks the browser in the tap itself, before the save, and says why when it refuses', async () => {
  ensurePushSubscription.mockRejectedValueOnce(new Error('Notifications are blocked in your browser.'));
  global.fetch = vi.fn(async (_url, options) => (options.method === 'PUT' ? answer({ ok: true }) : answer({ ...settings(), on: false })));
  render(<PushSettingsV2 />);
  const all = await screen.findByRole('switch', { name: 'All notifications' });
  fireEvent.click(all);
  expect(ensurePushSubscription).toHaveBeenCalledTimes(1); // Safari asks only while the tap is being handled
  expect(await screen.findByText('Notifications are blocked in your browser.')).toBeInTheDocument();
  expect(all).toBeChecked();
});

it('inside Waves Admin, turning on signs up no browser', async () => {
  window.webkit = { messageHandlers: { wavesAdmin: { postMessage: vi.fn() } } };
  global.fetch = vi.fn(async (_url, options) => answer(options.method === 'PUT' ? { ok: true } : { ...settings(), on: false }));
  render(<PushSettingsV2 />);
  fireEvent.click(await screen.findByRole('switch', { name: 'All notifications' }));
  expect(await screen.findByText('Saved')).toBeInTheDocument();
  expect(ensurePushSubscription).not.toHaveBeenCalled();
});
