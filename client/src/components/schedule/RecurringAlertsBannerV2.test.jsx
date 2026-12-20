// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RecurringAlertsBannerV2 from './RecurringAlertsBannerV2';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([
  ['annual_prepay', 'Cancel', 'Record cancellation', 'cancel'],
  ['recurring', 'Let lapse', 'Let lapse', 'let_lapse'],
])('asks before recording a %s decision', async (source, button, label, action) => {
  const alerts = [{ id: 'sample', source, customerName: 'Sample', serviceType: 'Pest' }];
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts }) })));
  render(<RecurringAlertsBannerV2 />);
  fireEvent.click(await screen.findByRole('button'));
  const open = () => fireEvent.click(screen.getByRole('button', { name: button }));
  open();
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('Sample');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(fetch).toHaveBeenCalledTimes(1);
  open();
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: label }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ action, count: 4 });
});
