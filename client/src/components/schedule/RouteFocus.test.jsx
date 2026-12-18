// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { etDateString, addETDays } from '../../lib/timezone';
import RouteFocus, { selectRouteFocus } from './RouteFocus';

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
};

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
    render(<RouteFocus {...BASE_PROPS} verifiedRole="admin" services={services} />);

    expect(screen.getByTestId('route-focus')).toBeInTheDocument();
    expect(screen.getByText('1 of 3 done')).toBeInTheDocument();
    expect(screen.getByText('2 left')).toBeInTheDocument();
    expect(screen.getByText(/En route/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '5518 Tidewater Loop' })).toBeInTheDocument();
    expect(screen.getByText('Parrish · Pest + mosquito')).toBeInTheDocument();
  });

  it('shows count/summary instead of silently picking one when multiple visits are active', () => {
    const services = [
      { ...BASE_STOP, id: 'a1', customerName: 'Jordan Brooks', status: 'on_site', technicianId: 'tech-1' },
      { ...BASE_STOP, id: 'a2', customerName: 'Taylor Grant', status: 'en_route', technicianId: 'tech-2' },
    ];
    render(<RouteFocus {...BASE_PROPS} verifiedRole="admin" services={services} />);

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

  it('hides Next visit when multiple technicians have stops or any eligible stop is unassigned', () => {
    const multiTech = selectRouteFocus({
      ...BASE_PROPS,
      verifiedRole: 'admin',
      services: [
        { ...BASE_STOP, id: 's1', status: 'confirmed', technicianId: 'tech-1' },
        { ...BASE_STOP, id: 's2', status: 'confirmed', technicianId: 'tech-2' },
      ],
    });
    expect(multiTech).toBeNull();

    const unassigned = selectRouteFocus({
      ...BASE_PROPS,
      verifiedRole: 'admin',
      services: [
        { ...BASE_STOP, id: 's1', status: 'confirmed', technicianId: 'tech-1' },
        { ...BASE_STOP, id: 's2', status: 'confirmed', technicianId: null },
      ],
    });
    expect(unassigned).toBeNull();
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
    render(<RouteFocus {...BASE_PROPS} services={[stop]} />);

    expect(screen.getByTestId('schedule-access-line')).toHaveTextContent('#4812');
    expect(screen.getByTestId('schedule-access-line')).toHaveTextContent('confirm on site');
    expect(screen.getByText('Dog in backyard. Text before entering.')).toBeInTheDocument();
  });

  it('wires mobile Review visit, desktop View stop, Message (with role/phone rules), and More menu', () => {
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
    fireEvent.click(screen.getByRole('button', { name: 'Review visit' }));
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Jordan Brooks' }));
    expect(onMessage).toHaveBeenCalledWith(BASE_STOP);
    expect(onReviewVisit).toHaveBeenCalledWith(BASE_STOP);
    expect(onOpenStopMenu).toHaveBeenCalledWith(BASE_STOP);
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

describe('Phone schedule shortcuts', () => {
  it('opens only marked closeouts, links to pending replies and defers calendar work', () => {
    const closed = { ...BASE_STOP, id: 'closed', status: 'completed', address: '7 Pine St' };
    const owed = { ...closed, id: 'owed', address: '8 Pine St' };
    const next = { ...BASE_STOP, id: 'next', status: 'confirmed', windowStart: '11:00', premise: { line1: '73 Lake St', line2: 'Unit 6' } };
    const review = vi.fn();
    render(
      <MemoryRouter>
        <RouteFocus {...BASE_PROPS} services={[closed, owed, next, BASE_STOP]} unread={2}
          owesCompletion={(s) => s === owed} onReviewVisit={review}>
          <div>Day strip</div>
        </RouteFocus>
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: /2 unread conversations/ })).toHaveAttribute('href', '/admin/communications?needsResponse=true#tab=sms');
    expect(screen.queryByText(/7 Pine St/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Finish closeout · 8 Pine St/ }));
    expect(review).toHaveBeenLastCalledWith(owed);
    fireEvent.click(screen.getByRole('button', { name: /73 Lake St, Unit 6/ }));
    expect(review).toHaveBeenLastCalledWith(next);
    expect(screen.queryByText('Day strip')).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: /Calendar & search/ });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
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

it('moves one day in either direction from the phone header', () => {
  const onShiftDay = vi.fn();
  render(<MemoryRouter><RouteFocus {...BASE_PROPS} onShiftDay={onShiftDay}>Day strip</RouteFocus></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Previous day' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next day' }));
  expect(onShiftDay.mock.calls).toEqual([[-1], [1]]);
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

  it('keeps opened chats one tap from Needs reply until none remain', () => {
    const { rerender } = render(schedule({ needsReply: 5, unread: 2 }));
    const url = '/admin/communications?needsResponse=true#tab=sms';
    expect(screen.getByRole('link', { name: '5 chats need a reply 2 unread' })).toHaveAttribute('href', url);
    rerender(schedule({ needsReply: 5, unread: 0 }));
    expect(screen.getByRole('link', { name: '5 chats need a reply' })).toHaveAttribute('href', url);
    rerender(schedule({ needsReply: 1, unread: 0 }));
    expect(screen.getByRole('link', { name: '1 chat needs a reply' })).toHaveAttribute('href', url);
    rerender(schedule({ needsReply: 0, unread: 1, openUnread: 0 }));
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('Needs attention')).toBeNull();
  });

  it('keeps the existing unread shortcut without an office total and leaves other views alone', () => {
    const { rerender } = render(schedule({ unread: 1 }));
    expect(screen.getByRole('link', { name: '1 unread conversation needs a reply' })).toBeVisible();
    rerender(schedule({ verifiedRole: 'technician', unread: 1, needsReply: 5 }));
    expect(screen.getByRole('link', { name: '1 unread conversation needs a reply' })).toBeVisible();
    rerender(schedule({ verifiedRole: 'technician', unread: 0, needsReply: 5 }));
    expect(screen.queryByRole('link')).toBeNull();
    rerender(schedule({ isMobile: false, unread: 2, needsReply: 5 }));
    expect(screen.queryByRole('link')).toBeNull();
  });
});
