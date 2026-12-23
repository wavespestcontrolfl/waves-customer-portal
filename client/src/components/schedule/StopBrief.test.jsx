// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import StopBrief from './StopBrief';

const VISIT = { id: 'v1', customerId: 'c1', propertyId: 'home-1', address: '12 Palm Ave, Parrish, FL' };
const brief = (item) => ({ facts: { customer_asked: { items: [{ kind: 'portal_message', at: '2026-12-20T15:00:00Z', ...item }] } } });
const show = (service) => <MemoryRouter><StopBrief services={[service]} onOpenDetails={vi.fn()} /></MemoryRouter>;

afterEach(() => { cleanup(); adminFetch.mockReset(); });

it.each([[true, 'May be about another home: Skip the back yard'], [undefined, 'Skip the back yard']])(
  'says on the short row when a request may be for another home (%s)', async (accountWide, text) => {
    adminFetch.mockResolvedValue(brief({ text: 'Skip the back yard', accountWide }));
    render(show(VISIT));
    expect(await screen.findByText(text)).toBeVisible();
  });

it.each([['property', { propertyId: 'home-2' }], ['address', { address: '9 Elm St, Parrish, FL' }]])(
  "drops the old home's request when the visit's %s changes, a late answer included", async (_, moved) => {
    const answers = [];
    adminFetch.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    const { rerender } = render(show(VISIT));
    await act(async () => answers[0](brief({ text: 'Old home words' })));
    expect(screen.getByText('Old home words')).toBeVisible();
    rerender(show({ ...VISIT, ...moved }));
    expect(screen.queryByText('Old home words')).toBeNull();
    rerender(show(VISIT));
    rerender(show({ ...VISIT, ...moved }));
    await act(async () => { answers[2](brief({ text: 'Old home words' })); answers[3](brief({ text: 'New home words' })); });
    expect(screen.getByText('New home words')).toBeVisible();
    expect(screen.queryByText('Old home words')).toBeNull();
  });

it('shows a request sent since on the way back to the app, and keeps it when a later read fails', async () => {
  adminFetch.mockResolvedValueOnce(brief({ text: 'Skip the back yard' })).mockResolvedValueOnce(brief({ text: 'Wasps by the garage' }));
  render(show(VISIT));
  expect(await screen.findByText('Skip the back yard')).toBeVisible();
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(screen.getByText('Wasps by the garage')).toBeVisible();
  expect(screen.queryByText('Skip the back yard')).toBeNull();
  adminFetch.mockRejectedValue(new Error('offline'));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(adminFetch).toHaveBeenCalledTimes(3);
  expect(screen.getByText('Wasps by the garage')).toBeVisible();
});

it('opens a cut-off request in place with a tap, and leaves a short one plain', async () => {
  const long = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(120);
  const shown = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(40);
  adminFetch.mockResolvedValue(brief({ text: 'Skip the back yard and the herb garden' }));
  const { unmount } = render(show(VISIT));
  const row = await screen.findByRole('button', { name: /Skip the back yard/ });
  expect(row).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(row);
  expect(row).toHaveAttribute('aria-expanded', 'true');
  expect(row.querySelector('.stop-brief-clamp')).toBeNull();
  unmount();
  long.mockReturnValue(40);
  render(show(VISIT));
  expect(await screen.findByText(/Skip the back yard/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /Skip the back yard/ })).toBeNull();
  long.mockRestore(); shown.mockRestore();
});
