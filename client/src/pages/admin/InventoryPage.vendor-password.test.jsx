// @vitest-environment jsdom
// The eye on a saved vendor password (owner 2026-12-26). Made-up vendor and password.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import InventoryPage from './InventoryPage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const PASSWORD = 'Sample-Pass-42';
const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
let vendor;
let canRevealPassword;
let reveal;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vendor = { id: 'v1', name: 'Synthetic Supply', type: 'distributor', active: true, accountNumber: '1001', hasPassword: true };
  canRevealPassword = true;
  reveal = vi.fn(async () => reply({ password: PASSWORD }));
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    if (String(url).endsWith('/vendors/v1/reveal-password') && opts.method === 'POST') return reveal();
    if (String(url).endsWith('/inventory/vendors')) return reply({ canRevealPassword, vendors: [vendor] });
    return reply({});
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const row = () => screen.getByRole('button', { name: /Synthetic Supply/ });
const eye = () => screen.getByRole('button', { name: 'Show password' });
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const openVendor = async () => {
  render(
    <MemoryRouter initialEntries={['/admin/inventory?tab=vendors']}><Routes>
      <Route element={<Outlet context={{ user: { role: 'admin' } }} />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
    </Routes></MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /Synthetic Supply/ }));
};
const showIt = async () => { fireEvent.click(eye()); expect(await screen.findByText(PASSWORD)).toBeInTheDocument(); };

test('nothing is asked for until the eye is tapped, and the password hides by itself after 30 seconds', async () => {
  await openVendor();
  expect(reveal).not.toHaveBeenCalled();
  await showIt();
  await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
  expect(screen.getByText(PASSWORD)).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
  expect(screen.queryByText(PASSWORD)).not.toBeInTheDocument();
  expect(reveal).toHaveBeenCalledTimes(1);
});

test('a second tap, closing the row, a search and leaving the browser tab each hide it, and it is asked for again', async () => {
  await openVendor();
  await showIt();
  fireEvent.click(screen.getByRole('button', { name: 'Hide password' }));
  expect(screen.queryByText(PASSWORD)).not.toBeInTheDocument();
  await showIt();
  fireEvent.click(row());
  fireEvent.click(row());
  expect(screen.queryByText(PASSWORD)).not.toBeInTheDocument();
  await showIt();
  const search = screen.getByRole('searchbox', { name: 'Search vendors' });
  fireEvent.change(search, { target: { value: 'nothing here' } });
  fireEvent.change(search, { target: { value: '' } });
  expect(screen.queryByText(PASSWORD)).not.toBeInTheDocument();
  await showIt();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  hidden.mockRestore();
  expect(screen.queryByText(PASSWORD)).not.toBeInTheDocument();
  expect(reveal).toHaveBeenCalledTimes(4);
});

test('spaces inside a password are shown as saved', async () => {
  reveal = vi.fn(async () => reply({ password: 'Sample  Pass ' }));
  await openVendor();
  fireEvent.click(eye());
  const shown = await screen.findByText('Sample  Pass ', { normalizer: (text) => text });
  expect(shown).toHaveStyle({ whiteSpace: 'break-spaces' });
});

test('an answer that arrives after the row was closed is dropped', async () => {
  let answer;
  reveal = vi.fn(() => new Promise((resolve) => { answer = () => resolve(reply({ password: PASSWORD })); }));
  await openVendor();
  fireEvent.click(eye());
  fireEvent.click(row());
  answer();
  await settle();
  fireEvent.click(row());
  expect(screen.queryByText(PASSWORD)).not.toBeInTheDocument();
  expect(screen.queryByText(/Failed/)).not.toBeInTheDocument();
});

test('Copy hands Safari the pending answer inside the tap and never shows the password', async () => {
  const written = [];
  vi.stubGlobal('ClipboardItem', class { constructor(data) { this.data = data; } });
  vi.stubGlobal('navigator', { clipboard: { write: vi.fn(async ([item]) => { written.push(await item.data['text/plain']); }), writeText: vi.fn() } });
  await openVendor();
  fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
  expect(navigator.clipboard.write).toHaveBeenCalledTimes(1); // before the server answered
  expect(await screen.findByText('Password copied')).toBeInTheDocument();
  expect(written[0].size).toBe(PASSWORD.length);
  expect(screen.queryByText(PASSWORD)).not.toBeInTheDocument();
});

test('a copy the browser blocks after the row was closed never writes over the clipboard', async () => {
  let block;
  vi.stubGlobal('ClipboardItem', class {});
  vi.stubGlobal('navigator', { clipboard: { write: () => new Promise((_resolve, reject) => { block = reject; }), writeText: vi.fn(async () => {}) } });
  await openVendor();
  fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
  await settle(); // the password has arrived
  fireEvent.click(row());
  block(new Error('NotAllowedError'));
  await settle();
  expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  expect(screen.queryByText(/copied|Failed/)).not.toBeInTheDocument();
});

test('a browser without ClipboardItem still copies, and a refusal says why', async () => {
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn(async () => {}) } });
  await openVendor();
  fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
  expect(await screen.findByText('Password copied')).toBeInTheDocument();
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(PASSWORD);
  reveal = vi.fn(async () => reply({ error: 'Synthetic refusal' }, 422));
  fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
  expect(await screen.findByText('Failed: Synthetic refusal')).toBeInTheDocument();
});

test('a login that cannot see passwords gets no eye and no Copy', async () => {
  canRevealPassword = false;
  await openVendor();
  expect(screen.getByText('Password')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /password/i })).not.toBeInTheDocument();
});

test('a vendor with no saved password says so', async () => {
  vendor.hasPassword = false;
  await openVendor();
  expect(screen.getByText('No password saved')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /password/i })).not.toBeInTheDocument();
});

test('the New password box shows what is being typed, without asking the server', async () => {
  await openVendor();
  fireEvent.click(screen.getByRole('button', { name: 'Edit login' }));
  const box = screen.getByLabelText('New password');
  expect(box).toHaveAttribute('type', 'password');
  fireEvent.change(box, { target: { value: 'Typed-Sample-7' } });
  fireEvent.click(eye());
  expect(box).toHaveAttribute('type', 'text');
  expect(box).toHaveValue('Typed-Sample-7');
  expect(reveal).not.toHaveBeenCalled();
});
