// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { etDateString, addETDays } from '../../lib/timezone';
import { adminFetch } from '../../utils/admin-fetch';
import RouteFocus, { PendingDayControls, selectRouteFocus } from './RouteFocus';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
vi.mock('../tech/TechServicePhotosModal', () => ({ default: ({ serviceId, onClose }) => <div role="dialog" aria-label={`Photos ${serviceId}`}><button type="button" onClick={onClose}>Close photos</button></div> }));
const render = (ui) => rtlRender(ui, { wrapper: MemoryRouter });

const TODAY = etDateString(new Date());
const YESTERDAY = etDateString(addETDays(new Date(), -1));

const BASE_STOP = {
  id: 'svc-1',
  customerId: 'cust-1',
  customerName: 'Jordan Brooks',
  customerPhone: '+19415550101',
  address: '5518 Tidewater Loop, Parrish, FL 34219',
  city: 'Parrish',
  serviceType: 'Pest + mosquito',
  status: 'on_site',
  technicianId: 'tech-1',
  windowStart: '09:00',
  windowEnd: '11:00',
};

const BASE_PROPS = {
  viewMode: 'day',
  activeTab: 'board',
  date: TODAY,
  dataDate: TODAY,
  loading: false,
  error: null,
  offlineSnapshotAt: null,
  verifiedRole: 'technician',
  isMobile: true,
  services: [BASE_STOP],
  onReviewVisit: vi.fn(),
  onViewStop: vi.fn(),
  onMessage: vi.fn(),
  onOpenStopMenu: vi.fn(),
  onGo: vi.fn(),
  onProtocol: vi.fn(),
  onOpenDetails: vi.fn(),
  staffId: 'tech-1',
};

beforeEach(() => {
  adminFetch.mockReset().mockResolvedValue({ brief: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RouteFocus safety and eligibility guards', () => {
  it.each([
    ['non-day viewMode', { viewMode: 'week' }],
    ['non-board tab', { activeTab: 'protocols' }],
    ['non-today date', { date: YESTERDAY, dataDate: YESTERDAY }],
    ['stale dataDate mismatch', { date: TODAY, dataDate: YESTERDAY }],
    ['missing dataDate', { date: TODAY, dataDate: undefined }],
    ['loading state', { loading: true }],
    ['error state', { error: new Error('network') }],
    ['offline snapshot active', { offlineSnapshotAt: '2026-12-15T12:00:00Z' }],
    ['unknown role', { verifiedRole: 'viewer' }],
    ['null role', { verifiedRole: null }],
    ['empty services', { services: [] }],
    ['all stops completed or cancelled', {
      services: [
        { ...BASE_STOP, id: 's1', status: 'completed' },
        { ...BASE_STOP, id: 's2', status: 'cancelled' },
      ],
    }],
  ])('returns null for %s', (_label, overrides) => {
    const { container } = render(<RouteFocus {...BASE_PROPS} {...overrides} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('RouteFocus selection rules', () => {
  it('features the single active on_site or en_route stop with real day progress', () => {
    const services = [
      { ...BASE_STOP, id: 'done-1', status: 'completed', windowStart: '08:00', windowEnd: '09:00' },
      { ...BASE_STOP, id: 'skip-1', status: 'cancelled', windowStart: '08:00', windowEnd: '09:00' },
      { ...BASE_STOP, id: 'active-1', status: 'en_route', technicianId: 'tech-2', windowStart: '09:00', windowEnd: '11:00' },
      { ...BASE_STOP, id: 'later-1', status: 'confirmed', technicianId: 'tech-1', windowStart: '11:00', windowEnd: '12:00' },
    ];
    render(<RouteFocus {...BASE_PROPS} isMobile={false} verifiedRole="admin" services={services} />);

    expect(screen.getByTestId('route-focus')).toBeInTheDocument();
    expect(screen.getByText('1 of 3 done')).toBeInTheDocument();
    expect(screen.getByText('2 left')).toBeInTheDocument();
    expect(screen.getByText(/En route/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '5518 Tidewater Loop' })).toBeInTheDocument();
    expect(screen.getByText('Parrish · Pest + mosquito')).toBeInTheDocument();
  });

  it('shows count/summary on the desktop instead of silently picking one when multiple visits are active', () => {
    const services = [
      { ...BASE_STOP, id: 'a1', customerName: 'Jordan Brooks', status: 'on_site', technicianId: 'tech-1' },
      { ...BASE_STOP, id: 'a2', customerName: 'Taylor Grant', status: 'en_route', technicianId: 'tech-2' },
    ];
    render(<RouteFocus {...BASE_PROPS} isMobile={false} verifiedRole="admin" services={services} />);

    expect(screen.getByRole('heading', { name: '2 active visits' })).toBeInTheDocument();
    expect(screen.getByText('1 on site · 1 en route')).toBeInTheDocument();
    expect(screen.getByText('Jordan Brooks · On site')).toBeInTheDocument();
    expect(screen.getByText('Taylor Grant · En route')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Review visit|View stop/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Message/ })).not.toBeInTheDocument();
  });

  it('features Next visit using mobile tie-proximity order when single-tech and unambiguous', () => {
    const services = [
      { ...BASE_STOP, id: 'done-1', status: 'completed', windowStart: '08:00', displayOrder: 0 },
      { ...BASE_STOP, id: 's-later-order', customerName: 'Second Stop', address: '200 Second St, Parrish', status: 'confirmed', windowStart: '09:00', displayOrder: 2 },
      { ...BASE_STOP, id: 's-first-order', customerName: 'First Stop', address: '100 First St, Parrish', status: 'pending', windowStart: '10:00', displayOrder: 1 },
    ];
    render(<RouteFocus {...BASE_PROPS} services={services} />);

    expect(screen.getByText('First Stop')).toBeInTheDocument();
    expect(screen.getByText(/Next visit/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '100 First St' })).toBeInTheDocument();
  });

  it.each([['two technicians', 'tech-2'], ['an unassigned stop', null]])('picks no next stop on the desktop with %s', (_label, technicianId) => {
    const services = [{ ...BASE_STOP, status: 'confirmed' }, { ...BASE_STOP, id: 's2', status: 'confirmed', technicianId }];
    expect(selectRouteFocus({ ...BASE_PROPS, isMobile: false, verifiedRole: 'admin', services })).toBeNull();
  });

  it('shows each person once on a mixed phone day, unassigned stops included', () => {
    render(<RouteFocus {...BASE_PROPS} verifiedRole="admin" services={[
      { ...BASE_STOP, id: 'open', customerName: 'Pat Open', status: 'confirmed', technicianId: null, windowStart: '08:00' },
      { ...BASE_STOP, id: 'a0', status: 'completed', technicianName: 'Alex' },
      { ...BASE_STOP, technicianName: 'Alex' },
      { ...BASE_STOP, id: 'b1', customerName: 'Lee Grant', status: 'confirmed', technicianId: 'tech-2', technicianName: 'Sam' },
      { ...BASE_STOP, id: 'b2', status: 'cancelled', technicianId: 'tech-2', technicianName: 'Sam' },
    ]} />);
    expect(screen.getByRole('button', { name: /Alex\s*1 of 2 done\s*On site.*Jordan Brooks/ })).toBeInTheDocument();
    expect(screen.getByText('Sam').closest('.route-focus-team-row')).toHaveTextContent(/0 of 1 done.*Lee Grant/);
    expect(screen.getByText('No technician').closest('.route-focus-team-row')).toHaveTextContent('Pat Open');
    expect(screen.queryByRole('button', { name: 'Close out' })).toBeNull();
  });

  it.each([
    ['both en route', { enRouteAt: `${TODAY}T14:00:00Z` }, { enRouteAt: `${TODAY}T15:00:00Z` }],
    ['the later one on site by now', { enRouteAt: `${TODAY}T14:00:00Z` }, { status: 'on_site', checkInTime: `${TODAY}T15:30:00Z` }],
    ['the later one just tapped, its time not here yet', { enRouteAt: `${TODAY}T14:00:00Z` }, {}],
  ])('shows the stop tapped last, wherever it is in the route: %s', (_, first, last) => {
    const older = { ...BASE_STOP, id: 'older', status: 'en_route', ...first };
    const current = { ...BASE_STOP, id: 'current', customerId: 'c2', address: '9 Elm St, Parrish, FL', status: 'en_route', ...last };
    for (const [early, late] of [[older, current], [current, older]]) {
      const services = [{ ...early, windowStart: '08:00' }, { ...late, windowStart: '13:00' }];
      expect(selectRouteFocus({ ...BASE_PROPS, services })).toMatchObject({ stop: { id: 'current' }, unclosed: [{ id: 'older' }] });
      const everyone = [...services, { ...BASE_STOP, id: 'b1', technicianId: 'tech-2', status: 'confirmed' }];
      expect(selectRouteFocus({ ...BASE_PROPS, services: everyone }).team[0]).toMatchObject({ id: 'tech-1', stop: { id: 'current' } });
    }
  });

  it.each([['phone', true], ['desktop', false]])('says when the prepaid year ends on its last visit (%s)', (_name, isMobile) => {
    render(<RouteFocus {...BASE_PROPS} isMobile={isMobile} services={[{ ...BASE_STOP, prepaidAmount: 117, prepaidYearEnds: '2027-01-14', prepaidYearPlan: 'Prepaid year' }]} />);
    expect(screen.getByText('Prepaid year ends Jan 14. Ask about next year.')).toBeInTheDocument();
    cleanup();
    render(<RouteFocus {...BASE_PROPS} isMobile={isMobile} services={[{ ...BASE_STOP, prepaidYearEnds: '2027-01-14', prepaidYearPlan: 'Termite bond' }]} />);
    expect(screen.getByText('Termite bond ends Jan 14. Ask about next year.')).toBeInTheDocument();
    expect(screen.queryByText('Prepaid')).toBeNull();
  });

  it('keeps what the list row said about payment', () => {
    render(<RouteFocus {...BASE_PROPS} services={[{ ...BASE_STOP, tier: 'Gold', reportAfterPayHeld: true, prepaidAmount: 80 }]} />);
    const card = screen.getByTestId('route-focus');
    expect(card).toHaveTextContent('Paid, report not sent');
    expect(card).toHaveTextContent('Prepaid');
    expect(card).not.toHaveTextContent('Gold');
  });

  it('follows a tech who drove on, and keeps the unclosed stop under Needs attention', () => {
    const onReviewVisit = vi.fn();
    const ahead = { ...BASE_STOP, id: 's2', customerId: 'c2', customerName: 'Lee Grant', status: 'en_route', windowStart: '11:00' };
    render(<RouteFocus {...BASE_PROPS} services={[BASE_STOP, ahead]} onReviewVisit={onReviewVisit}><div>Day strip</div></RouteFocus>);
    expect(within(screen.getByTestId('route-focus')).getByText('Lee Grant')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Finish closeout/ }));
    expect(onReviewVisit).toHaveBeenCalledWith(BASE_STOP);
  });
});

describe('RouteFocus access rendering and action callbacks', () => {
  it('reuses ScheduleAccessLine for gate/warning alerts and shows access notes', () => {
    const stop = {
      ...BASE_STOP,
      propertyAlerts: [
        { type: 'gate', text: 'Gate: #4812 (neighborhood, confirm on site)' },
        { type: 'pet', text: 'Dog in backyard. Text before entering.' },
      ],
    };
    render(<RouteFocus {...BASE_PROPS} isMobile={false} services={[stop]} />);

    expect(screen.getByTestId('schedule-access-line')).toHaveTextContent('#4812');
    expect(screen.getByTestId('schedule-access-line')).toHaveTextContent('confirm on site');
    expect(screen.getByText('Dog in backyard. Text before entering.')).toBeInTheDocument();
  });

  it('wires mobile Close out, desktop View stop, Message (with role/phone rules), and More menu', () => {
    const onReviewVisit = vi.fn();
    const onViewStop = vi.fn();
    const onMessage = vi.fn();
    const onOpenStopMenu = vi.fn();

    const { rerender } = render(
      <RouteFocus
        {...BASE_PROPS}
        isMobile
        onReviewVisit={onReviewVisit}
        onViewStop={onViewStop}
        onMessage={onMessage}
        onOpenStopMenu={onOpenStopMenu}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Message Jordan Brooks' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close out' }));
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Jordan Brooks' }));
    expect(onMessage).toHaveBeenCalledWith(BASE_STOP);
    expect(onReviewVisit).toHaveBeenCalledWith(BASE_STOP);
    expect(onOpenStopMenu).toHaveBeenCalledWith({ ...BASE_STOP, onCard: { message: true, protocol: true } });
    expect(onViewStop).not.toHaveBeenCalled();

    // Desktop switches primary button to View stop -> onViewStop
    rerender(
      <RouteFocus
        {...BASE_PROPS}
        isMobile={false}
        onReviewVisit={onReviewVisit}
        onViewStop={onViewStop}
        onMessage={onMessage}
        onOpenStopMenu={onOpenStopMenu}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'View stop' }));
    expect(onViewStop).toHaveBeenCalledWith(BASE_STOP);

    // No phone hides Message
    rerender(<RouteFocus {...BASE_PROPS} services={[{ ...BASE_STOP, customerPhone: '' }]} onMessage={onMessage} />);
    expect(screen.queryByRole('button', { name: /Message/ })).not.toBeInTheDocument();

    // Technician without customerId hides Message; admin with phone shows Message
    const phoneOnly = { ...BASE_STOP, customerId: '' };
    rerender(<RouteFocus {...BASE_PROPS} verifiedRole="technician" services={[phoneOnly]} onMessage={onMessage} />);
    expect(screen.queryByRole('button', { name: /Message/ })).not.toBeInTheDocument();

    rerender(<RouteFocus {...BASE_PROPS} verifiedRole="admin" services={[phoneOnly]} onMessage={onMessage} />);
    expect(screen.getByRole('button', { name: 'Message Jordan Brooks' })).toBeInTheDocument();
  });
});

describe('the phone card has one main button', () => {
  const NEXT = { ...BASE_STOP, status: 'confirmed' };
  const mainButton = () => document.querySelector('.route-focus-step');

  it('Go opens Maps and marks the stop en route once, however often it is tapped', async () => {
    let finish;
    const onGo = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    render(<RouteFocus {...BASE_PROPS} services={[NEXT]} onGo={onGo} />);
    const go = screen.getByRole('link', { name: 'Go' });
    expect(decodeURIComponent(go.href)).toContain('5518 Tidewater Loop');
    expect(fireEvent.click(go)).toBe(true);
    expect(fireEvent.click(go)).toBe(false);
    expect(onGo).toHaveBeenCalledExactlyOnceWith(NEXT, expect.anything());
    expect(screen.getByRole('link', { name: 'Map only' })).toBeInTheDocument();
    await act(async () => finish(true));
  });

  it('changes from Go to Close out, with no On site step, and ignores a second tap meant for Go', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(5000);
    const onReviewVisit = vi.fn();
    const props = { ...BASE_PROPS, onReviewVisit };
    const { rerender } = render(<RouteFocus {...props} services={[NEXT]} />);
    const enRoute = { ...BASE_STOP, status: 'en_route' };
    rerender(<RouteFocus {...props} services={[enRoute]} />);
    expect(screen.queryByRole('button', { name: 'On site' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Map' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close out' }));
    expect(onReviewVisit).not.toHaveBeenCalled();
    now.mockReturnValue(6500);
    fireEvent.click(screen.getByRole('button', { name: 'Close out' }));
    expect(onReviewVisit).toHaveBeenCalledExactlyOnceWith(enRoute);
    rerender(<RouteFocus {...props} services={[BASE_STOP]} />);
    expect(screen.getByRole('button', { name: 'Close out' })).toBeInTheDocument();
    expect(document.querySelectorAll('.route-focus-step')).toHaveLength(1);
  });

  it('offers Go as a plain button when the stop has no address', () => {
    render(<RouteFocus {...BASE_PROPS} services={[{ ...NEXT, address: '' }]} />);
    expect(mainButton().tagName).toBe('BUTTON');
    expect(screen.queryByRole('link', { name: 'Map only' })).toBeNull();
  });
});

describe('the brief on the phone card', () => {
  const STOP = {
    ...BASE_STOP, scheduledDate: TODAY, billingLane: { prediction: { kind: 'invoice', amount: 117 }, openBalance: 45 },
    propertyAlerts: [{ type: 'gate', text: 'Gate: #4812' }, { type: 'pet', text: 'Dog in backyard' }],
  };
  const FACTS = {
    customer_asked: { items: [{ kind: 'booking', at: null, text: 'Ants by the pool cage' }] },
    past_visits: [{ date: '2026-09-14', type: 'Pest Control', notes: 'Treated lanai', products: [], callback: false }],
  };
  const row = (label) => screen.getByText(label, { selector: 'dt' }).nextElementSibling;

  const showMore = () => fireEvent.click(screen.getByRole('button', { name: 'Show more' }));

  it('opens to how to get in, notes, the request, the last visit and what to collect', async () => {
    adminFetch.mockResolvedValue({ brief: null, facts: FACTS });
    render(<RouteFocus {...BASE_PROPS} services={[STOP]} />);
    showMore();
    expect(await screen.findByText('Ants by the pool cage')).toBeInTheDocument();
    expect(row('Get in')).toHaveTextContent('#4812');
    expect(screen.getByText('Dog in backyard')).toBeInTheDocument();
    expect(screen.getByText('Treated lanai')).toBeInTheDocument();
    expect(row('Collect')).toHaveTextContent('$45');
    // Opening by itself, the card must not mark the customer's photos as seen.
    expect(adminFetch).toHaveBeenCalledExactlyOnceWith('/admin/schedule/svc-1/visit-brief?peek=1');
  });

  it('keeps the day-feed rows when the brief cannot load, and says so under Show more', async () => {
    adminFetch.mockRejectedValue(new Error('offline'));
    render(<RouteFocus {...BASE_PROPS} services={[STOP]} />);
    showMore();
    expect(row('Get in')).toHaveTextContent('#4812');
    expect(await screen.findByText('Some of this visit could not load.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Details' })).toBeInTheDocument();
  });

  it("never shows one stop's answer on another, and closes again at the next stop", async () => {
    adminFetch.mockImplementation((url) => (url.includes('svc-1') ? Promise.resolve({ facts: FACTS }) : new Promise(() => {})));
    const { rerender } = render(<RouteFocus {...BASE_PROPS} services={[STOP]} />);
    showMore();
    expect(await screen.findByText('Ants by the pool cage')).toBeInTheDocument();
    rerender(<RouteFocus {...BASE_PROPS} services={[{ ...STOP, id: 'svc-2', customerId: 'c2' }]} />);
    showMore();
    expect(screen.queryByText('Ants by the pool cage')).toBeNull();
  });
});

describe('Phone schedule shortcuts', () => {
  it('keeps marked closeouts and day controls without reply or next-stop shortcuts', () => {
    const closed = { ...BASE_STOP, id: 'closed', status: 'completed', address: '7 Pine St' };
    const owed = { ...closed, id: 'owed', address: '8 Pine St' };
    const next = { ...BASE_STOP, id: 'next', status: 'confirmed', windowStart: '11:00', premise: { line1: '73 Lake St', line2: 'Unit 6' } };
    const review = vi.fn();
    rtlRender(
      <MemoryRouter>
        <RouteFocus {...BASE_PROPS} services={[closed, owed, next, BASE_STOP]} unread={2}
          owesCompletion={(s) => s === owed} onReviewVisit={review}>
          <div>Day strip</div>
        </RouteFocus>
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText(/7 Pine St/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Finish closeout · 8 Pine St/ }));
    expect(review).toHaveBeenLastCalledWith(owed);
    expect(screen.queryByText('Up next')).toBeNull();
    expect(screen.queryByText(/73 Lake St/)).toBeNull();
    expect(screen.getByText('Day strip')).toBeInTheDocument();
  });

  it('keeps the calendar visible for stale schedules and skips a different technician’s next stop', () => {
    const other = { ...BASE_STOP, id: 'other', status: 'confirmed', technicianId: 'other', windowStart: '11:00' };
    const view = render(<RouteFocus {...BASE_PROPS} services={[BASE_STOP, other]}>Day strip</RouteFocus>);
    expect(screen.queryByText('Up next')).not.toBeInTheDocument();
    view.rerender(<RouteFocus {...BASE_PROPS} offlineSnapshotAt="2026-12-01">Day strip</RouteFocus>);
    expect(screen.getByText('Day strip')).toBeInTheDocument();
    expect(screen.queryByTestId('route-focus')).not.toBeInTheDocument();
  });
});

it('offers only Today while the phone schedule loads', () => {
  const onToday = vi.fn();
  render(<PendingDayControls date={TODAY} onToday={onToday} />);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Go to today' }));
  expect(onToday).toHaveBeenCalledOnce();
});

describe('phone Schedule reply shortcut', () => {
  function schedule({ unread, needsReply, openUnread = unread, ...props }) {
    const replies = needsReply == null ? null : { total: needsReply, unread: openUnread };
    return (
      <MemoryRouter>
        <Routes>
          <Route element={<Outlet context={{ needsReplyConversations: replies }} />}>
            <Route index element={<RouteFocus {...BASE_PROPS} verifiedRole="admin" unread={unread} {...props}><div>Day controls</div></RouteFocus>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
  }

  it.each([
    { needsReply: 6, unread: 2 },
    { needsReply: 6, unread: 0 },
    { unread: 1 },
    { verifiedRole: 'technician', unread: 1 },
    { isMobile: false, needsReply: 6 },
  ])('leaves conversations in Messages for %o', (counts) => {
    rtlRender(schedule(counts));
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('Needs attention')).toBeNull();
    expect(screen.getByText('Day controls')).toBeVisible();
  });
});

describe('RouteFocus photos', () => {
  const card = (stop) => rtlRender(<MemoryRouter><RouteFocus {...BASE_PROPS} services={[stop]} focus={selectRouteFocus({ viewMode: 'day', activeTab: 'board', date: TODAY, dataDate: TODAY, verifiedRole: 'technician', isMobile: true, services: [stop] })} verifiedRole="technician"><div /></RouteFocus></MemoryRouter>);

  it('opens the stop photos from the on-site stop, and only there', () => {
    card(BASE_STOP);
    fireEvent.click(screen.getByRole('button', { name: 'Photos' }));
    expect(screen.getByRole('dialog', { name: `Photos ${BASE_STOP.id}` })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close photos' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    cleanup();
    card({ ...BASE_STOP, status: 'confirmed' });
    expect(screen.queryByRole('button', { name: 'Photos' })).toBeNull();
  });
});
