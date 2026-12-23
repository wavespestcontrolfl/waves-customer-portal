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

const showMore = () => fireEvent.click(screen.getByRole('button', { name: 'Show more' }));

afterEach(() => { cleanup(); adminFetch.mockReset(); });

it('starts closed with only the safety warnings showing, and one tap opens and closes the rest', async () => {
  adminFetch.mockResolvedValue(brief({ text: 'Skip the back yard', accountWide: true }));
  render(show({
    ...VISIT, lastLineServiceDate: '2026-10-28', lastLineServiceNotes: 'Treated lanai', billingLane: { openBalance: 45 },
    propertyAlerts: [
      { type: 'gate', text: 'Gate: #4812' }, { type: 'access', text: 'Side gate sticks' }, { type: 'pet', text: 'Dog in backyard' },
      { type: 'chemical', text: 'Asthma in the home' }, { type: 'service_pref', text: 'Exterior only' }, { type: 'special', text: 'Do not spray: herb bed' },
    ],
  }));
  await act(async () => {});
  const rest = ['Side gate sticks', 'Dog in backyard', 'Skip the back yard', /Treated lanai/, /#4812/, /\$45/];
  const warnings = ['Asthma in the home', 'Exterior only', 'herb bed'];
  const expectClosed = () => {
    warnings.forEach((text) => expect(screen.getByText(text)).toBeVisible());
    rest.forEach((text) => expect(screen.queryByText(text)).toBeNull());
  };
  expectClosed();
  showMore();
  [...warnings, ...rest, /may be about another home/].forEach((text) => expect(screen.getByText(text)).toBeVisible());
  fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
  expectClosed();
});

it('is only the Show more bar on a stop with no safety warning', async () => {
  adminFetch.mockResolvedValue(brief({ text: 'Skip the back yard' }));
  render(show({ ...VISIT, propertyAlerts: [{ type: 'access', text: 'Side gate sticks' }] }));
  await act(async () => {});
  expect(screen.getByTestId('stop-brief')).toHaveTextContent(/^Show more$/);
});

it.each([['property', { propertyId: 'home-2' }], ['address', { address: '9 Elm St, Parrish, FL' }]])(
  "drops the old home's request when the visit's %s changes, a late answer included", async (_, moved) => {
    const answers = [];
    adminFetch.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    const { rerender } = render(show(VISIT));
    showMore();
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
  showMore();
  expect(await screen.findByText('Skip the back yard')).toBeVisible();
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(screen.getByText('Wasps by the garage')).toBeVisible();
  expect(screen.queryByText('Skip the back yard')).toBeNull();
  adminFetch.mockRejectedValue(new Error('offline'));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(adminFetch).toHaveBeenCalledTimes(3);
  expect(screen.getByText('Wasps by the garage')).toBeVisible();
});

it('opens cut-off notes from the last visit in place with a tap, and leaves short ones plain', async () => {
  const long = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(120);
  const shown = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(40);
  adminFetch.mockResolvedValue({ facts: {} });
  const visit = { ...VISIT, lastLineServiceDate: '2026-10-28', lastLineServiceNotes: 'Treated the lanai and the herb garden' };
  const { unmount } = render(show(visit));
  showMore();
  const row = await screen.findByRole('button', { name: /Treated the lanai/ });
  expect(row).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(row);
  expect(row).toHaveAttribute('aria-expanded', 'true');
  expect(row.querySelector('.stop-brief-clamp')).toBeNull();
  unmount();
  long.mockReturnValue(40);
  render(show(visit));
  showMore();
  expect(await screen.findByText(/Treated the lanai/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /Treated the lanai/ })).toBeNull();
  long.mockRestore(); shown.mockRestore();
});
