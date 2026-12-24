// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GlassesCommandsCard from './GlassesCommandsCard';
import { keepGlassesPass, renewGlassesPass } from '../../native/wavesAdminGlassesPass';
import { clearStaffDeviceData } from '../../lib/adminAuth';

let app; // what the page told the iPhone app
let server; // { status, on, sid, phones }
const reply = (status, body = {}) => ({ ok: status < 300, status, json: async () => body });
const THIS = { id: 'p1', thisPhone: true, since: '2026-12-24T15:00:00Z' };
const OTHER = { id: 'p2', thisPhone: false, since: '2026-12-20T15:00:00Z' };

function openApp(capabilities) {
  window.webkit = { messageHandlers: { wavesAdmin: { postMessage: (message) => {
    app.push(message);
    const event = message.type === 'capabilities' ? 'wavesadmin:capabilities' : 'wavesadmin:glasses';
    setTimeout(() => window.dispatchEvent(new CustomEvent(event, { detail: { requestId: message.requestId, status: message.pass && server.appFails ? 'failed' : 'ok', capabilities } })));
  } } } };
}
const handed = () => app.filter((message) => message.type === 'glassesSetPass').map((message) => message.pass);
const theSwitch = () => screen.findByRole('switch', { name: 'Commands from the glasses' });

beforeEach(() => {
  app = [];
  server = { status: 200, sid: true, phones: [] };
  localStorage.setItem('waves_admin_token', 'staff-1');
  const passes = { GET: () => reply(server.status, { phones: server.phones }) };
  const pass = {
    POST: (body) => {
      const has = server.phones.some((phone) => phone.thisPhone);
      if (body.on && server.sid && !has) server.phones = [...server.phones, THIS];
      const on = server.phones.some((phone) => phone.thisPhone);
      return reply(server.status, on ? { on, pass: 'the-pass' } : { on });
    },
    DELETE: () => { server.phones = server.phones.filter((phone) => !phone.thisPhone); return reply(server.status, { on: false }); },
  };
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    if (server.down) throw new Error('offline');
    const path = String(url).split('/api/admin/glasses')[1];
    if (path === '/passes') { if (server.noList) throw new Error('offline'); return passes.GET(); }
    if (path === '/pass') {
      const answer = pass[method](body ? JSON.parse(body) : {});
      if (server.slow) { const wait = server.slow; server.slow = null; await wait; }
      return answer;
    }
    if (path === '/passes/p2') { server.phones = server.phones.filter((phone) => phone.id !== 'p2'); return reply(200, { ok: true }); }
    return reply(404);
  }));
});
afterEach(() => { cleanup(); delete window.webkit; vi.unstubAllGlobals(); vi.useRealTimers(); localStorage.clear(); });

it('turns commands on and off: the switch follows the server, the app gets the pass and loses it', async () => {
  openApp(['glasses', 'glassesCommands']);
  render(<GlassesCommandsCard />);
  const toggle = await theSwitch();
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
  expect(handed()).toEqual(['the-pass']);
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
  expect(handed()).toEqual(['the-pass', null]);
});

it('a change that is not saved says so and leaves the switch where the server has it', async () => {
  openApp(['glasses', 'glassesCommands']);
  render(<GlassesCommandsCard />);
  const toggle = await theSwitch();
  server.down = true;
  fireEvent.click(toggle);
  expect(await screen.findByRole('alert')).toHaveTextContent('That was not saved. Try again.');
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(handed()).toEqual([]);
});

it('a change that was saved stays shown when the list can not be read after it', async () => {
  openApp(['glasses', 'glassesCommands']);
  render(<GlassesCommandsCard />);
  const toggle = await theSwitch();
  server.noList = true;
  for (const checked of ['true', 'false']) {
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', checked));
    await waitFor(() => expect(toggle).not.toBeDisabled());
  }
  expect(screen.queryByRole('alert')).toBeNull();
});

it('an app that did not take the pass is no success', async () => {
  openApp(['glasses', 'glassesCommands']);
  render(<GlassesCommandsCard />);
  server.appFails = true;
  fireEvent.click(await theSwitch());
  expect(await screen.findByRole('alert')).toHaveTextContent('This iPhone did not take it. Turn it off and on again.');
  await expect(renewGlassesPass()).rejects.toThrow('did not take it');
});

it('an older renewal that answers late does not take away the pass the switch just gave', async () => {
  openApp(['glasses', 'glassesCommands']);
  let answer;
  server.slow = new Promise((resolve) => { answer = resolve; });
  const renewing = renewGlassesPass();
  const turning = renewGlassesPass({ on: true });
  setTimeout(answer, 30);
  await Promise.all([renewing, turning]);
  expect(handed().pop()).toBe('the-pass');
});

it('a sign-in too old to carry a pass gets the way out, not a dead switch', async () => {
  openApp(['glasses', 'glassesCommands']);
  server.sid = false;
  render(<GlassesCommandsCard />);
  fireEvent.click(await theSwitch());
  expect(await screen.findByRole('alert')).toHaveTextContent('Sign out and in again, then turn this on.');
});

it('on a computer: nothing without an iPhone that has it; with one, only the way to turn that one off', async () => {
  const { unmount } = render(<GlassesCommandsCard />);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('region')).toBeNull();
  unmount();
  server.phones = [OTHER];
  render(<GlassesCommandsCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
  expect(screen.queryByRole('switch')).toBeNull();
  await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
  expect(fetch).toHaveBeenCalledWith('/api/admin/glasses/passes/p2', expect.objectContaining({ method: 'DELETE' }));
});

it.each([['an app before 1.15', ['glasses'], 200], ['commands switched off in Waves', ['glasses', 'glassesCommands'], 404], ["a technician's login", ['glasses', 'glassesCommands'], 403]])('%s: no card', async (_label, capabilities, status) => {
  openApp(capabilities);
  server.status = status;
  render(<GlassesCommandsCard />);
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  expect(screen.queryByRole('region')).toBeNull();
});

it('the open page renews the pass at most once an hour, and never turns commands on by itself', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  openApp(['glasses', 'glassesCommands']);
  const stop = keepGlassesPass();
  await vi.waitFor(() => expect(handed()).toEqual([null]));
  expect(server.phones).toEqual([]);
  server.phones = [THIS];
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(100);
  expect(handed()).toEqual([null]);
  vi.setSystemTime(Date.now() + 61 * 60 * 1000);
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(handed()).toEqual([null, 'the-pass']));
  stop();
});

it('no answer from the server leaves the pass in the app alone; a refusal takes it away', async () => {
  openApp(['glasses', 'glassesCommands']);
  server.status = 503;
  await expect(renewGlassesPass()).rejects.toThrow('503');
  expect(handed()).toEqual([]);
  server.status = 403;
  expect(await renewGlassesPass()).toBeNull();
  expect(handed()).toEqual([null]);
});

it('an answer that comes after another sign-in is not handed to the app', async () => {
  openApp(['glasses', 'glassesCommands']);
  server.phones = [THIS];
  const renewing = renewGlassesPass();
  localStorage.setItem('waves_admin_token', 'staff-2');
  await expect(renewing).rejects.toThrow('another sign-in');
  expect(handed()).toEqual([]);
});

it('a change still waiting when another login takes over is never sent for that login', async () => {
  openApp(['glasses', 'glassesCommands']);
  let answer;
  server.slow = new Promise((resolve) => { answer = resolve; });
  const first = renewGlassesPass();
  const second = renewGlassesPass({ on: true });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  localStorage.setItem('waves_admin_token', 'staff-2');
  answer();
  await expect(first).rejects.toThrow('another sign-in');
  await expect(second).rejects.toThrow('another sign-in');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(handed()).toEqual([]);
});

it('signing out takes the pass out of the app', () => {
  openApp(['glasses', 'glassesCommands']);
  clearStaffDeviceData();
  expect(handed()).toEqual([null]);
});
