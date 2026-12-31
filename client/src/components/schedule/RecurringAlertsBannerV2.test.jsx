// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RecurringAlertsBannerV2, { useRecurringAlerts } from './RecurringAlertsBannerV2';

const Banner = () => <RecurringAlertsBannerV2 feed={useRecurringAlerts()} />;

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('comes back by itself when the first read got no answer', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('No answer from Waves.'); }));
  render(<Banner />);
  await act(async () => {});
  expect(screen.queryByRole('button')).toBeNull();
  fetch.mockResolvedValue({ ok: true, json: async () => ({ alerts: [{ id: 'sample', source: 'recurring' }] }) });
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByText('1 recurring plan needs review')).toBeInTheDocument();
});

it('asks before letting a plan lapse', async () => {
  const alerts = [{ id: 'sample', source: 'recurring', customerName: 'Sample', serviceType: 'Pest' }];
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts }) })));
  render(<Banner />);
  fireEvent.click(await screen.findByRole('button'));
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Let lapse' }));
  open();
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('Sample');
  expect(dialog).toHaveTextContent('No new visits will be added. Visits already booked stay.');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(fetch).toHaveBeenCalledTimes(1);
  open();
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Let lapse' }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ action: 'let_lapse', count: 4 });
});
