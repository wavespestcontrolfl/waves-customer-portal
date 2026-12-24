// @vitest-environment jsdom
/**
 * The phone stop menu (owner 2026-12-03): which rows each login sees, and that the menu never acts by itself.
 * A row acts only on a press that began inside the open menu after it settled (the finger that long-pressed
 * the card must not land on a row), and the office Call row reaches the customer only through the Waves-line
 * confirm.
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SWIPE_CLOSE_PX } from '../../hooks/useSwipeDownToClose';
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
let techTexts;
const makeCode = vi.fn();
vi.mock('../../hooks/useLinkLibrary', () => ({ default: (open) => ({ techLinkTextsEnabled: open && techTexts }) }));
const staffFetch = vi.fn(async () => ({ enabled: false }));
vi.mock('../../utils/admin-fetch', async (real) => ({ ...await real(), adminFetch: (...args) => staffFetch(...args) }));
vi.mock('../../lib/quickLinkCodes', async (real) => ({ ...await real(), visitLinkForCode: (...a) => makeCode(...a) }));

function renderMenu(props = {}) {
  const handlers = { onMessage: vi.fn(), onQuickLink: vi.fn(), onReschedule: vi.fn(), onCancel: vi.fn(), onClose: vi.fn() };
  const parentClick = vi.fn();
  const menu = (more = {}) => (
    <MemoryRouter>
      <div onClick={parentClick}>
        <QuickActionMenu service={STOP} office {...handlers} {...props} {...more} />
      </div>
    </MemoryRouter>
  );
  const { rerender } = render(menu());
  return { ...handlers, parentClick, rerender: (more) => rerender(menu(more)) };
}

// A finger tap: the press starts on the element, then the click (detail 1, as a pointer click reports).
function tap(element) {
  fireEvent.pointerDown(element);
  fireEvent.click(element, { detail: 1 });
}

// The Quick links rows, in menu order (owner 2026-12-03; Code and technicians 2026-12-21).
const KINDS = ['Pay balance link', 'Review request', 'Service report link', 'Visit prep guide'];
const ALL = 'All quick links in Messages';
const QUICK = [...KINDS.flatMap(() => ['Text', 'Code']), ALL];
const CODES = [...KINDS.map(() => 'Code'), ALL];

function rowNames() {
  const dialog = screen.getByRole('dialog', { name: 'Actions for Avery Sample' });
  return [...dialog.querySelectorAll('button, a')].map((el) => el.getAttribute('aria-label') === 'Close' ? 'Close' : el.textContent.trim());
}

beforeEach(() => {
  techTexts = false;
  makeCode.mockReset().mockResolvedValue('example.test/l/code1');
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
  it('office login: Message, Call, Quick links, Reschedule and Cancel appointment under the Close bar; no Mark prepaid row', () => {
    renderMenu();
    expect(rowNames()).toEqual(['Close', 'Message', 'Call', ...QUICK, 'Reschedule', 'Cancel appointment']);
    expect(screen.getByText('9:00–10:00 AM · 123 Palm Ave, Bradenton')).toBeInTheDocument();
    // Office calls go through the Waves line: a button, not the phone's dialer.
    expect(screen.queryByRole('link', { name: 'Call' })).not.toBeInTheDocument();
    expect(screen.queryByText(/mark prepaid/i)).not.toBeInTheDocument();
  });

  it('technician login: Message, Call on the Waves line (no dialer link that would show their own cell) and Quick links as codes', () => {
    renderMenu({ office: false });
    expect(rowNames()).toEqual(['Close', 'Message', 'Call', ...CODES]);
    expect(screen.getByRole('button', { name: 'Call' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Call' })).toBeNull();
  });

  it('technician login: Protocol and En route from the compact card, with no reassignment', () => {
    const dayActions = { visit: { ...STOP, technicianName: 'Taylor Sample' }, technicians: [], onProtocol: vi.fn(), onEnRoute: vi.fn(), onRefresh: vi.fn() };
    renderMenu({ office: false, dayActions });
    const tools = within(screen.getByRole('group', { name: 'Visit tools' }));
    expect(tools.getAllByRole('button').map((b) => b.textContent.trim())).toEqual(['Protocol', 'En route']);
  });

  it('leaves out what the stop card already has', () => {
    const dayActions = { visit: { ...STOP, technicianName: 'Taylor Sample' }, technicians: [], onProtocol: vi.fn(), onRefresh: vi.fn() };
    renderMenu({ office: false, dayActions, service: { ...STOP, onCard: { message: true, protocol: true } } });
    expect(rowNames()).toEqual(['Close', 'Call', ...CODES]);
    cleanup();
    // Before arrival the card has no Protocol, so the menu keeps it.
    renderMenu({ office: false, dayActions, service: { ...STOP, onCard: { message: true, protocol: false } } });
    expect(rowNames()).toEqual(['Close', 'Call', 'Protocol', ...CODES]);
  });

  it('technician login on a stop with no customer id: no Message row, as on the card', () => {
    renderMenu({ office: false, service: { ...STOP, customerId: '' } });
    expect(rowNames()).toEqual(['Close', 'Call']);
  });

  it('no phone: no Call row', () => {
    renderMenu({ service: { ...STOP, customerPhone: '' } });
    expect(rowNames()).toEqual(['Close', 'Reschedule', 'Cancel appointment']);
  });

  it.each([
    ['completed', ['Close', 'Message', 'Call', ...QUICK]],
    ['cancelled', ['Close', 'Message', 'Call', ...QUICK]],
    ['no_show', ['Close', 'Message', 'Call', ...QUICK]],
    ['en_route', ['Close', 'Message', 'Call', ...QUICK, 'Reschedule', 'Cancel appointment']],
  ])('office login on a %s visit offers only the moves its own screens allow', (status, rows) => {
    renderMenu({ service: { ...STOP, status } });
    expect(rowNames()).toEqual(rows);
  });

  it('renders nothing while no stop is picked', () => {
    renderMenu({ service: null });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('QuickActionMenu Quick links', () => {
  it('a technician with texting off has no Text, and Code shows the link', async () => {
    const h = renderMenu({ office: false });
    now += MENU_SETTLE_MS;
    expect(screen.queryByRole('button', { name: /^Text/ })).not.toBeInTheDocument();
    tap(screen.getByRole('button', { name: 'Code Pay balance link' }));
    expect(await screen.findByRole('img', { name: 'QR code: Pay your balance' })).toBeInTheDocument();
    expect(makeCode).toHaveBeenCalledTimes(1);
    expect(makeCode).toHaveBeenCalledWith(STOP, 'pay_balance');
    expect(h.onQuickLink).not.toHaveBeenCalled();
  });

  it('a technician with texting on: the row texts the link, Code still shows it', () => {
    techTexts = true;
    const h = renderMenu({ office: false });
    now += MENU_SETTLE_MS;
    tap(screen.getByRole('button', { name: 'Text Pay balance link' }));
    expect(h.onQuickLink).toHaveBeenCalledWith(STOP, 'pay_balance', undefined);
    expect(makeCode).not.toHaveBeenCalled();
  });

  it('the code screen shows the customer nothing about the visit, and Back returns to the menu', async () => {
    renderMenu();
    now += MENU_SETTLE_MS;
    tap(screen.getByRole('button', { name: 'Code Review request' }));
    await screen.findByRole('img', { name: 'QR code: Leave a Google review' });
    const code = screen.getByRole('dialog', { name: 'Code to scan' });
    expect(within(code).getAllByRole('button').map((el) => el.textContent)).toEqual(['Back']);
    expect(code).toHaveTextContent("BackLeave a Google reviewScan with your phone's camera");
    fireEvent.click(within(code).getByRole('button', { name: 'Back' }));
    expect(screen.queryByRole('dialog', { name: 'Code to scan' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Text Pay balance link' })).toBeInTheDocument();
  });

  it('texting switched on: the review code offers a text for this visit, and Back returns to the code', async () => {
    staffFetch.mockImplementation(async (path) => (path.includes('/setup') ? { enabled: true } : { name: 'Avery S.', cannotSend: 'Not sent. No number.' }));
    renderMenu({ office: false });
    now += MENU_SETTLE_MS;
    tap(screen.getByRole('button', { name: 'Code Pay balance link' }));
    const pay = screen.getByRole('dialog', { name: 'Code to scan' });
    await within(pay).findByRole('img');
    expect(within(pay).queryByRole('button', { name: 'Text the link' })).not.toBeInTheDocument();
    fireEvent.click(within(pay).getByRole('button', { name: 'Back' }));
    tap(screen.getByRole('button', { name: 'Code Review request' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Text the link' }));
    const text = await screen.findByRole('dialog', { name: 'Text review link' });
    expect(await within(text).findByRole('alert')).toHaveTextContent('Not sent. No number.');
    expect(staffFetch).toHaveBeenCalledWith(`/tech/review-text/prepare?visitId=${STOP.id}`);
    fireEvent.click(within(text).getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('dialog', { name: 'Code to scan' })).toBeInTheDocument();
    staffFetch.mockImplementation(async () => ({ enabled: false }));
  });

  it('a code that cannot be made says why and can be tried again', async () => {
    makeCode.mockRejectedValueOnce(new Error('Nothing is owed.'));
    renderMenu();
    now += MENU_SETTLE_MS;
    tap(screen.getByRole('button', { name: 'Code Pay balance link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing is owed.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('img', { name: 'QR code: Pay your balance' })).toBeInTheDocument();
  });

  it('an office stop with no customer record gets no Quick links', () => {
    renderMenu({ service: { ...STOP, customerId: '' } });
    expect(screen.queryByRole('group', { name: 'Quick links' })).not.toBeInTheDocument();
  });

  it('a Quick link asks the page for that link and keeps the menu open', () => {
    const h = renderMenu();
    now += MENU_SETTLE_MS;
    tap(screen.getByRole('button', { name: 'Text Service report link' }));
    expect(h.onQuickLink).toHaveBeenCalledWith(STOP, 'service_report', undefined);
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it('a Quick link pressed before the menu settles does nothing', () => {
    const h = renderMenu();
    tap(screen.getByRole('button', { name: 'Text Pay balance link' }));
    expect(h.onQuickLink).not.toHaveBeenCalled();
  });

  it('while a link is being made, every Quick link is locked and the tapped one says so', () => {
    const h = renderMenu({ linkPending: 'prep_guide' });
    const group = screen.getByRole('group', { name: 'Quick links' });
    expect(within(group).getByRole('button', { name: 'Getting visit prep guide…' })).toBeDisabled();
    expect(within(group).getByRole('button', { name: 'Text Pay balance link' })).toBeDisabled();
    expect(within(group).getByRole('button', { name: 'Text Service report link' })).toBeDisabled();
    fireEvent.click(within(group).getByRole('button', { name: 'Text Pay balance link' }));
    expect(h.onQuickLink).not.toHaveBeenCalled();
  });

  it('a link that could not be made shows why, inside the menu', () => {
    renderMenu({ linkError: 'This visit has no prep guide to send.' });
    expect(within(screen.getByRole('group', { name: 'Quick links' })).getByRole('alert')).toHaveTextContent('This visit has no prep guide to send.');
  });

  it('All quick links opens Communications for this customer and closes the menu', () => {
    const h = renderMenu();
    const all = screen.getByRole('link', { name: 'All quick links in Messages' });
    expect(all).toHaveAttribute('href', `/admin/communications?phone=%2B19415550101&customerId=${STOP.customerId}`);
    fireEvent.click(all);
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  // Review requests send by SMS only (owner ruling 2026-12-21): 1-tap mints the SMS link with no Email/Both chooser.
  it('Review request mints an SMS review link in one tap with no Email or Both sub-chooser', () => {
    const h = renderMenu();
    now += MENU_SETTLE_MS;
    const review = screen.getByRole('button', { name: 'Text Review request' });
    expect(review).not.toHaveAttribute('aria-expanded');
    tap(review);
    expect(h.onQuickLink).toHaveBeenCalledWith(STOP, 'review_request', 'sms');
    expect(screen.queryByRole('button', { name: /^Email/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Both/ })).not.toBeInTheDocument();
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it('while the review link is being fetched the row says so and locks all Quick links', () => {
    const h = renderMenu({ linkPending: 'review_request' });
    expect(screen.getByRole('button', { name: 'Getting review link…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Text Pay balance link' })).toBeDisabled();

    h.rerender({ linkPending: null, linkNotice: 'Review request added — personal link for Avery.' });
    expect(within(screen.getByRole('group', { name: 'Quick links' })).getByRole('status')).toHaveTextContent('Review request added — personal link for Avery.');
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
    const call = screen.getByRole('button', { name: 'Call' });
    now += MENU_SETTLE_MS - 50;
    fireEvent.pointerDown(call);
    now += 100;
    // false = the click was stopped: no call is asked for.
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

  // One finger from the Message button; steps are [x, y] offsets, ending at ms after the touch began.
  function swipe(steps, ms = 1000) {
    const target = screen.getByRole('button', { name: 'Message' });
    const send = (type, x, y, at) => {
      const event = createEvent[type](target, { touches: type === 'touchEnd' ? [] : [{ clientX: 200 + x, clientY: 300 + y }] });
      Object.defineProperty(event, 'timeStamp', { value: at });
      fireEvent(target, event);
      return event.defaultPrevented;
    };
    send('touchStart', 0, 0, 0);
    const held = steps.map(([x, y]) => send('touchMove', x, y, ms));
    send('touchEnd', 0, 0, ms);
    return held;
  }

  it.each([
    ['a long pull down', [[0, 20], [0, SWIPE_CLOSE_PX]], 1000, 1],
    ['a quick flick down', [[0, 40]], 60, 1],
    ['a short slow pull', [[0, 20], [0, SWIPE_CLOSE_PX - 1]], 1000, 0],
    ['a long pull taken back', [[0, 120], [0, 10]], 1000, 0],
    ['a sideways swipe', [[60, 20], [60, 200]], 1000, 0],
    ['a swipe up', [[0, -20], [0, 200]], 1000, 0],
  ])('%s closes the menu only when it should, and acts on nothing', (_name, steps, ms, closes) => {
    const h = renderMenu();
    swipe(steps, ms);
    expect(h.onClose).toHaveBeenCalledTimes(closes);
    expect(h.onMessage).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog').style.transform).toBe('');
  });

  it('a pull that starts while the menu is scrolled down scrolls it instead', () => {
    const h = renderMenu();
    screen.getByRole('dialog').scrollTop = 40;
    expect(swipe([[0, 200]])).toEqual([false]);
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it('Escape closes it', () => {
    const h = renderMenu();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('office Call closes the menu, and only the Waves-line confirm places the call', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const h = renderMenu();

    fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    expect(h.onClose).toHaveBeenCalledTimes(1);
    const question = await screen.findByRole('dialog', { name: 'Confirmation' });
    expect(question.textContent).toContain('Call Avery Sample at +19415550101?');
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(question.isConnected).toBe(false));
    expect(fetchMock).not.toHaveBeenCalled();

    cleanup();
    renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    const approved = await screen.findByRole('dialog', { name: 'Confirmation' });
    fireEvent.click(within(approved).getByRole('button', { name: 'Call' }));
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
