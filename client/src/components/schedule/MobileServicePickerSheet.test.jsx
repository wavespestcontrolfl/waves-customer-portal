// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import MobileServicePickerSheet from './MobileServicePickerSheet';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// The picker opens from checkout for the office and a technician alike. The
// visit's own list decides what is offered: the server leaves out a
// retired-for-sale row unless the visit's customer is on that plan.
it('reads the services this visit can add', async () => {
  const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ services: [] }) }));
  vi.stubGlobal('fetch', fetcher);
  render(<MobileServicePickerSheet visitId="visit-1" onClose={() => {}} onSelect={() => {}} />);
  await waitFor(() => expect(fetcher).toHaveBeenCalled());
  expect(String(fetcher.mock.calls[0][0])).toMatch(/\/admin\/schedule\/visit-1\/checkout-services$/);
});
