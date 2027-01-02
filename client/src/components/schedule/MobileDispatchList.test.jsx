// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MobileDispatchList from './MobileDispatchList';
import { etDateString } from '../../lib/timezone';
import { callViaBridge } from '../admin/CallBridgeLink';
import { callFromTechLine } from './techLineCall';

vi.mock('../admin/CallBridgeLink', async (real) => ({ ...await real(), callViaBridge: vi.fn() }));
vi.mock('./techLineCall', () => ({ callFromTechLine: vi.fn() }));

const SERVICE = {
  id: 'svc-1',
  customerName: 'Pat Sample',
  address: '1 Test Lane',
  serviceType: 'Pest Control',
  status: 'confirmed',
  windowStart: '08:00',
  windowEnd: '09:00',
};

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  global.fetch = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('MobileDispatchList technician workflow', () => {
  it('keeps every visit, two at the same door included, in time order with earlier hours and reminders', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-18T11:30:00Z'));
      const date = etDateString();
      const next = { ...SERVICE, technicianId: 'tech-1', technicianName: 'Alex Tech', scheduledDate: date,
        windowStart: '10:00', windowEnd: '11:00' };
      const later = { ...next, id: 'svc-2', customerName: 'Lee Later', windowStart: '11:00', windowEnd: '12:00' };
      const sibling = { ...next, id: 'svc-same-door', serviceType: 'Mosquito' };
      const reminder = { id: 'r1', status: 'active', reminderDate: date, reminderTime: '09:00', title: 'Restock' };
      const { container } = render(<MobileDispatchList date={date} services={[later, sibling, next]} reminders={[reminder]}
        compactDay onOpenStopMenu={vi.fn()} onCreateSlot={vi.fn()} />);
      expect([...container.querySelectorAll('[data-place-id]')].map((el) => el.dataset.placeId)).toEqual(['svc-same-door', next.id, 'svc-2']);
      const earlier = screen.getByText('Restock');
      expect(screen.getAllByText('Open')[0].compareDocumentPosition(earlier) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists one person's stops, the unassigned ones and their reminders when the day is narrowed to them", () => {
    const date = etDateString();
    const mine = { ...SERVICE, technicianId: 'tech-1', scheduledDate: date };
    const theirs = { ...mine, id: 'svc-2', technicianId: 'tech-2' };
    const note = (id, assignedToId) => ({ id, status: 'active', reminderDate: date, title: `Note ${id}`, assignedToId });
    const nobodys = { ...mine, id: 'svc-3', technicianId: null, technicianName: null };
    const { container } = render(<MobileDispatchList date={date} services={[mine, theirs, nobodys]} compactDay onlyTechId="tech-1"
      reminders={[note('a', 'tech-1'), note('b', 'tech-2')]} onOpenStopMenu={vi.fn()} />);
    expect([...container.querySelectorAll('[data-place-id]')].map((el) => el.dataset.placeId)).toEqual([mine.id, nobodys.id]);
    expect(screen.getByText(/Pest Control · Unassigned/)).toBeVisible();
    expect(screen.queryByText('Note b')).toBeNull();
  });

  it('keeps En route, rain and the technician visible today and exposes assignment for an unassigned visit', () => {
    const date = etDateString();
    const visit = { ...SERVICE, scheduledDate: date, technicianId: 'tech-1', technicianName: 'Alex Tech', rainAtStop: 65 };
    const props = { date, compactDay: true, onOpenStopMenu: vi.fn(), onEnRoute: vi.fn(),
      technicians: [{ id: 'tech-1', name: 'Alex Tech' }], onProtocol: vi.fn() };
    const { rerender } = render(<MobileDispatchList {...props} services={[visit]} />);
    expect(screen.getByText(/Pest Control · Alex Tech/)).toBeVisible();
    expect(screen.getByText('65% rain')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Tech En Route' })).toBeVisible();
    expect(screen.getByRole('button', { name: /^Brief/ })).toBeVisible();
    rerender(<MobileDispatchList {...props} services={[{ ...visit, technicianId: null, technicianName: null }]} />);
    expect(screen.getByRole('button', { name: 'Assign technician' })).toBeVisible();
    expect(screen.getByRole('button', { name: /^Brief/ })).toBeVisible();
  });

  it('Resident only is on the row on the way to a gated stop: one tap reports it and the row says so', async () => {
    const date = etDateString();
    const visit = { ...SERVICE, scheduledDate: date, technicianId: 'tech-1', technicianName: 'Alex Tech', status: 'en_route', gateGuidance: { entryGate: null, blockedGates: [], unverifiedCount: 1 } };
    const props = { date, compactDay: true, onOpenStopMenu: vi.fn(), onEdit: vi.fn(), onEnRoute: vi.fn(), onRefresh: vi.fn() };
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const { rerender } = render(<MobileDispatchList {...props} services={[{ ...visit, status: 'confirmed' }]} />);
    expect(screen.queryByRole('button', { name: 'Resident only' })).toBeNull();
    rerender(<MobileDispatchList {...props} services={[{ ...visit, gateGuidance: { entryGate: null, blockedGates: [], unverifiedCount: 0 } }]} />);
    expect(screen.queryByRole('button', { name: 'Resident only' })).toBeNull();
    rerender(<MobileDispatchList {...props} services={[visit]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Resident only' }));
    expect(await screen.findByText(/^Office notified/)).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toContain('/admin/community-gates/visits/svc-1/report');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ outcome: 'resident_only', direction: 'report' });
    // Map then points at the gate that is left.
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    expect(props.onEdit).not.toHaveBeenCalled();
  });

  it('offers technician assignment for an unassigned appointment and refreshes after success', async () => {
    const onRefresh = vi.fn();
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[SERVICE]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onRefresh={onRefresh}
      />,
    );

    const assignButton = screen.getByRole('button', { name: 'Assign technician' });
    expect(assignButton).toHaveStyle({ height: '56px' });
    fireEvent.click(assignButton);
    fireEvent.click(screen.getByRole('button', { name: 'Alex Tech' }));

    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      '/api/admin/schedule/svc-1/assign',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ technicianId: 'tech-1' }),
      }),
    ));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

describe('MobileDispatchList skipped visits', () => {
  const next = { ...SERVICE, technicianId: 'tech-1', technicianName: 'Alex Tech' };
  const skip = { ...next, id: 'svc-skip', customerName: 'Sky Skipped', status: 'skipped' };
  const places = (container) => [...container.querySelectorAll('[data-place-id]')].map((el) => el.dataset.placeId);

  it('leaves a skipped visit off the route, under one line that opens it', () => {
    const onEdit = vi.fn();
    const { container } = render(<MobileDispatchList date="2026-07-15" compactDay services={[skip, next]} onEdit={onEdit} />);
    expect(places(container)).toEqual([next.id]);
    fireEvent.click(screen.getByRole('button', { name: '1 skipped' }));
    expect(places(container)).toEqual([next.id, skip.id]);
    expect(screen.getByText('Skipped')).toBeVisible();
    fireEvent.click(screen.getByText('Sky Skipped'));
    expect(onEdit).toHaveBeenCalledWith(skip);
  });

  it("counts only the shown person's skips, and shows no line on a day without one", () => {
    const theirs = { ...skip, id: 'svc-theirs', technicianId: 'tech-2' };
    const { rerender } = render(<MobileDispatchList date="2026-07-15" compactDay onlyTechId="tech-1" services={[next, skip, theirs]} />);
    expect(screen.getByRole('button', { name: '1 skipped' })).toBeVisible();
    rerender(<MobileDispatchList date="2026-07-15" compactDay onlyTechId="tech-1" services={[next, theirs]} />);
    expect(screen.queryByText(/skipped/)).toBeNull();
  });
});

describe('MobileDispatchList day card tags', () => {
  const visit = { ...SERVICE, technicianId: 'tech-1', technicianName: 'Alex Tech', rainAtStop: 9, prepaidAmount: 100 };
  const renderCard = (service, props) => render(<MobileDispatchList date="2026-07-15" compactDay services={[service]} {...props} />);

  it('puts Prepaid on the rain line, away from the name and time', () => {
    renderCard(visit);
    expect(screen.getByText('9% rain').closest('.phone-visit-facts')).toContainElement(screen.getByText('Prepaid'));
    expect(screen.getByText('Pat Sample').parentElement).toHaveTextContent('Pat Sample8:00–9:00 AM');
  });

  it('still shows Prepaid when the stop has no rain figure', () => {
    renderCard({ ...visit, rainAtStop: null });
    expect(screen.getByText('Prepaid')).toBeVisible();
  });

  it.each([['en_route', 'En route'], ['on_site', 'On site']])('leads an %s card with its status beside the time', (status, label) => {
    renderCard({ ...visit, status });
    const tag = screen.getByText(label);
    expect(tag.parentElement).toHaveTextContent(`${label}8:00–9:00 AM`);
    expect(tag.compareDocumentPosition(screen.getByText('Pat Sample')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText('8:00–9:00 AM')).toHaveLength(1);
  });

  it('shows a finished visit\'s tags once when its folded line is opened', () => {
    renderCard({ ...visit, status: 'completed' });
    fireEvent.click(screen.getByRole('button', { name: /Pat Sample/ }));
    expect(screen.getByText('1 Test Lane')).toBeVisible();
    expect(screen.getAllByText('Done')).toHaveLength(1);
    expect(screen.getAllByText('Paid')).toHaveLength(1);
  });
});

describe('MobileDispatchList closeout-owed badge', () => {
  it('flags a completed stop that still owes its closeout, per the dispatch predicate', () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const owed = { ...SERVICE, id: 'svc-owed', status: 'completed', technicianId: 'tech-1' };
    const done = { ...SERVICE, id: 'svc-done', customerName: 'Done Customer', status: 'completed', technicianId: 'tech-1' };
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[owed, done]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        owesCompletion={(svc) => svc.id === 'svc-owed'}
      />,
    );
    expect(screen.getAllByText('Closeout owed')).toHaveLength(1);
  });

  it('shows no badge when the page passes no predicate', () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[{ ...SERVICE, status: 'completed', technicianId: 'tech-1' }]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.queryByText('Closeout owed')).not.toBeInTheDocument();
  });
});

describe('MobileDispatchList paid-report badge', () => {
  it('flags an arrived stop that a payment holds open, and no other stop', () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const invoice = { checkoutInvoiceId: 'inv-1', checkoutInvoiceTotal: 115, checkoutInvoiceStatus: 'paid', reportAfterPayHeld: true };
    const paidOnSite = { ...SERVICE, ...invoice, id: 'svc-paid', status: 'on_site', technicianId: 'tech-1' };
    // No payment holds it (an unpaid stop, or a payment made before the arrival): the server sends the hold flag false.
    const unpaidOnSite = { ...SERVICE, ...invoice, id: 'svc-unpaid', customerName: 'Unpaid Customer', status: 'on_site', checkoutInvoiceStatus: 'sent', reportAfterPayHeld: false, technicianId: 'tech-1' };
    const paidDone = { ...SERVICE, ...invoice, id: 'svc-done', customerName: 'Done Customer', status: 'completed', technicianId: 'tech-1' };
    // Gate off, or a visit whose completion sends the customer no report: the server records no hold, so the hold flag is false.
    const paidNoReport = { ...SERVICE, ...invoice, id: 'svc-no-report', customerName: 'No Report Customer', status: 'on_site', reportAfterPayHeld: false, technicianId: 'tech-1' };
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[paidOnSite, unpaidOnSite, paidDone, paidNoReport]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.getAllByText('Paid, report not sent')).toHaveLength(1);
  });

  it('keeps the badge when the office adds a bill after the payment (the row\'s newest bill is then a draft)', () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const heldWithDraft = { ...SERVICE, checkoutInvoiceId: 'inv-2', checkoutInvoiceTotal: 45, checkoutInvoiceStatus: 'draft', reportAfterPayHeld: true, id: 'svc-held', status: 'on_site', technicianId: 'tech-1' };
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[heldWithDraft]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.getAllByText('Paid, report not sent')).toHaveLength(1);
  });
});

describe('MobileDispatchList protocol opener', () => {
  it('focuses the trigger before opening the protocol panel', () => {
    let focusedAtOpen = null;
    const onProtocol = vi.fn(() => { focusedAtOpen = document.activeElement; });
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[SERVICE]}
        onProtocol={onProtocol}
      />,
    );

    const trigger = screen.getByRole('button', { name: /^Brief/ });
    fireEvent.click(trigger);

    expect(onProtocol).toHaveBeenCalledWith(SERVICE);
    expect(focusedAtOpen).toBe(trigger);
  });

  it('gives a lawn stop one Brief button and no separate Plan button (the Plan lives in the panel)', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[{ ...SERVICE, serviceType: 'Lawn Care' }]}
        onProtocol={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /^Brief/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Treatment plan' })).not.toBeInTheDocument();
  });
});

describe('MobileDispatchList tie-proximity display order', () => {
  it('shows the server displayOrder ahead of raw booking order for a same-tech tie', () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    // Booked (array) order is Far-then-Near; the
    // server-computed displayOrder says Near is actually closer to the
    // previous stop, so it must render FIRST despite being booked second.
    const bookedFirstButFarther = {
      ...SERVICE, id: 'svc-far', customerName: 'Far Customer',
      technicianId: 'tech-1', windowStart: '12:00', displayOrder: 1,
    };
    const bookedSecondButNearer = {
      ...SERVICE, id: 'svc-near', customerName: 'Near Customer',
      technicianId: 'tech-1', windowStart: '12:00', displayOrder: 0,
    };
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[bookedFirstButFarther, bookedSecondButNearer]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    const names = screen.getAllByText(/Customer$/).map((el) => el.textContent);
    expect(names).toEqual(['Near Customer', 'Far Customer']);
  });

  it('ignores displayOrder across two different technicians (falls back to windowStart)', () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    // displayOrder is a per-technician index, never comparable across techs
    // — an earlier windowStart must still win even if the OTHER tech's
    // displayOrder happens to be smaller.
    const techATenAM = {
      ...SERVICE, id: 'svc-a', customerName: 'Tech A Customer',
      technicianId: 'tech-a', windowStart: '10:00', displayOrder: 5,
    };
    const techBNoon = {
      ...SERVICE, id: 'svc-b', customerName: 'Tech B Customer',
      technicianId: 'tech-b', windowStart: '12:00', displayOrder: 0,
    };
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[techBNoon, techATenAM]}
        technicians={[{ id: 'tech-a', name: 'Tech A' }, { id: 'tech-b', name: 'Tech B' }]}
      />,
    );
    const names = screen.getAllByText(/Customer$/).map((el) => el.textContent);
    expect(names).toEqual(['Tech A Customer', 'Tech B Customer']);
  });

  it('keeps each tech proximity order when techs interleave (no comparator cycle)', () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    // Tech 1: the 12:00 stop is nearer, so it goes before the 11:30 stop.
    // Tech 2 has an 11:45 stop between them. A pairwise same-tech override
    // cycles here (12:00<11:30 by order, 11:30<11:45, 11:45<12:00 by time).
    const t1Late = {
      ...SERVICE, id: 'svc-t1-late', customerName: 'T1 Noon Customer',
      technicianId: 'tech-1', windowStart: '12:00', displayOrder: 0,
    };
    const t1Early = {
      ...SERVICE, id: 'svc-t1-early', customerName: 'T1 Half Customer',
      technicianId: 'tech-1', windowStart: '11:30', displayOrder: 1,
    };
    const t2 = {
      ...SERVICE, id: 'svc-t2', customerName: 'T2 Customer',
      technicianId: 'tech-2', windowStart: '11:45', displayOrder: 0,
    };
    const expected = ['T2 Customer', 'T1 Noon Customer', 'T1 Half Customer'];
    [[t1Early, t2, t1Late], [t2, t1Late, t1Early], [t1Late, t1Early, t2]].forEach((services) => {
      const { unmount } = render(
        <MobileDispatchList
          date="2026-07-15"
          services={services}
          technicians={[{ id: 'tech-1', name: 'Tech One' }, { id: 'tech-2', name: 'Tech Two' }]}
        />,
      );
      const names = screen.getAllByText(/Customer$/).map((el) => el.textContent);
      expect(names).toEqual(expected);
      unmount();
    });
  });

  it('keeps one tech displayOrder when another tech equal-time row sits between', () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const aFar = {
      ...SERVICE, id: 'svc-a-far', customerName: 'A Far Customer',
      technicianId: 'tech-a', windowStart: '12:00', displayOrder: 1,
    };
    const bOnly = {
      ...SERVICE, id: 'svc-b', customerName: 'B Only Customer',
      technicianId: 'tech-b', windowStart: '12:00', displayOrder: 0,
    };
    const aNear = {
      ...SERVICE, id: 'svc-a-near', customerName: 'A Near Customer',
      technicianId: 'tech-a', windowStart: '12:00', displayOrder: 0,
    };
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[aFar, bOnly, aNear]}
        technicians={[{ id: 'tech-a', name: 'Tech A' }, { id: 'tech-b', name: 'Tech B' }]}
      />,
    );
    const names = screen.getAllByText(/Customer$/).map((el) => el.textContent)
      .filter((n) => n.startsWith('A '));
    expect(names).toEqual(['A Near Customer', 'A Far Customer']);
  });

  it('keeps jobs linked at one home together: no other tech, open hour or reminder between them', () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const job = (id, windowStart, more) => ({
      ...SERVICE, id, customerName: `${id} Customer`, technicianId: 'tech-1', windowStart, windowEnd: `${Number(windowStart.slice(0, 2)) + 1}:00`, ...more,
    });
    const { container } = render(
      <MobileDispatchList
        date="2099-07-15"
        services={[
          job('Other', '11:00', { technicianId: 'tech-2', displayOrder: 0 }), job('Termite', '14:00', { displayOrder: 1, linkedBeside: 'Pest', linkedJobs: true }),
          job('Next', '12:00', { displayOrder: 2 }), job('Pest', '10:00', { displayOrder: 0, linkedJobs: true }),
        ]}
        reminders={[{ id: 'r1', kind: 'reminder', title: 'Reminder Customer', status: 'active', reminderDate: '2099-07-15', reminderTime: '10:30' }]}
        technicians={[{ id: 'tech-1', name: 'Tech One' }, { id: 'tech-2', name: 'Tech Two' }]}
        onCreateSlot={vi.fn()}
      />,
    );
    const text = container.textContent;
    const order = ['Pest Customer', 'Termite Customer', 'Reminder Customer', 'Other Customer', 'Next Customer'];
    expect([...order].sort((a, b) => text.indexOf(a) - text.indexOf(b))).toEqual(order);
    expect(text.slice(text.indexOf('Pest Customer'), text.indexOf('Termite Customer'))).not.toContain('+ Book');
  });

  it('falls back to plain windowStart order when displayOrder is absent (gate off)', () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const first = { ...SERVICE, id: 'svc-1', customerName: 'First Customer', technicianId: 'tech-1', windowStart: '08:00' };
    const second = { ...SERVICE, id: 'svc-2', customerName: 'Second Customer', technicianId: 'tech-1', windowStart: '09:00' };
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[second, first]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    const names = screen.getAllByText(/Customer$/).map((el) => el.textContent);
    expect(names).toEqual(['First Customer', 'Second Customer']);
  });
});

describe('MobileDispatchList open hours', () => {
  it('places a bookable block on each empty hour and pre-fills New appointment', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-15T10:00:00Z')); // 6:00 AM ET
    const onCreateSlot = vi.fn();
    const { container } = render(
      <MobileDispatchList
        date="2026-07-15"
        services={[SERVICE, { ...SERVICE, id: 'svc-2', windowStart: '10:00', windowEnd: '11:00' }]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onCreateSlot={onCreateSlot}
      />,
    );
    vi.useRealTimers();

    const tickerPrimary = container.querySelector('[data-ticker-primary="true"]');
    expect(within(tickerPrimary).getByText('10 open hrs')).toBeInTheDocument();
    const rows = screen.getAllByRole('button', { name: /^Book open hour/ });
    expect(rows.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Book open hour 7:00–8:00 AM',
      'Book open hour 9:00–10:00 AM',
      'Book open hour 11:00 AM–12:00 PM',
      'Book open hour 12:00–1:00 PM',
      'Book open hour 1:00–2:00 PM',
      'Book open hour 2:00–3:00 PM',
      'Book open hour 3:00–4:00 PM',
      'Book open hour 4:00–5:00 PM',
      'Book open hour 5:00–6:00 PM',
      'Book open hour 6:00–7:00 PM',
    ]);
    // The 9 AM block sits between the 8 AM and 10 AM visits.
    const nineAm = rows[1];
    const names = screen.getAllByText('Pat Sample');
    expect(names[0].compareDocumentPosition(nineAm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(nineAm.compareDocumentPosition(names[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(nineAm);
    expect(onCreateSlot).toHaveBeenCalledWith({
      date: '2026-07-15', windowStart: '09:00', windowEnd: '10:00', techId: 'tech-1',
    });
  });
});

it('offers no open hour on a day its technician is out', () => {
  const day = { date: '2030-01-09', services: [], onCreateSlot: vi.fn() };
  const { rerender } = render(<MobileDispatchList {...day} technicians={[{ id: 'tech-1', name: 'Alex Tech' }]} />);
  expect(screen.getAllByRole('button', { name: /^Book open hour/ }).length).toBeGreaterThan(0);
  rerender(<MobileDispatchList {...day} technicians={[{ id: 'tech-1', name: 'Alex Tech', outToday: true }]} />);
  expect(screen.queryByRole('button', { name: /^Book open hour/ })).toBeNull();
});

describe('MobileDispatchList open hours with two techs', () => {
  it('keeps an hour open while another tech is free, and preselects that tech', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-15T10:00:00Z')); // 6:00 AM ET
    const onCreateSlot = vi.fn();
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[{ ...SERVICE, technicianId: 'tech-a', windowStart: '09:00', windowEnd: '10:00' }]}
        technicians={[{ id: 'tech-a', name: 'A Tech' }, { id: 'tech-b', name: 'B Tech' }]}
        onCreateSlot={onCreateSlot}
      />,
    );
    vi.useRealTimers();
    const nine = screen.getByRole('button', { name: 'Book open hour 9:00–10:00 AM' });
    // Two techs work the day: the block names who is free.
    expect(nine).toHaveAttribute('title', 'Free: B Tech');
    expect(nine).toHaveTextContent('BT');
    expect(screen.getByRole('button', { name: 'Book open hour 10:00–11:00 AM' })).toHaveAttribute('title', 'Free: A Tech, B Tech');
    fireEvent.click(nine);
    expect(onCreateSlot).toHaveBeenCalledWith(expect.objectContaining({ windowStart: '09:00', techId: 'tech-b' }));
    fireEvent.click(screen.getByRole('button', { name: 'Book open hour 10:00–11:00 AM' }));
    expect(onCreateSlot).toHaveBeenLastCalledWith(expect.objectContaining({ windowStart: '10:00', techId: undefined }));
  });
});

describe('MobileDispatchList drive legs', () => {
  it('draws each drive once, above the stop it leads to, and totals the day', () => {
    const { container } = render(
      <MobileDispatchList
        date="2026-07-15"
        services={[
          { ...SERVICE, customerName: 'Sample One', firstStop: true, driveFromPrevMin: null, driveToNextMin: 14 },
          { ...SERVICE, id: 'svc-2', customerName: 'Sample Two', windowStart: '10:00', windowEnd: '11:00', driveInShown: true, drivePrevName: 'Sample One', driveFromPrevMin: 14, driveToNextMin: 61 },
          // Same physical stop as svc-2: carries the leg but does not draw it.
          { ...SERVICE, id: 'svc-2b', customerName: 'Sample Two', windowStart: '10:00', windowEnd: '11:00', driveFromPrevMin: 14, driveToNextMin: 61 },
          { ...SERVICE, id: 'svc-3', customerName: 'Sample Three', windowStart: '13:00', windowEnd: '14:00', lastStop: true, driveInShown: true, drivePrevName: 'Sample Two', driveFromPrevMin: 61, driveToNextMin: null },
          // No coordinates on the way in: no line, never "0 min".
          { ...SERVICE, id: 'svc-4', customerName: 'Sample Four', windowStart: '15:00', windowEnd: '16:00', driveInShown: false, driveFromPrevMin: null },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.getByText('14 min drive from Sample One')).toBeInTheDocument();
    expect(screen.getByText('61 min drive from Sample Two')).toBeInTheDocument();
    expect(screen.getAllByText(/min drive from/)).toHaveLength(2);
    const firstDriveLine = screen.getByText('14 min drive from Sample One').parentElement;
    expect(firstDriveLine).toHaveClass('justify-center', 'text-center', 'font-medium', 'text-14', 'text-ink-secondary');
    expect(firstDriveLine).not.toHaveClass('font-bold');
    expect(screen.queryByText(/to next|from last stop|First stop|Last stop/)).toBeNull();
    expect(screen.queryByText(/(^|\D)0 min/)).toBeNull();
    const tickerPrimary = container.querySelector('[data-ticker-primary="true"]');
    expect(within(tickerPrimary).getByText('~1h 15m driving')).toBeInTheDocument();
  });

  it('counts the day as done / left and shows rain at every stop: plain, bold from 40%, red from 50%', () => {
    const { container } = render(
      <MobileDispatchList
        date="2026-07-15"
        services={[
          { ...SERVICE, customerName: 'Sample One', status: 'completed', rainAtStop: 20 },
          { ...SERVICE, id: 'svc-2', customerName: 'Sample Two', windowStart: '10:00', windowEnd: '11:00', rainAtStop: 45 },
          { ...SERVICE, id: 'svc-3', customerName: 'Sample Three', windowStart: '13:00', windowEnd: '14:00', rainAtStop: 60 },
          { ...SERVICE, id: 'svc-4', customerName: 'Sample Four', status: 'cancelled', windowStart: '15:00', windowEnd: '16:00' },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    const tickerPrimary = container.querySelector('[data-ticker-primary="true"]');
    expect(within(tickerPrimary).getByText('1 done')).toBeInTheDocument();
    expect(within(tickerPrimary).getByText('2 left')).toBeInTheDocument();
    expect(screen.queryByText(/Today|Tomorrow|July/)).toBeNull();
    // Owner 2026-11-02: the chance shows on every stop, under 40% too, and
    // each window keeps its minutes. The done stop is folded: open it.
    fireEvent.click(screen.getByRole('button', { name: /Sample One/, expanded: false }));
    const low = screen.getByText('· 20% rain', { exact: false });
    expect(low).not.toHaveClass('font-bold');
    expect(low.parentElement).toHaveTextContent(/^8:00–9:00 AM · 20% rain$/);
    expect(screen.getByText('· 45% rain', { exact: false })).toHaveClass('font-bold');
    expect(screen.getByText('· 45% rain', { exact: false })).not.toHaveClass('text-alert-fg');
    expect(screen.getByText('· 60% rain', { exact: false })).toHaveClass('text-alert-fg');
    expect(screen.getByText('1:00–2:00 PM', { exact: false })).toBeInTheDocument();
    // Owner 2026-12-20: a drifting cloud from 40%, a raining cloud from 50%,
    // and no cloud below 40%. The figure itself stays on every stop.
    expect(low.parentElement.querySelector('.rain-cloud')).toBeNull();
    // Each cloud sits inside its figure, so it shares the figure's colour and
    // the white chip the highlighted next visit puts behind a red figure.
    expect(screen.getByText('· 60% rain', { exact: false }).querySelector('.rain-cloud--coming')).not.toBeNull();
    expect(screen.getByText('· 45% rain', { exact: false }).querySelector('.rain-cloud--forecast')).not.toBeNull();
    const forecast = screen.getByRole('img', { name: 'Rain in the forecast' });
    expect(forecast).toHaveClass('rain-cloud--forecast');
    expect(forecast.querySelectorAll('.rain-cloud__drop')).toHaveLength(0);
    const coming = screen.getByRole('img', { name: 'Rain coming' });
    expect(coming).toHaveClass('rain-cloud--coming');
    expect(coming.querySelectorAll('.rain-cloud__drop')).toHaveLength(3);
  });

  it('hides the day total when a leg could not be measured', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[
          { ...SERVICE, customerName: 'Sample One', firstStop: true },
          { ...SERVICE, id: 'svc-2', customerName: 'Sample Two', windowStart: '10:00', windowEnd: '11:00', driveInShown: true, drivePrevName: 'Sample One', driveFromPrevMin: 14 },
          { ...SERVICE, id: 'svc-3', customerName: 'Sample Three', windowStart: '13:00', windowEnd: '14:00', driveLegUnknown: true, driveFromPrevMin: null },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.getByText('14 min drive from Sample One')).toBeInTheDocument();
    expect(screen.queryByText(/driving/)).toBeNull();
  });

  it('says how far past the window a late drive lands', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[
          { ...SERVICE, id: 'svc-late', customerName: 'Sample Late', windowStart: '16:00', windowEnd: '17:00', driveInShown: true, drivePrevName: 'Sample One', driveFromPrevMin: 23, driveLateMin: 156, driveLateWindowStart: '16:00', driveLateWindowEnd: '18:00' },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    const line = screen.getByText('2h 36m past 6:00 PM').closest('[data-drive-late]');
    // The card above is not Sample One, so the line says where the drive starts.
    expect(line).toHaveTextContent('2h 36m past 6:00 PM23 min drive from Sample One, about 8:36 PM');
    expect(line.innerHTML).not.toMatch(/alert/);
    // A 2-hour window against 2h 36m past it: 3 of 8 segments.
    expect(line.querySelectorAll('[data-segment="filled"]')).toHaveLength(3);
    expect(line.querySelectorAll('[data-segment="past"]')).toHaveLength(5);
  });

  it('keeps the plain centered line on time, and leaves the name of the card just above off a late one', () => {
    render(
      <MobileDispatchList
        compactDay
        date="2026-07-15"
        services={[
          { ...SERVICE, customerName: 'Sample One', firstStop: true },
          { ...SERVICE, id: 'svc-2', customerName: 'Sample Two', windowStart: '10:00', windowEnd: '11:00', driveInShown: true, drivePrevName: 'Sample One', driveFromPrevMin: 15 },
          { ...SERVICE, id: 'svc-3', customerName: 'Sample Three', windowStart: '11:00', windowEnd: '12:00', driveInShown: true, drivePrevName: 'Sample Two', driveFromPrevMin: 23, driveLateMin: 15, driveLateWindowStart: '11:00', driveLateWindowEnd: '13:00' },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    const normalLine = screen.getByText('15 min drive from Sample One').parentElement;
    expect(normalLine).toHaveClass('phone-drive-line', 'justify-center', 'text-center', 'font-medium', 'text-14', 'text-ink-secondary');
    expect(normalLine).toHaveAttribute('data-drive-line', 'true');
    expect(normalLine).not.toHaveAttribute('data-drive-late');
    expect(normalLine).not.toHaveClass('bg-zinc-50');
    expect(screen.getByText('15 min past 1:00 PM').closest('[data-drive-late]')).toHaveTextContent(/^15 min past 1:00 PM23 min drive, about 1:15 PM$/);
  });

  it("names the window the server measured, not the card's own, and never guesses one", () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[
          // A split visit: the 13:00 member misses, the line sits on the 09:00 card.
          { ...SERVICE, id: 'svc-split', customerName: 'Sample Split', windowStart: '09:00', windowEnd: '10:00', driveInShown: true, drivePrevName: 'Sample One', driveFromPrevMin: 45, driveLateMin: 15, driveLateWindowStart: '13:00', driveLateWindowEnd: '15:00' },
          // No window in the payload: no clock times invented.
          { ...SERVICE, id: 'svc-bare', customerName: 'Sample Bare', windowStart: '16:00', windowEnd: '17:00', driveInShown: true, drivePrevName: 'Sample Split', driveFromPrevMin: 20, driveLateMin: 60 },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.getByText('15 min past 3:00 PM')).toBeInTheDocument();
    expect(screen.getByText('1h past the arrival window')).toBeInTheDocument();
  });

  it('stays late on a completed first card whose stop is still at risk', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[
          { ...SERVICE, id: 'svc-done', status: 'completed', customerName: 'Sample Done', windowStart: '09:00', windowEnd: '10:00', driveInShown: true, drivePrevName: 'Sample One', driveFromPrevMin: 45, driveLateMin: 15, driveLateServiceIds: ['svc-open'] },
          { ...SERVICE, id: 'svc-open', status: 'confirmed', customerName: 'Sample Open', windowStart: '10:00', windowEnd: '11:00' },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.getByText(/15 min past/)).toBeInTheDocument();
  });

  it('stays late while another at-risk visit at the stop is not on the way', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[
          { ...SERVICE, id: 'svc-first', status: 'en_route', customerName: 'Sample First', windowStart: '09:00', windowEnd: '10:00', driveInShown: true, drivePrevName: 'Sample One', driveFromPrevMin: 45, driveLateMin: 15, driveLateServiceIds: ['svc-first', 'svc-later'] },
          { ...SERVICE, id: 'svc-later', status: 'confirmed', customerName: 'Sample Later', windowStart: '10:00', windowEnd: '11:00' },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.getByText(/15 min past/)).toBeInTheDocument();
  });

  it('stops reading late once the stop is en route', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[
          { ...SERVICE, id: 'svc-late', status: 'en_route', customerName: 'Sample Late', windowStart: '12:30', windowEnd: '13:00', driveInShown: true, drivePrevName: 'Sample One', driveFromPrevMin: 45, driveLateMin: 15 },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.getByText('45 min drive from Sample One').closest('[data-drive-line]')).not.toHaveAttribute('data-drive-late');
    expect(screen.queryByText(/past/)).toBeNull();
  });
});

describe('MobileDispatchList late line Text', () => {
  const today = etDateString();
  const LATE = { ...SERVICE, id: 'svc-late', customerId: 'c-late', customerName: 'Sample Late', customerPhone: '+19415550102',
    windowStart: '15:00', windowEnd: '16:00', driveInShown: true, drivePrevName: 'Pat Sample', driveFromPrevMin: 16,
    driveLateMin: 248, driveLateWindowStart: '15:00', driveLateWindowEnd: '17:00' };
  const ON_TIME = { ...SERVICE, customerId: 'c-1', customerPhone: '+19415550101' };
  const show = (services, props) => render(
    <MobileDispatchList compactDay date={today} services={services} technicians={[]}
      onMessage={vi.fn()} onMessageLate={vi.fn()} {...props} />,
  );
  const lateButton = () => screen.queryByRole('button', { name: 'Text customer about running late' });

  it('texts the late customer below the line, whose own card drops its Text; the on-time card keeps it', () => {
    const onMessageLate = vi.fn();
    show([ON_TIME, LATE], { onMessageLate });
    fireEvent.click(lateButton());
    expect(onMessageLate).toHaveBeenCalledWith(LATE, LATE);
    expect(screen.getByRole('button', { name: 'Text Pat Sample' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Text Sample Late' })).toBeNull();
  });

  it('texts the visit still at risk, not a finished one on the same card', () => {
    const onMessageLate = vi.fn();
    const done = { ...LATE, id: 'svc-done', customerId: 'c-done', customerPhone: '+19415550103', status: 'completed', driveLateServiceIds: ['svc-open'] };
    const open = { ...ON_TIME, id: 'svc-open', windowStart: '16:00', windowEnd: '17:00' };
    show([done, open], { onMessageLate });
    fireEvent.click(lateButton());
    expect(onMessageLate).toHaveBeenCalledWith(open, done);
  });

  it.each([
    ['two customers are late at one stop', [{ ...LATE, driveLateServiceIds: ['svc-late', 'svc-1'] }, ON_TIME], {}],
    ['the day is not today', [LATE], { date: '2026-07-15' }],
  ])('offers no late text when %s, and the card keeps its Text', (_why, services, props) => {
    show(services, props);
    expect(screen.getByText('4h 8m past 5:00 PM')).toBeInTheDocument();
    expect(lateButton()).toBeNull();
    expect(screen.getByRole('button', { name: 'Text Sample Late' })).toBeInTheDocument();
  });

  it('offers no late text to a customer with no phone', () => {
    show([{ ...LATE, customerPhone: '' }]);
    expect(lateButton()).toBeNull();
  });
});

describe('MobileDispatchList open hours with a windowless visit', () => {
  it('keeps the hourly timeline ahead of a visit with no time', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-15T10:00:00Z')); // 6:00 AM ET
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[{ ...SERVICE, id: 'svc-anytime', customerName: 'Anytime Customer', windowStart: null, windowEnd: null }]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onCreateSlot={vi.fn()}
      />,
    );
    vi.useRealTimers();
    const rows = screen.getAllByRole('button', { name: /^Book open hour/ });
    const anytime = screen.getByText('Anytime Customer');
    expect(rows[rows.length - 1].compareDocumentPosition(anytime) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('MobileDispatchList card button labels', () => {
  it('puts a word under each card button', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[{ ...SERVICE, technicianId: 'tech-1', technicianName: 'Alex Tech' }]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onProtocol={vi.fn()}
        onEnRoute={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Technician: Alex Tech' })).toHaveTextContent(/^Tech$/);
    expect(screen.getByRole('button', { name: /^Brief/ })).toHaveTextContent('Brief');
    expect(screen.getByRole('button', { name: 'Tech En Route' })).toHaveTextContent('En route');
    expect(screen.getByRole('link', { name: 'Open 1 Test Lane in Google Maps' })).toHaveTextContent('Map');
  });

  it('labels the tech button Assign when no tech is set', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[SERVICE]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Assign technician' })).toHaveTextContent('Assign');
  });
});

describe('MobileDispatchList completed visits', () => {
  it('folds a done visit to one line and opens the full stop on tap', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[{ ...SERVICE, status: 'completed', customerName: 'Sample Done', address: '1 Sample Way' }]}
        technicians={[]}
      />,
    );
    expect(screen.queryByText('1 Sample Way')).toBeNull();
    expect(screen.queryByRole('link', { name: /map/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Sample Done/, expanded: false }));
    expect(screen.getByText('1 Sample Way')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Sample Done/, expanded: true }));
    expect(screen.queryByText('1 Sample Way')).toBeNull();
  });

  it('opens the stop menu on a long-press of a folded done visit, without unfolding it', () => {
    vi.useFakeTimers();
    try {
      const onOpenStopMenu = vi.fn();
      const service = { ...SERVICE, status: 'completed', customerName: 'Sample Done', address: '1 Sample Way' };
      render(<MobileDispatchList date="2026-07-15" services={[service]} technicians={[]} onOpenStopMenu={onOpenStopMenu} />);
      const line = screen.getByRole('button', { name: /Sample Done/, expanded: false });
      fireEvent.pointerDown(line, { clientX: 10, clientY: 10 });
      act(() => { vi.advanceTimersByTime(500); });
      fireEvent.pointerUp(line);
      fireEvent.click(line);
      expect(onOpenStopMenu).toHaveBeenCalledWith(service);
      expect(screen.queryByText('1 Sample Way')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a done visit that owes its closeout at full size', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[{ ...SERVICE, status: 'completed', customerName: 'Sample Owed', address: '2 Sample Way' }]}
        technicians={[]}
        owesCompletion={() => true}
      />,
    );
    expect(screen.getByText('2 Sample Way')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Sample Owed/, expanded: false })).toBeNull();
  });

  it('drops the red at once when the last at-risk visit at the stop is completed', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[
          { ...SERVICE, id: 'svc-first', status: 'completed', customerName: 'Sample First', driveInShown: true, drivePrevName: 'Sample One', driveFromPrevMin: 45, driveLateMin: 15, driveLateServiceIds: ['svc-later'] },
          { ...SERVICE, id: 'svc-later', status: 'completed', customerName: 'Sample Later', windowStart: '10:00', windowEnd: '11:00' },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.queryByText(/ past the /)).toBeNull();
    expect(screen.queryByText(/45 min drive/)).toBeNull();
  });

  it('greys a finished visit, tags it Done and hides the drive into it', () => {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[
          { ...SERVICE, id: 'svc-done', status: 'completed', customerName: 'Sample Done', driveInShown: true, drivePrevName: 'Sample One', driveFromPrevMin: 20 },
          { ...SERVICE, id: 'svc-next', customerName: 'Sample Next', windowStart: '10:00', windowEnd: '11:00', driveInShown: true, drivePrevName: 'Sample Done', driveFromPrevMin: 12 },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.getByText('Sample Done').className).toContain('text-ink-tertiary');
    expect(screen.getByText('Sample Next').className).toContain('text-zinc-900');
    expect(screen.getAllByText('Done')).toHaveLength(1);
    expect(screen.getByText('Done').className).toContain('text-14');
    expect(screen.queryByText('20 min drive from Sample One')).toBeNull();
    expect(screen.getByText('12 min drive from Sample Done')).toBeInTheDocument();
  });
});

// Schedule access codes (owner ruling 2026-10-26).
describe('MobileDispatchList gate codes', () => {
  it("shows the stop's codes in the row, and a tap on the line opens the stop", () => {
    const onEdit = vi.fn();
    const service = { ...SERVICE, propertyAlerts: [{ type: 'gate', text: 'Gate: #4821 (neighborhood)' }] };
    render(<MobileDispatchList date="2026-07-15" services={[service]} technicians={[]} onEdit={onEdit} />);
    const line = screen.getByTestId('schedule-access-line');
    expect(line.textContent).toContain('#4821');
    fireEvent.click(line);
    expect(onEdit).toHaveBeenCalledWith(service);
  });
});

describe('MobileDispatchList booked window display (no guessed planned arrival times)', () => {
  it('shows only the booked window even when plannedArrivalMin is present', () => {
    const earlyBoraCare = {
      ...SERVICE,
      id: 'svc-early-1',
      customerName: 'Early Stop',
      windowStart: '07:00',
      windowEnd: '10:00',
      plannedArrivalMin: 7 * 60 + 54,
    };
    const sharedSecond = {
      ...SERVICE,
      id: 'svc-shared-2',
      customerName: 'Second Stop',
      windowStart: '09:00',
      windowEnd: '10:00',
      plannedArrivalMin: 9 * 60 + 50,
    };
    const plainDone = {
      ...SERVICE,
      id: 'svc-done',
      customerName: 'Done Stop',
      status: 'completed',
      windowStart: '08:00',
      windowEnd: '09:00',
      plannedArrivalMin: null,
    };
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[earlyBoraCare, plainDone, sharedSecond]}
        technicians={[]}
      />,
    );
    expect(screen.getByText('7:00–10:00 AM')).toBeInTheDocument();
    // The done stop is folded to one line that carries its start time.
    expect(screen.getByText('8:00 AM')).toBeInTheDocument();
    expect(screen.getByText('9:00–10:00 AM')).toBeInTheDocument();
    expect(screen.queryByText(/~7:54 AM/)).not.toBeInTheDocument();
    expect(screen.queryByText(/~9:50 AM/)).not.toBeInTheDocument();
  });
});

describe('MobileDispatchList 1-tap Text jump and anti-slop styling', () => {
  it('shows a 56px plain-text Text button when phone and handler exist and avoids opening stop details on tap', () => {
    const onMessage = vi.fn();
    const onEdit = vi.fn();
    const svc = {
      ...SERVICE,
      customerId: '11111111-1111-4111-8111-111111111111',
      customerPhone: '(941) 555-0100',
    };
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[svc]}
        technicians={[]}
        onEdit={onEdit}
        onMessage={onMessage}
      />,
    );
    const btn = screen.getByRole('button', { name: 'Text Pat Sample' });
    expect(btn).toHaveStyle({ height: '56px' });
    expect(btn.querySelector('svg')).toBeNull();
    expect(btn.className).not.toContain('rounded-full');
    fireEvent.click(btn);
    expect(onMessage).toHaveBeenCalledWith(svc);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('omits Text when phone is missing or a technician stop lacks customerId', () => {
    const onMessage = vi.fn();
    render(
      <MobileDispatchList
        date="2026-07-15"
        canAssign={false}
        services={[
          { ...SERVICE, id: 'no-phone', customerName: 'No Phone' },
          { ...SERVICE, id: 'no-cid', customerName: 'No CustomerId', customerPhone: '941-555-0101' },
        ]}
        technicians={[]}
        onMessage={onMessage}
      />,
    );
    expect(screen.queryByRole('button', { name: /^Text/ })).not.toBeInTheDocument();
  });
});

describe('MobileDispatchList stop menu entry (owner 2026-12-03)', () => {
  const card = () => screen.getByRole('button', { name: /1 Test Lane/ });

  function renderDay(props = {}) {
    const onEdit = vi.fn();
    const onOpenStopMenu = vi.fn();
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[SERVICE]}
        onEdit={onEdit}
        onOpenStopMenu={onOpenStopMenu}
        {...props}
      />,
    );
    return { onEdit, onOpenStopMenu };
  }

  // jsdom has no PointerEvent, so pointer moves would carry no coordinates: a MouseEvent stands in.
  beforeEach(() => {
    window.PointerEvent = class PointerEvent extends MouseEvent {};
  });
  afterEach(() => {
    vi.useRealTimers();
    delete window.PointerEvent;
  });

  it('More, the last button in the row, opens the menu for that stop without opening the visit', () => {
    const { onEdit, onOpenStopMenu } = renderDay();
    const more = screen.getByRole('button', { name: 'More actions for Pat Sample' });
    expect(more).toHaveAttribute('aria-haspopup', 'dialog');
    expect(more).toHaveTextContent(/^More$/);
    expect(more.parentElement.firstElementChild).toHaveTextContent('Map');
    expect(more.parentElement.lastElementChild).toBe(more);
    fireEvent.click(more);
    expect(onOpenStopMenu).toHaveBeenCalledWith(SERVICE);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('shows no More when the page offers no stop menu', () => {
    renderDay({ onOpenStopMenu: undefined });
    expect(screen.queryByRole('button', { name: /More actions/ })).not.toBeInTheDocument();
  });

  it('a 500 ms long-press opens the menu, and its release does not open the visit', () => {
    vi.useFakeTimers();
    const { onEdit, onOpenStopMenu } = renderDay();
    fireEvent.pointerDown(card(), { clientX: 20, clientY: 20 });
    act(() => { vi.advanceTimersByTime(499); });
    expect(onOpenStopMenu).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(onOpenStopMenu).toHaveBeenCalledWith(SERVICE);
    fireEvent.pointerUp(card());
    fireEvent.click(card());
    expect(onEdit).not.toHaveBeenCalled();
    // A plain tap afterwards still opens the visit.
    fireEvent.pointerDown(card(), { clientX: 20, clientY: 20 });
    fireEvent.pointerUp(card());
    fireEvent.click(card());
    expect(onEdit).toHaveBeenCalledWith(SERVICE);
  });

  it('a press that moves 10 px, or a scroll, never opens the menu', () => {
    vi.useFakeTimers();
    const { onOpenStopMenu } = renderDay();
    fireEvent.pointerDown(card(), { clientX: 20, clientY: 20 });
    fireEvent.pointerMove(card(), { clientX: 20, clientY: 31 });
    act(() => { vi.advanceTimersByTime(600); });

    fireEvent.pointerDown(card(), { clientX: 20, clientY: 20 });
    fireEvent.scroll(window);
    act(() => { vi.advanceTimersByTime(600); });
    expect(onOpenStopMenu).not.toHaveBeenCalled();

    // A small wobble is still a long-press.
    fireEvent.pointerDown(card(), { clientX: 20, clientY: 20 });
    fireEvent.pointerMove(card(), { clientX: 24, clientY: 23 });
    act(() => { vi.advanceTimersByTime(500); });
    expect(onOpenStopMenu).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ['available appointment', {}, true],
  ['technician', { canAssign: false }, false],
  ['offline snapshot', { offlineSnapshotAt: '2026-07-14' }, false],
  ['previous day while switching', { dayReady: false }, false],
  ['finished appointment', { services: [{ ...SERVICE, status: 'completed' }] }, false],
])('offers the move sheet only for an eligible visit (%s)', (_, overrides, visible) => {
  const move = vi.fn();
  render(<MobileDispatchList date="2026-07-15" services={[SERVICE]}
    canAssign onReschedule={move} {...overrides} />);
  const button = screen.queryByRole('button', { name: 'Reschedule Pat Sample' });
  if (!visible) return expect(button).toBeNull();
  fireEvent.click(button);
  expect(move).toHaveBeenCalledExactlyOnceWith(SERVICE);
  expect(fetch).not.toHaveBeenCalled();
});

it('renders word buttons in the owner’s order and uniform weight in route totals', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-15T14:00:00Z'));
  try {
    const svc = {
      ...SERVICE,
      scheduledDate: '2026-07-15',
      technicianId: 'tech-1',
      technicianName: 'Alex',
      customerId: 'cust-1',
      customerPhone: '941-555-0101',
      status: 'confirmed',
    };
    const { container } = render(
      <MobileDispatchList
        date="2026-07-15"
        compactDay
        services={[svc]}
        canAssign
        onEdit={vi.fn()}
        onReschedule={vi.fn()}
        onBlockTime={vi.fn()}
        onEnRoute={vi.fn()}
        onProtocol={vi.fn()}
        onMessage={vi.fn()}
        onOpenStopMenu={vi.fn()}
      />,
    );
    const header = container.querySelector('header.schedule-status-header');
    expect(header).not.toBeNull();
    expect(header.querySelector('strong')).toBeNull();
    expect(header.querySelector('[data-status-ticker="true"]')).not.toBeNull();
    const tickerItems = header.querySelectorAll('[data-ticker-primary="true"] .schedule-status-item');
    expect(tickerItems.length).toBeGreaterThanOrEqual(2);
    tickerItems.forEach((item) => expect(item.querySelector('svg')).not.toBeNull());
    // One sliding row of plain words; the first ones show before a slide.
    const actionsRow = container.querySelector('.phone-stop-actions');
    expect(actionsRow.querySelector('svg')).toBeNull();
    expect([...actionsRow.children].map((el) => el.textContent)).toEqual(['Map', 'En route', 'Move', 'Block', 'Call', 'Text', 'Brief', 'More']);
  } finally {
    vi.useRealTimers();
  }
});

describe('MobileDispatchList Call and Block', () => {
  const stop = { ...SERVICE, customerId: 'cust-1', customerPhone: '941-555-0101' };
  const show = (props) => render(<MobileDispatchList date="2026-07-15" services={[stop]} {...props} />);

  it('the office calls through the Waves line, a technician through their own Waves number', () => {
    show({ canAssign: true });
    fireEvent.click(screen.getByRole('button', { name: 'Call Pat Sample' }));
    expect(callViaBridge).toHaveBeenCalledExactlyOnceWith('941-555-0101', 'Pat Sample', undefined, 'cust-1');
    expect(callFromTechLine).not.toHaveBeenCalled();
    cleanup();
    show({ canAssign: false });
    fireEvent.click(screen.getByRole('button', { name: 'Call Pat Sample' }));
    expect(callFromTechLine).toHaveBeenCalledExactlyOnceWith(stop, '941-555-0101', 'Pat Sample');
    expect(callViaBridge).toHaveBeenCalledTimes(1);
    // Never the phone's own dialer, which would show the technician's cell.
    expect(screen.queryByRole('link', { name: /Call/ })).toBeNull();
  });

  it('has no Call without a phone number', () => {
    show({ services: [SERVICE] });
    expect(screen.queryByRole('button', { name: /^Call/ })).toBeNull();
  });

  it.each([['confirmed', true], ['on_site', true], ['completed', false], ['cancelled', false]])('offers Block on a stop that is %s: %s', (status, offered) => {
    const onBlockTime = vi.fn();
    const visit = { ...stop, status };
    show({ services: [visit], onBlockTime, owesCompletion: () => true });
    const block = screen.queryByRole('button', { name: 'Block time near Pat Sample' });
    if (!offered) return expect(block).toBeNull();
    fireEvent.click(block);
    expect(onBlockTime).toHaveBeenCalledExactlyOnceWith(visit);
    // The window it opens gives the focus back to what had it.
    expect(document.activeElement).toBe(block);
  });
});

it('puts Map and En route first in a single slider row on non-compact mobile stops too', () => {
  const svc = {
    ...SERVICE,
    customerId: 'cust-1',
    customerPhone: '941-555-0101',
    status: 'confirmed',
  };
  const { container } = render(
    <MobileDispatchList
      date="2026-07-15"
      services={[svc]}
      technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      canAssign
      onEdit={vi.fn()}
      onReschedule={vi.fn()}
      onEnRoute={vi.fn()}
      onProtocol={vi.fn()}
      onMessage={vi.fn()}
      onOpenStopMenu={vi.fn()}
    />,
  );
  const slider = container.querySelector('.u-mobile-slider');
  expect(slider).not.toBeNull();
  const children = Array.from(slider.children);
  expect(children[0]).toHaveAttribute('aria-label', 'Open 1 Test Lane in Google Maps');
  expect(children[1]).toHaveAttribute('aria-label', 'Tech En Route');
  expect(children[children.length - 1]).toHaveAttribute('aria-label', 'More actions for Pat Sample');
});

it('clamps and flips the portaled reminder technician menu inside a 390x600 phone viewport and dismisses on scroll', () => {
  const origWidth = window.innerWidth;
  const origHeight = window.innerHeight;
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
  try {
    const reminder = {
      id: 'rem-1',
      status: 'active',
      reminderDate: '2026-07-15',
      reminderTime: '09:00',
      title: 'Drop off signs',
      address: '100 Main St',
      assignedToId: 'tech-1',
      assignedToName: 'Adam',
    };
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[]}
        reminders={[reminder]}
        technicians={[{ id: 'tech-1', name: 'Adam' }, { id: 'tech-2', name: 'Matt Second Tech' }]}
        canAssign
        onReminderStatusChange={vi.fn()}
        onReassignReminder={vi.fn()}
      />,
    );
    const techBtn = screen.getByRole('button', { name: 'Technician: Adam' });
    techBtn.parentElement.getBoundingClientRect = () => ({ left: 260, right: 344, top: 520, bottom: 576, width: 84, height: 56 });
    fireEvent.click(techBtn);
    const menu = screen.getByRole('menu');
    expect(menu.style.position).toBe('fixed');
    expect(menu.style.right).toBe('46px');
    expect(menu.style.bottom).toBe('84px');
    expect(parseFloat(menu.style.maxWidth)).toBeLessThanOrEqual(336);
    expect(parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(240);
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Adam' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(techBtn);

    fireEvent.click(techBtn);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    // Tapping the trigger again must toggle closed (not close on pointerdown and immediately reopen on click).
    fireEvent.pointerDown(techBtn);
    fireEvent.click(techBtn);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(techBtn);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.scroll(window);
    expect(screen.queryByRole('menu')).toBeNull();
  } finally {
    Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: origHeight, configurable: true });
  }
});

it('clamps the stop technician picker horizontally when opened near the right edge of a phone', () => {
  const origWidth = window.innerWidth;
  const origHeight = window.innerHeight;
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
  try {
    render(
      <MobileDispatchList
        date="2026-07-15"
        services={[SERVICE]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        canAssign
      />,
    );
    const assignBtn = screen.getByRole('button', { name: 'Assign technician' });
    assignBtn.parentElement.getBoundingClientRect = () => ({ left: 290, right: 374, top: 200, bottom: 256, width: 84, height: 56 });
    fireEvent.click(assignBtn);
    const unassign = screen.getByRole('button', { name: 'Unassign' });
    const techOption = screen.getByRole('button', { name: 'Alex Tech' });
    const picker = unassign.parentElement;
    expect(picker.style.position).toBe('fixed');
    expect(picker.style.right).toBe('16px');
    expect(picker.style.left).toBe('');
    expect(parseFloat(picker.style.maxWidth)).toBeLessThanOrEqual(366);
    expect(document.activeElement).toBe(techOption);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Unassign' })).toBeNull();
    expect(document.activeElement).toBe(assignBtn);
  } finally {
    Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: origHeight, configurable: true });
  }
});

it('keeps keyboard focus on the selected technician option across parent rerenders while the picker is open', () => {
  const assigned = { ...SERVICE, technicianId: 'tech-1', technicianName: 'Alex Tech' };
  const technicians = [{ id: 'tech-1', name: 'Alex Tech' }, { id: 'tech-2', name: 'Bailey Tech' }];
  const { rerender } = render(
    <MobileDispatchList
      date="2026-07-15"
      services={[assigned]}
      technicians={technicians}
      canAssign
    />,
  );
  const techBtn = screen.getByRole('button', { name: 'Technician: Alex Tech' });
  fireEvent.click(techBtn);
  const unassign = screen.getByRole('button', { name: 'Unassign' });
  const bailey = screen.getByRole('button', { name: 'Bailey Tech' });
  expect(document.activeElement).toBe(unassign);

  bailey.focus();
  expect(document.activeElement).toBe(bailey);

  // Parent rerender with a new services reference must not reset focus back to Unassign.
  rerender(
    <MobileDispatchList
      date="2026-07-15"
      services={[{ ...assigned, notes: 'Readiness refreshed' }]}
      technicians={technicians}
      canAssign
    />,
  );
  expect(document.activeElement).toBe(bailey);
});

it('locks the last copy of a day until the server answers, the press-and-hold menu included', async () => {
  const onEdit = vi.fn();
  const onOpenStopMenu = vi.fn();
  const list = (held) => <MobileDispatchList date="2026-12-24" held={held} dayReady={!held} services={[SERVICE]} onEdit={onEdit} onOpenStopMenu={onOpenStopMenu} />;
  const press = async () => {
    vi.useFakeTimers();
    fireEvent.pointerDown(screen.getByText('Pat Sample'), { button: 0, isPrimary: true, pointerType: 'touch' });
    await act(async () => vi.advanceTimersByTime(600));
    vi.useRealTimers();
  };
  const { rerender } = render(list(true));
  expect(screen.getByText('Pat Sample').closest('fieldset')).toBeDisabled();
  fireEvent.click(screen.getByText('Pat Sample'));
  await press();
  expect(onEdit).not.toHaveBeenCalled();
  expect(onOpenStopMenu).not.toHaveBeenCalled();
  rerender(list(false));
  fireEvent.click(screen.getByText('Pat Sample'));
  expect(onEdit).toHaveBeenCalledTimes(1);
  await press();
  expect(onOpenStopMenu).toHaveBeenCalledTimes(1);
});

it('shows a technician no weather and totals strip above the stops', () => {
  const day = (dayPlan) => render(<MobileDispatchList date="2026-07-15" compactDay services={[]} technicians={[]} dayPlan={dayPlan} />);
  expect(day(undefined).container.querySelector('[data-status-ticker]')).not.toBeNull();
  cleanup();
  expect(day({ strip: false }).container.querySelector('[data-status-ticker]')).toBeNull();
});
