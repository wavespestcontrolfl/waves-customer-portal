// @vitest-environment jsdom
/**
 * The phone stop menu on the schedule page (owner 2026-12-03, Phase 4). Each row opens the existing flow and
 * sends nothing by itself: Message opens the message sheet in place, Reschedule the office's reschedule window,
 * Cancel appointment the visit's own cancel panel (where a person still picks the text choice and confirms).
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock('../../hooks/useIsMobile', () => ({ default: () => true }));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => false,
  useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }),
}));
vi.mock('../../components/admin/AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('../../components/schedule/MobileDayStrip', () => ({ default: () => <div>Day strip</div> }));
vi.mock('../../components/schedule/RecurringAlertsBannerV2', () => ({ default: () => null }));
vi.mock('../../components/schedule/CalendarRemindersStrip', () => ({ default: () => null, EditReminderModal: () => null, patchCalendarReminder: vi.fn() }));
vi.mock('./HeldVisitsStrip', () => ({ default: () => null, heldVisitFormDefaults: () => ({}) }));
vi.mock('./ForgottenMoneyStrip', () => ({ default: () => null }));
vi.mock('./OnHoldStrip', () => ({ default: () => null }));
vi.mock('../../components/schedule/BatchRainOutSheet', () => ({ default: () => null }));
vi.mock('./SchedulePage', () => ({
  CompletionPanel: ({ service, onViewDetails }) => (
    <div>
      Completion for {service.id}
      <button type="button" onClick={() => onViewDetails(service)}>View details</button>
    </div>
  ),
  RescheduleModal: ({ service, onClose }) => (
    <div role="dialog" aria-label="Reschedule window">
      Reschedule window for {service.id}
      <button type="button" onClick={onClose}>Close reschedule</button>
    </div>
  ),
  EditServiceModal: () => null,
  ProtocolPanel: ({ service }) => <div>Protocol for {service.id}</div>,
}));

const STOP = {
  id: 'svc-1',
  customerId: '11111111-1111-4111-8111-111111111111',
  customerName: 'Avery Sample',
  customerFirstName: 'Avery',
  customerPhone: '+19415550101',
  address: '123 Palm Ave, Bradenton',
  serviceType: 'General Pest Control',
  status: 'confirmed',
  scheduledDate: '2026-09-12',
  windowStart: '09:00',
  windowEnd: '10:00',
  technicianId: 'tech-1',
  customerAskedTime: null,
};

function renderDispatch(role) {
  const staffUser = { id: `staff-${role}`, role };
  localStorage.setItem('waves_admin_user', JSON.stringify(staffUser));
  return render(
    <MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-12']}>
      <Routes>
        <Route element={<Outlet context={{ user: staffUser }} />}>
          <Route path="/admin/dispatch" element={<DispatchPageV2 activeTab="board" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const openMenu = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'More actions for Avery Sample' }));
  return screen.findByRole('dialog', { name: 'Actions for Avery Sample' });
};

// The stop menu's Quick links answer from here; every other request keeps the suite's default answers.
function answerLinks(answer) {
  const base = adminFetch.getMockImplementation();
  adminFetch.mockImplementation(async (url, init) => (
    url === '/admin/communications/customer-link' ? answer(JSON.parse(init.body), init) : base(url, init)
  ));
}
const payLink = (n) => ({ kind: 'pay_balance', url: `example.test/pay/t${n}`, line: `You can pay your balance here: example.test/pay/t${n}`, firstName: 'Avery' });
const sheetName = { name: 'Messages with Avery Sample' };
const reviewLink = (channel) => ({
  kind: 'review_request', channel, url: 'example.test/rv/r1', line: 'Would you share how we did? It takes 30 seconds: example.test/rv/r1', firstName: 'Avery', requestId: 'rr-1',
});
const REVIEW_DRAFT = "Hi Avery, it's Waves. Would you share how we did? It takes 30 seconds: example.test/rv/r1";
const EMAIL_TOO = 'Review email also goes out when you send.';

// The message sheet's send answers here as the provider accepting it; each body the panel sent is recorded.
function answerSends(reply = {}) {
  const sent = [];
  const base = adminFetch.getMockImplementation();
  adminFetch.mockImplementation(async (url, init) => {
    if (url !== '/admin/communications/sms') return base(url, init);
    sent.push(JSON.parse(init.body));
    return { sent: true, providerMessageId: `SM${'0'.repeat(32)}`, ...reply };
  });
  return sent;
}

// Review request, then a channel: /^Text/, /^Email/ or /^Both/.
async function pickReview(channel) {
  const menu = await openMenu();
  fireEvent.click(within(menu).getByRole('button', { name: 'Review request' }));
  fireEvent.click(within(menu).getByRole('button', { name: channel }));
}
const sendText = () => fireEvent.click(screen.getByRole('button', { name: 'Send text' }));

// Every request the page made that could change a visit or reach the customer.
function writes() {
  const viaFetch = fetch.mock.calls.filter(([, init]) => init && init.method && init.method !== 'GET');
  const viaAdmin = adminFetch.mock.calls.filter(([, init]) => init && init.method && init.method !== 'GET');
  return [...viaFetch, ...viaAdmin].map(([url, init]) => `${init.method} ${url}`);
}

describe('DispatchPageV2 stop menu (Phase 4)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('scrollTo', vi.fn());
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/schedule?date=')) {
        return { date: '2026-09-12', services: [STOP], technicians: [], products: [], types: [] };
      }
      if (url.includes('/comms?limit=100')) return { comms: [] };
      return { products: [] };
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    document.body.style.position = '';
  });

  function assignedDay() {
    const base = adminFetch.getMockImplementation();
    adminFetch.mockImplementation(async (url, init) => {
      const result = await base(url, init);
      if (!url.startsWith('/admin/schedule?date=')) return result;
      return { ...result, techSummary: [], summary: {}, services: [{ ...STOP, technicianName: 'Sample Tech' }],
        technicians: [{ id: 'tech-1', name: 'Sample Tech' }, { id: 'tech-2', name: 'Second Tech' }] };
    });
  }

  it('shows Block Time alongside appointment search without fetching another schedule', async () => {
    renderDispatch('admin');
    expect(await screen.findByRole('button', { name: 'Block Time' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Day tools' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rain-Out Route' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Search appointments' }));
    const search = screen.getByRole('searchbox', { name: 'Search' });
    expect(search).toHaveFocus();
    expect(search).not.toHaveAttribute('placeholder');
    expect(screen.getByRole('button', { name: 'Block Time' })).toBeVisible();
    expect(adminFetch.mock.calls.filter(([url]) => url.startsWith('/admin/schedule?date='))).toHaveLength(1);
    expect(writes()).toEqual([]);
  });

  it('keeps the three common actions and the assigned name visible and opens the right protocol', async () => {
    assignedDay();
    renderDispatch('admin');
    const row = within((await screen.findByRole('button', { name: 'More actions for Avery Sample' })).closest('[data-place-id]'));
    expect(row.getByText(/Sample Tech/)).toBeVisible();
    expect(row.getByRole('link', { name: /Google Maps/ })).toBeVisible();
    expect(row.getByRole('button', { name: 'Message Avery Sample' })).toBeVisible();
    expect(row.getByRole('button', { name: 'Reschedule Avery Sample' })).toBeVisible();
    expect(row.queryByRole('button', { name: 'Protocol' })).toBeNull();
    const menu = within(await openMenu());
    fireEvent.click(menu.getByRole('button', { name: /Technician/ }));
    expect(menu.getByRole('button', { name: 'Second Tech' })).toBeEnabled();
    expect(menu.getByRole('button', { name: /Sample Tech .*current/ })).toBeDisabled();
    fireEvent.click(menu.getByRole('button', { name: 'Protocol' }));
    expect(await screen.findByText('Protocol for svc-1')).toBeVisible();
    expect(writes()).toEqual([]);
  });

  it('requires a separate settled press before marking an assigned stop en route', async () => {
    assignedDay();
    renderDispatch('admin');
    const menu = within(await openMenu());
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
    fireEvent.click(menu.getByRole('button', { name: 'En route' }));
    const confirm = menu.getByRole('button', { name: 'Mark en route' });
    fireEvent.pointerDown(confirm);
    fireEvent.click(confirm, { detail: 1 });
    expect(writes()).toEqual([]);
    fireEvent.click(confirm);
    await waitFor(() => expect(writes()).toEqual(['PUT /admin/schedule/svc-1/status']));
    expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/svc-1/status', expect.objectContaining({
      body: JSON.stringify({ status: 'en_route' }),
    }));
  });

  it('keeps technician visits on the original layout and omits the office choices', async () => {
    assignedDay();
    renderDispatch('technician');
    expect(await screen.findByRole('button', { name: 'Protocol' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Day tools' })).toBeNull();
    const menu = within(await openMenu());
    expect(menu.queryByRole('group', { name: 'Visit tools' })).toBeNull();
    expect(writes()).toEqual([]);
  });

  it('office: Message closes the menu and opens the message sheet in place', async () => {
    renderDispatch('admin');
    const menu = await openMenu();
    expect(within(menu).queryByText(/mark prepaid/i)).not.toBeInTheDocument();
    fireEvent.click(within(menu).getByRole('button', { name: 'Message' }));

    expect(await screen.findByRole('dialog', { name: 'Messages with Avery Sample' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Actions for Avery Sample' })).not.toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('office: Reschedule opens the office reschedule window and moves nothing', async () => {
    renderDispatch('admin');
    fireEvent.click(within(await openMenu()).getByRole('button', { name: 'Reschedule' }));

    expect(await screen.findByText('Reschedule window for svc-1')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Actions for Avery Sample' })).not.toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('office: Cancel opens Details on the cancel panel; Confirm waits a moment; Details opened later is plain', async () => {
    renderDispatch('admin');
    const cancel = within(await openMenu()).getByRole('button', { name: 'Cancel appointment' });
    // Wait for the lazy import before starting the clock. DOM queries on a
    // busy machine can take longer than the whole double-tap guard.
    await import('../../components/schedule/MobileAppointmentDetailSheet');
    let details;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        fireEvent.click(cancel);
        await vi.advanceTimersByTimeAsync(0);
      });
      details = screen.getByRole('dialog', { name: 'Appointment details' });
      const confirm = within(details).getByRole('button', { name: 'Confirm cancellation' });
      expect(confirm).toBeDisabled();
      expect(within(details).getByRole('radio', { name: 'Text message (preferred)' })).toBeChecked();
      act(() => { vi.advanceTimersByTime(399); });
      expect(confirm).toBeDisabled();
      act(() => { vi.advanceTimersByTime(1); });
      expect(confirm).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
    expect(writes()).toEqual([]);

    fireEvent.click(within(details).getByRole('button', { name: 'Keep appointment' }));
    fireEvent.click(within(details).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Appointment details' })).not.toBeInTheDocument());

    // The card opens completion for an active visit; its View details reopens Details for the same row.
    fireEvent.click(screen.getByRole('button', { name: /123 Palm Ave/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'View details' }, { timeout: 3000 }));
    const again = await screen.findByRole('dialog', { name: 'Appointment details' }, { timeout: 3000 });
    expect(within(again).getByRole('button', { name: 'Cancel appointment' })).toBeEnabled();
    expect(within(again).queryByRole('button', { name: 'Confirm cancellation' })).not.toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('technician: Message and a dialer Call only', async () => {
    renderDispatch('technician');
    const menu = await openMenu();
    expect(within(menu).getByRole('button', { name: 'Message' })).toBeInTheDocument();
    expect(within(menu).getByRole('link', { name: 'Call' })).toHaveAttribute('href', 'tel:+19415550101');
    expect(within(menu).queryByRole('button', { name: 'Call' })).not.toBeInTheDocument();
    expect(within(menu).queryByRole('button', { name: 'Reschedule' })).not.toBeInTheDocument();
    expect(within(menu).queryByRole('button', { name: 'Cancel appointment' })).not.toBeInTheDocument();
    expect(within(menu).queryByRole('group', { name: 'Quick links' })).not.toBeInTheDocument();
  });

  it('office: a Quick link is made for the tapped visit and lands in the message sheet draft; nothing is sent', async () => {
    answerLinks(async () => ({ ...payLink(1), balance: { total: 120, count: 1 } }));
    renderDispatch('admin');
    fireEvent.click(within(await openMenu()).getByRole('button', { name: 'Pay balance link' }));

    const sheet = await screen.findByRole('dialog', sheetName);
    // The panel fills the draft in an effect after the sheet opens.
    await waitFor(() => expect(within(sheet).getByRole('textbox', { name: 'Message to Avery Sample' }))
      .toHaveValue("Hi Avery, it's Waves. You can pay your balance here: example.test/pay/t1"));
    expect(within(sheet).getByText('Pay link added — $120.00 open across 1 invoice.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Actions for Avery Sample' })).not.toBeInTheDocument();
    const [, init] = adminFetch.mock.calls.find(([url]) => url === '/admin/communications/customer-link');
    expect(JSON.parse(init.body)).toEqual({ phone: '+19415550101', customerId: STOP.customerId, kind: 'pay_balance', serviceId: 'svc-1' });
    expect(writes()).toEqual(['POST /admin/communications/customer-link']);
  });

  it('office: a refused link shows why inside the menu and opens no sheet', async () => {
    answerLinks(async () => {
      throw new Error('This visit has no prep guide to send. The next one is the Flea Treatment guide for Sun, Sep 20.');
    });
    renderDispatch('admin');
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole('button', { name: 'Visit prep guide' }));

    expect(await within(menu).findByRole('alert')).toHaveTextContent('The next one is the Flea Treatment guide for Sun, Sep 20.');
    expect(within(menu).getByRole('button', { name: 'Visit prep guide' })).toBeEnabled();
    expect(screen.queryByRole('dialog', sheetName)).not.toBeInTheDocument();
  });

  it('office: closing the menu while a link is being made cancels it, and a late answer opens nothing', async () => {
    let release;
    let signal;
    answerLinks((body, init) => {
      signal = init.signal;
      return new Promise((resolve) => { release = resolve; });
    });
    renderDispatch('admin');
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole('button', { name: 'Service report link' }));
    expect(await within(menu).findByRole('button', { name: 'Getting service report link…' })).toBeDisabled();

    fireEvent.click(within(menu).getByRole('button', { name: 'Close' }));
    expect(signal.aborted).toBe(true);
    await act(async () => {
      release({ kind: 'service_report', url: 'example.test/r/1', line: 'Here is your latest service report: example.test/r/1', customerId: STOP.customerId });
    });
    expect(screen.queryByRole('dialog', sheetName)).not.toBeInTheDocument();
    expect(within(await openMenu()).getByRole('button', { name: 'Service report link' })).toBeEnabled();
  });

  it('office: a link that comes back for another customer record is not added', async () => {
    answerLinks(async () => ({
      kind: 'service_report', url: 'example.test/r/2', line: 'Here is your latest service report: example.test/r/2',
      customerId: '99999999-9999-4999-8999-999999999999',
    }));
    renderDispatch('admin');
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole('button', { name: 'Service report link' }));

    expect(await within(menu).findByRole('alert')).toHaveTextContent('That link is for a different customer record, so it was not added.');
    expect(screen.queryByRole('dialog', sheetName)).not.toBeInTheDocument();
  });

  it('office: typed text stays, and a newer link of the same kind replaces the one it put in', async () => {
    sessionStorage.setItem(`c360:sms-draft:staff-admin:${STOP.customerId}`, 'Running about 10 minutes late.');
    let n = 0;
    answerLinks(async () => { n += 1; return payLink(n); });
    renderDispatch('admin');
    fireEvent.click(within(await openMenu()).getByRole('button', { name: 'Pay balance link' }));
    expect(await screen.findByRole('textbox', { name: 'Message to Avery Sample' }))
      .toHaveValue('Running about 10 minutes late.\n\nYou can pay your balance here: example.test/pay/t1');

    fireEvent.click(screen.getByRole('button', { name: 'Close messages' }));
    fireEvent.click(within(await openMenu()).getByRole('button', { name: 'Pay balance link' }));
    expect(await screen.findByRole('textbox', { name: 'Message to Avery Sample' }))
      .toHaveValue('Running about 10 minutes late.\n\nYou can pay your balance here: example.test/pay/t2');
    expect(writes()).toEqual(['POST /admin/communications/customer-link', 'POST /admin/communications/customer-link']);
  });

  it("office: words added on the link's line stay when the Quick link is picked again", async () => {
    const answers = [payLink(1), payLink(1), { ...payLink(2), line: 'Your balance is ready to pay here: example.test/pay/t2' }, payLink(3)];
    answerLinks(async () => answers.shift());
    renderDispatch('admin');
    const pick = async () => {
      fireEvent.click(within(await openMenu()).getByRole('button', { name: 'Pay balance link' }));
      await screen.findByText('Pay link added.'); // the sheet's link effect has run
      return screen.getByRole('textbox', { name: 'Message to Avery Sample' });
    };
    const close = () => fireEvent.click(screen.getByRole('button', { name: 'Close messages' }));
    const typeAndClose = (box, value) => {
      fireEvent.change(box, { target: { value } });
      close();
    };

    let box = await pick();
    expect(box).toHaveValue("Hi Avery, it's Waves. You can pay your balance here: example.test/pay/t1");
    typeAndClose(box, "Hi Avery, it's Waves. You can pay your balance here: example.test/pay/t1 See you Friday.");

    // The same link again: the draft stays as the person left it.
    box = await pick();
    expect(box).toHaveValue("Hi Avery, it's Waves. You can pay your balance here: example.test/pay/t1 See you Friday.");
    close();

    // A newer link while the menu's line is untouched: the whole line is swapped in place, and the added words stay.
    box = await pick();
    expect(box).toHaveValue("Hi Avery, it's Waves. Your balance is ready to pay here: example.test/pay/t2 See you Friday.");
    typeAndClose(box, "Hi Avery, it's Waves. Settle up here: example.test/pay/t2 See you Friday.");

    // The person reworded the line: only the address changes.
    expect(await pick()).toHaveValue("Hi Avery, it's Waves. Settle up here: example.test/pay/t3 See you Friday.");
    // The debounced spelling lookup uses POST but only reads the name while the draft is open.
    expect(writes().filter((request) => request !== 'POST /admin/communications/name-check'))
      .toEqual(Array(4).fill('POST /admin/communications/customer-link'));
  });

  it('office: Review request by Text puts the link in the draft, and the send names that review row', async () => {
    answerLinks(async () => reviewLink('sms'));
    const sends = answerSends();
    renderDispatch('admin');
    await pickReview(/^Text/);
    await screen.findByText('Review request added — personal link for Avery.');
    expect(screen.getByRole('textbox', { name: 'Message to Avery Sample' })).toHaveValue(REVIEW_DRAFT);
    expect(screen.queryByText(EMAIL_TOO)).not.toBeInTheDocument();

    sendText();
    await screen.findByText('Provider accepted; delivery is not yet confirmed.');
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ body: REVIEW_DRAFT, reviewRequestId: 'rr-1' });
    expect(sends[0]).not.toHaveProperty('reviewRequestEmail');
  });

  it('office: Review request by Both says the email goes too; the send asks for it and reports it', async () => {
    answerLinks(async () => reviewLink('both'));
    const sends = answerSends({ reviewEmail: { sent: true } });
    renderDispatch('admin');
    await pickReview(/^Both/);
    await screen.findByText('Review request added — personal link for Avery; the email goes out when you send.');
    expect(screen.getByText(EMAIL_TOO)).toBeInTheDocument();

    sendText();
    await screen.findByText('Provider accepted; delivery is not yet confirmed. Review request emailed too.');
    expect(sends[0]).toMatchObject({ reviewRequestId: 'rr-1', reviewRequestEmail: true });
    expect(screen.queryByText(EMAIL_TOO)).not.toBeInTheDocument();
  });

  it("office: Both, then Don't email: the send names the review row and asks for no email", async () => {
    answerLinks(async () => reviewLink('both'));
    const sends = answerSends();
    renderDispatch('admin');
    await pickReview(/^Both/);
    fireEvent.click(await screen.findByRole('button', { name: "Don't email" }, { timeout: 5000 }));
    expect(screen.queryByText(EMAIL_TOO)).not.toBeInTheDocument();

    sendText();
    await screen.findByText('Provider accepted; delivery is not yet confirmed.');
    expect(sends[0]).toMatchObject({ reviewRequestId: 'rr-1' });
    expect(sends[0]).not.toHaveProperty('reviewRequestEmail');
  });

  it('office: when the person takes the review link out, the send names no review row', async () => {
    answerLinks(async () => reviewLink('both'));
    const sends = answerSends();
    renderDispatch('admin');
    await pickReview(/^Both/);
    await screen.findByText(EMAIL_TOO);
    fireEvent.change(screen.getByRole('textbox', { name: 'Message to Avery Sample' }), { target: { value: 'Hi Avery, see you Friday.' } });
    expect(screen.queryByText(EMAIL_TOO)).not.toBeInTheDocument();

    sendText();
    await screen.findByText('Provider accepted; delivery is not yet confirmed.');
    expect(sends[0]).toMatchObject({ body: 'Hi Avery, see you Friday.' });
    expect(sends[0]).not.toHaveProperty('reviewRequestId');
    expect(sends[0]).not.toHaveProperty('reviewRequestEmail');
  });

  it('office: closing and reopening the sheet keeps the review row and the email notice', async () => {
    answerLinks(async () => reviewLink('both'));
    const sends = answerSends();
    renderDispatch('admin');
    await pickReview(/^Both/);
    await screen.findByText(EMAIL_TOO);
    fireEvent.click(screen.getByRole('button', { name: 'Close messages' }));

    fireEvent.click(within(await openMenu()).getByRole('button', { name: 'Message' }));
    expect(await screen.findByText(EMAIL_TOO)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message to Avery Sample' })).toHaveValue(REVIEW_DRAFT);
    sendText();
    await screen.findByText(/^Provider accepted/);
    expect(sends[0]).toMatchObject({ reviewRequestId: 'rr-1', reviewRequestEmail: true });
  });

  it('office: Review request by Email sends at once; the menu says so, opens no sheet, and the saved review link comes out', async () => {
    const answers = [reviewLink('sms'), { kind: 'review_request', channel: 'email', sent: true, requestId: 'rr-1', firstName: 'Avery' }];
    answerLinks(async () => answers.shift());
    renderDispatch('admin');
    await pickReview(/^Text/);
    await screen.findByText('Review request added — personal link for Avery.');
    fireEvent.click(screen.getByRole('button', { name: 'Close messages' }));

    await pickReview(/^Email/);
    const menu = screen.getByRole('dialog', { name: 'Actions for Avery Sample' });
    expect(await within(menu).findByRole('status')).toHaveTextContent('Review request emailed to Avery. The review link was removed from the saved text.');
    expect(screen.queryByRole('dialog', sheetName)).not.toBeInTheDocument();
    expect(sessionStorage.getItem(`c360:sms-draft:staff-admin:${STOP.customerId}`)).toBeNull();
    expect(sessionStorage.getItem(`c360:sms-review-ask:staff-admin:${STOP.customerId}`)).toBeNull();
    expect(writes()).toEqual(['POST /admin/communications/customer-link', 'POST /admin/communications/customer-link']);
  });

  it('office: Email takes the review link out of the saved text even after the person changed its capitals', async () => {
    const answers = [reviewLink('sms'), { kind: 'review_request', channel: 'email', sent: true, requestId: 'rr-1', firstName: 'Avery' }];
    answerLinks(async () => answers.shift());
    renderDispatch('admin');
    await pickReview(/^Text/);
    fireEvent.change(await screen.findByRole('textbox', { name: 'Message to Avery Sample' }), {
      target: { value: "Hi Avery, it's Waves. Would you share how we did? It takes 30 seconds: HTTPS://Example.test/RV/r1 See you Friday." },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close messages' }));

    await pickReview(/^Email/);
    const menu = screen.getByRole('dialog', { name: 'Actions for Avery Sample' });
    expect(await within(menu).findByRole('status')).toHaveTextContent('The review link was removed from the saved text.');
    const saved = sessionStorage.getItem(`c360:sms-draft:staff-admin:${STOP.customerId}`);
    expect(saved).toContain('See you Friday.');
    expect(saved.toLowerCase()).not.toContain('example.test/rv/r1');
    expect(saved).not.toMatch(/https:/i);
    expect(sessionStorage.getItem(`c360:sms-review-ask:staff-admin:${STOP.customerId}`)).toBeNull();
  });

  it('office: a review link the cleanup cannot take out stays tracked without the email, so the send names its review row', async () => {
    const answers = [reviewLink('both'), { kind: 'review_request', channel: 'email', sent: true, requestId: 'rr-1', firstName: 'Avery' }];
    answerLinks(async () => answers.shift());
    const sends = answerSends();
    renderDispatch('admin');
    await pickReview(/^Both/);
    // Taking this link out joins its two halves into a new copy of it.
    fireEvent.change(await screen.findByRole('textbox', { name: 'Message to Avery Sample' }), {
      target: { value: 'Hi Avery, exexample.test/rv/r1ample.test/rv/r1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close messages' }));

    await pickReview(/^Email/);
    const menu = screen.getByRole('dialog', { name: 'Actions for Avery Sample' });
    expect(await within(menu).findByRole('status')).toHaveTextContent(/^Review request emailed to Avery\.$/);
    fireEvent.click(within(menu).getByRole('button', { name: 'Message' }));
    expect(await screen.findByRole('textbox', { name: 'Message to Avery Sample' })).toHaveValue('Hi Avery, example.test/rv/r1');
    expect(screen.queryByText(EMAIL_TOO)).not.toBeInTheDocument();
    sendText();
    await screen.findByText(/^Provider accepted/);
    expect(sends[0]).toMatchObject({ reviewRequestId: 'rr-1' });
    expect(sends[0]).not.toHaveProperty('reviewRequestEmail');
  });
});
