// @vitest-environment jsdom
/**
 * The phone stop menu (owner 2026-12-03): which rows each login sees, and that the menu never acts by itself.
 * A row acts only on a press that began inside the open menu after it settled (the finger that long-pressed
 * the card must not land on a row), and the office Call row reaches the customer only through the Waves-line
 * confirm.
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import QuickActionMenu, { MENU_SETTLE_MS } from './QuickActionMenu';

const STOP = {
  id: 'svc-1',
  customerId: '11111111-1111-4111-8111-111111111111',
  customerName: 'Avery Sample',
  customerPhone: '+19415550101',
  address: '123 Palm Ave, Bradenton',
  status: 'confirmed',
  windowStart: '09:00',
  windowEnd: '10:00',
};

let now;

function renderMenu(props = {}) {
  const handlers = { onMessage: vi.fn(), onReschedule: vi.fn(), onCancel: vi.fn(), onClose: vi.fn() };
  const parentClick = vi.fn();
  render(
    <div onClick={parentClick}>
      <QuickActionMenu service={STOP} office {...handlers} {...props} />
    </div>,
  );
  return { ...handlers, parentClick };
}

// A finger tap: the press starts on the element, then the click (detail 1, as a pointer click reports).
function tap(element) {
  fireEvent.pointerDown(element);
  fireEvent.click(element, { detail: 1 });
}

function rowNames() {
  const dialog = screen.getByRole('dialog', { name: 'Actions for Avery Sample' });
  return [...dialog.querySelectorAll('button, a')].map((el) => el.textContent.trim());
}

beforeEach(() => {
  now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  localStorage.setItem('waves_admin_token', 'test-token');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('QuickActionMenu rows', () => {
  it('office login: Message, Call, Reschedule, Cancel appointment and Close; no Mark prepaid row', () => {
    renderMenu();
    expect(rowNames()).toEqual(['Message', 'Call', 'Reschedule', 'Cancel appointment', 'Close']);
    expect(screen.getByText('9:00–10:00 AM · 123 Palm Ave, Bradenton')).toBeInTheDocument();
    // Office calls go through the Waves line: a button, not the phone's dialer.
    expect(screen.queryByRole('link', { name: 'Call' })).not.toBeInTheDocument();
    expect(screen.queryByText(/mark prepaid/i)).not.toBeInTheDocument();
  });

  it('technician login: Message and a dialer Call only, never the Waves-line bridge', () => {
    renderMenu({ office: false });
    expect(rowNames()).toEqual(['Message', 'Call', 'Close']);
    expect(screen.getByRole('link', { name: 'Call' })).toHaveAttribute('href', 'tel:+19415550101');
    expect(screen.queryByRole('button', { name: 'Call' })).not.toBeInTheDocument();
  });

  it('technician login on a stop with no customer id: no Message row, as on the card', () => {
    renderMenu({ office: false, service: { ...STOP, customerId: '' } });
    expect(rowNames()).toEqual(['Call', 'Close']);
  });

  it('no phone: no Call row', () => {
    renderMenu({ service: { ...STOP, customerPhone: '' } });
    expect(rowNames()).toEqual(['Reschedule', 'Cancel appointment', 'Close']);
  });

  it.each([
    ['completed', ['Message', 'Call', 'Close']],
    ['cancelled', ['Message', 'Call', 'Close']],
    ['no_show', ['Message', 'Call', 'Close']],
    ['en_route', ['Message', 'Call', 'Reschedule', 'Cancel appointment', 'Close']],
  ])('office login on a %s visit offers only the moves its own screens allow', (status, rows) => {
    renderMenu({ service: { ...STOP, status } });
    expect(rowNames()).toEqual(rows);
  });

  it('renders nothing while no stop is picked', () => {
    renderMenu({ service: null });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('QuickActionMenu never acts by itself', () => {
  it('the release of the press that opened it, and a tap before it settles, do nothing', () => {
    const h = renderMenu();
    const message = screen.getByRole('button', { name: 'Message' });

    // The long-press finger lifts over the row: no press began inside the menu.
    fireEvent.click(message, { detail: 1 });
    // A quick second tap: it began inside, but before the menu settled.
    now += MENU_SETTLE_MS - 1;
    tap(message);
    expect(h.onMessage).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();

    now += 1;
    tap(message);
    expect(h.onMessage).toHaveBeenCalledWith(STOP);
    // The menu closes first, so the message sheet never opens under it.
    expect(h.onClose.mock.invocationCallOrder[0]).toBeLessThan(h.onMessage.mock.invocationCallOrder[0]);
  });

  it('a press that began before the menu settled does nothing, even when it lifts after', () => {
    const h = renderMenu({ office: false });
    const call = screen.getByRole('link', { name: 'Call' });
    now += MENU_SETTLE_MS - 50;
    fireEvent.pointerDown(call);
    now += 100;
    // false = the click's default was prevented: the phone's dialer never opens.
    expect(fireEvent.click(call, { detail: 1 })).toBe(false);
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it('a keyboard press acts at once', () => {
    const h = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Reschedule' }));
    expect(h.onReschedule).toHaveBeenCalledWith(STOP);
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('Cancel appointment only hands the stop to the page; it sends no request', () => {
    vi.stubGlobal('fetch', vi.fn());
    const h = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel appointment' }));
    expect(h.onCancel).toHaveBeenCalledWith(STOP);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('the backdrop closes only on a press that began on it, and swallows the tap', () => {
    const h = renderMenu();
    const backdrop = screen.getByTestId('stop-menu-backdrop');
    fireEvent.click(backdrop, { detail: 1 });
    expect(h.onClose).not.toHaveBeenCalled();

    tap(backdrop);
    expect(h.onClose).toHaveBeenCalledTimes(1);
    expect(h.parentClick).not.toHaveBeenCalled();
    expect(h.onMessage).not.toHaveBeenCalled();
    expect(h.onReschedule).not.toHaveBeenCalled();
    expect(h.onCancel).not.toHaveBeenCalled();
  });

  it('Escape closes it', () => {
    const h = renderMenu();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('office Call closes the menu, and only the Waves-line confirm places the call', async () => {
    const confirm = vi.fn(() => false);
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));
    vi.stubGlobal('confirm', confirm);
    vi.stubGlobal('fetch', fetchMock);
    const h = renderMenu();

    fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    expect(h.onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toContain('Call Avery Sample at +19415550101?');
    expect(fetchMock).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    cleanup();
    renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/admin/communications/call');
    expect(JSON.parse(init.body)).toEqual({
      to: '+19415550101',
      fromNumber: '+19412975749',
      customerIdHint: STOP.customerId,
    });
  });
});
