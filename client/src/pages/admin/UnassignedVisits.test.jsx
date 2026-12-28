// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HeldVisitsStrip from './HeldVisitsStrip';
import { useUnassignedVisits } from './UnassignedVisits';
import { showScheduleSaveNotice } from '../../components/schedule/ScheduleSaveNotice';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
vi.mock('../../components/schedule/ScheduleSaveNotice', () => ({ showScheduleSaveNotice: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const ADAM = { id: 'tech-1', name: 'Adam Sample' };
const TWO = { id: 'tech-2', name: 'Tech 2' };
const venice = {
  id: 'visit-1', date: '2026-12-29', windowStart: '14:00', customerName: 'Vera Venice', service: 'Pest Control', city: 'Venice',
  technicians: [ADAM, TWO], suggestedId: 'tech-2', longDriveMinutes: 55,
};
const parrish = { ...venice, id: 'visit-2', date: '2027-01-04', windowStart: null, customerName: 'Casey Open', suggestedId: null, longDriveMinutes: null };
const caller = {
  call_log_id: 'call-1', kind: 'confirmed', date_et: '2026-12-28', minutes: 660, time_label: '11:00 AM', caller_name: 'Pat Sample',
  phone: null, address: {}, service: 'Lawn Care', call_at: '2026-12-26T14:30:00.000Z', customer_id: null,
};

function Card({ onAssigned = () => {}, heldVisits = [], ...props }) {
  const page = { phoneDay: true, isAdminRole: true, offlineSnapshotAt: null, data: null, refreshKey: 0, onAssigned, ...props };
  const { unassigned, onAssign } = useUnassignedVisits(page);
  return <MemoryRouter><HeldVisitsStrip heldVisits={heldVisits} onBook={() => {}} unassigned={unassigned} onAssign={onAssign} /></MemoryRouter>;
}
const serve = (visits, assign = async () => ({ success: true })) => vi.mocked(adminFetch)
  .mockImplementation((path, options) => (path === '/admin/schedule/unassigned' ? Promise.resolve({ visits }) : assign(path, options)));
const buttons = (name) => within(screen.getByRole('group', { name: `Assign ${name}` })).getAllByRole('button');

describe('the unassigned visits of the Schedule card', () => {
  it('shares one card with the unbooked callers, callers first, and names what each one needs', async () => {
    serve([venice]);
    render(<Card heldVisits={[caller]} />);
    await screen.findByText('Vera Venice');
    const slides = within(screen.getByRole('region', { name: 'Needs someone' })).getAllByRole('listitem');
    expect(slides[0]).toHaveTextContent(/Pat Sample.*Unbooked/);
    expect(slides[1]).toHaveTextContent('Vera VeniceUnassignedPest Control, VeniceTue, Dec 29, 2 PMAdds 55 min driving');
    expect(screen.getByRole('link', { name: 'Vera Venice' })).toHaveAttribute('href', '/admin/dispatch?tab=schedule&date=2026-12-29&appointment=visit-1');
  });

  it('puts the suggested technician first; a visit with no time says its day only and no drive', async () => {
    serve([venice, parrish]);
    render(<Card />);
    await screen.findByText('Vera Venice');
    expect(buttons('Vera Venice').map((b) => b.textContent)).toEqual(['Tech 2', 'Adam']);
    expect(buttons('Casey Open').map((b) => b.textContent)).toEqual(['Adam', 'Tech 2']);
    expect(screen.getByText('Mon, Jan 4')).toBeInTheDocument();
    expect(screen.getAllByText(/min driving/)).toHaveLength(1);
  });

  it('one tap gives the visit to that technician, takes it off the card and refreshes the day', async () => {
    const waiting = [venice, parrish];
    const assign = vi.fn(async () => { waiting.shift(); return { success: true, warnings: ['Adam does not work Tuesdays.'] }; });
    const onAssigned = vi.fn();
    serve(waiting, assign);
    render(<Card onAssigned={onAssigned} />);
    await screen.findByText('Vera Venice');
    await act(async () => { fireEvent.click(buttons('Vera Venice')[1]); });
    expect(assign).toHaveBeenCalledWith('/admin/schedule/visit-1/assign', { method: 'PUT', body: JSON.stringify({ technicianId: 'tech-1' }) });
    expect(screen.queryByText('Vera Venice')).not.toBeInTheDocument();
    expect(screen.getByText('Casey Open')).toBeInTheDocument();
    expect(onAssigned).toHaveBeenCalledTimes(1);
    expect(showScheduleSaveNotice).toHaveBeenCalledWith('Assigned.\n\nAdam does not work Tuesdays.');
  });

  it('reads the list again after an assignment, so the next visit waiting comes up', async () => {
    let waiting = [venice];
    vi.mocked(adminFetch).mockImplementation(async (path) => {
      if (path === '/admin/schedule/unassigned') return { visits: waiting };
      waiting = [parrish];
      return { success: true };
    });
    render(<Card />);
    await screen.findByText('Vera Venice');
    await act(async () => { fireEvent.click(buttons('Vera Venice')[0]); });
    expect(await screen.findByText('Casey Open')).toBeInTheDocument();
    expect(screen.queryByText('Vera Venice')).not.toBeInTheDocument();
  });

  it('a refused assignment keeps the visit and says why', async () => {
    serve([venice], async () => { throw new Error('Adam is out that day'); });
    render(<Card />);
    await screen.findByText('Vera Venice');
    await act(async () => { fireEvent.click(buttons('Vera Venice')[1]); });
    expect(screen.getByRole('alert')).toHaveTextContent('Adam is out that day');
    buttons('Vera Venice').forEach((button) => expect(button).toBeEnabled());
  });

  it('a visit given out on the day below leaves the card; nobody able to take one is said in words', async () => {
    serve([venice, { ...parrish, technicians: [] }]);
    const { rerender } = render(<Card />);
    await screen.findByText('Vera Venice');
    expect(screen.getByText('Nobody can take it that day')).toBeInTheDocument();
    rerender(<Card data={{ services: [{ id: 'visit-1', technicianId: 'tech-1' }] }} />);
    expect(screen.queryByText('Vera Venice')).not.toBeInTheDocument();
  });

  it('is never asked for from a schedule saved for offline; an empty list draws no card', async () => {
    serve([]);
    const { container, rerender } = render(<Card offlineSnapshotAt="2026-12-26T12:00:00Z" />);
    expect(adminFetch).not.toHaveBeenCalled();
    rerender(<Card />);
    await waitFor(() => expect(adminFetch).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
