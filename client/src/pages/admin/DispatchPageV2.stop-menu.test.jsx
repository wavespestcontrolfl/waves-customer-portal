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
vi.mock('../../components/schedule/CalendarRemindersStrip', () => ({ default: () => null }));
vi.mock('./HeldVisitsStrip', () => ({ default: () => null, heldVisitFormDefaults: () => ({}) }));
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
  ProtocolPanel: () => null,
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
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    document.body.style.position = '';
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
    fireEvent.click(within(await openMenu()).getByRole('button', { name: 'Cancel appointment' }));

    const details = await screen.findByRole('dialog', { name: 'Appointment details' }, { timeout: 3000 });
    // findBy: on a cold load of the lazy sheet, the panel opens in an effect after the dialog first appears.
    const confirm = await within(details).findByRole('button', { name: 'Confirm cancellation' });
    // Off at first, so a second tap on the menu row cannot cancel (and text) by accident.
    expect(confirm).toBeDisabled();
    expect(within(details).getByRole('radio', { name: 'Text message (preferred)' })).toBeChecked();
    await waitFor(() => expect(confirm).toBeEnabled());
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
    expect(within(sheet).getByRole('textbox', { name: 'Message to Avery Sample' }))
      .toHaveValue("Hi Avery, it's Waves. You can pay your balance here: example.test/pay/t1");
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
    expect(writes()).toEqual(Array(4).fill('POST /admin/communications/customer-link'));
  });
});
