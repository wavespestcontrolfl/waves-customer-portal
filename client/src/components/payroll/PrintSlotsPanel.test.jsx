// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PrintSlotsPanel from './PrintSlotsPanel';

afterEach(cleanup);

const TECHS = [
  { id: 't-alex', name: 'Alex RouteTwo', employmentStatus: 'active' },
  { id: 't-future', name: 'Jordan Hire', employmentStatus: 'prospective' },
];

const INITIAL_PAYLOAD = {
  today: '2027-02-15',
  technicians: TECHS,
  slots: [
    {
      slotCode: 'tech2',
      label: 'Tech 2',
      mentionCode: 'W2',
      currentHolder: { technicianId: 't-alex', technicianName: 'Alex RouteTwo', effectiveFrom: '2027-01-04' },
      upcoming: [{ id: 'a-next', effectiveFrom: '2027-03-01', technicianId: 't-future', technicianName: 'Jordan Hire', note: 'March handover' }],
      assignments: [
        { id: 'a-next', effectiveFrom: '2027-03-01', technicianId: 't-future', technicianName: 'Jordan Hire', note: 'March handover' },
        { id: 'a-cur', effectiveFrom: '2027-01-04', technicianId: 't-alex', technicianName: 'Alex RouteTwo', note: 'Route 2 start' },
      ],
    },
    {
      slotCode: 'tech3',
      label: 'Tech 3',
      mentionCode: 'W3',
      currentHolder: null,
      upcoming: [],
      assignments: [],
    },
  ],
};

describe('PrintSlotsPanel', () => {
  it('stays collapsed with zero reads until opened, then renders slots, current holders, and upcoming changes', async () => {
    const call = vi.fn(async () => INITIAL_PAYLOAD);
    render(<PrintSlotsPanel call={call} />);
    expect(call).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Manage print slots' }));
    await screen.findByTestId('print-slot-tech2');
    expect(call).toHaveBeenCalledWith('/print-slots');

    const slot2 = within(screen.getByTestId('print-slot-tech2'));
    expect(slot2.getByText(/Tech 2 · Ref: W2/)).toBeInTheDocument();
    expect(slot2.getByText(/Alex RouteTwo \(since Jan 4, 2027\)/)).toBeInTheDocument();
    expect(slot2.getByText(/Scheduled: Jordan Hire on Mar 1, 2027/)).toBeInTheDocument();
    expect(slot2.getByRole('option', { name: 'Jordan Hire (Not started)' })).toBeInTheDocument();

    const slot3 = within(screen.getByTestId('print-slot-tech3'));
    expect(slot3.getByText(/Tech 3 · Ref: W3/)).toBeInTheDocument();
    expect(slot3.getByText('Unassigned')).toBeInTheDocument();
  });

  it('saves a new assignment and vacates a slot with technicianId null, keeping status visible after holder changes', async () => {
    const writes = [];
    let state = structuredClone(INITIAL_PAYLOAD);
    const call = vi.fn(async (path, options) => {
      if (options?.method === 'PUT') {
        writes.push({ path, body: options.body });
        if (path === '/print-slots/tech3/assignments') {
          state = {
            ...state,
            slots: state.slots.map(s => (s.slotCode === 'tech3' ? {
              ...s,
              currentHolder: { technicianId: options.body.technicianId, technicianName: 'Jordan Hire', effectiveFrom: options.body.effectiveFrom },
            } : s)),
          };
        }
        return { assignment: { id: 'a-new', slotCode: 'tech3', effectiveFrom: options.body.effectiveFrom } };
      }
      return state;
    });

    render(<PrintSlotsPanel call={call} />);
    fireEvent.click(screen.getByRole('button', { name: 'Manage print slots' }));
    const slot3El = await screen.findByTestId('print-slot-tech3');
    const slot3 = within(slot3El);

    fireEvent.change(slot3.getByLabelText('Technician for Tech 3'), { target: { value: 't-future' } });
    fireEvent.change(slot3.getByLabelText(/Effective date for Tech 3/), { target: { value: '2027-02-15' } });
    fireEvent.change(slot3.getByLabelText('Note for Tech 3'), { target: { value: '  Spring start  ' } });
    fireEvent.click(slot3.getByRole('button', { name: 'Save slot' }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({
      path: '/print-slots/tech3/assignments',
      body: { technicianId: 't-future', effectiveFrom: '2027-02-15', note: 'Spring start' },
    });
    expect(await slot3.findByRole('status')).toHaveTextContent('Saved Tech 3 starting Feb 15, 2027.');
    expect(slot3.getByText(/Jordan Hire \(since Feb 15, 2027\)/)).toBeInTheDocument();

    // Vacate slot 2
    const slot2 = within(screen.getByTestId('print-slot-tech2'));
    fireEvent.change(slot2.getByLabelText('Technician for Tech 2'), { target: { value: '' } });
    fireEvent.change(slot2.getByLabelText(/Effective date for Tech 2/), { target: { value: '2027-05-01' } });
    fireEvent.click(slot2.getByRole('button', { name: 'Save slot' }));

    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toEqual({
      path: '/print-slots/tech2/assignments',
      body: { technicianId: null, effectiveFrom: '2027-05-01', note: null },
    });
    expect(await slot2.findByRole('status')).toHaveTextContent('Vacated Tech 2 starting May 1, 2027.');
  });

  it('removes a history entry and surfaces server errors', async () => {
    const call = vi.fn(async (path, options) => {
      if (options?.method === 'DELETE') return { removed: true, id: 'a-next' };
      if (options?.method === 'PUT') throw new Error('Owner account required');
      return INITIAL_PAYLOAD;
    });

    render(<PrintSlotsPanel call={call} />);
    fireEvent.click(screen.getByRole('button', { name: 'Manage print slots' }));
    const slot2 = within(await screen.findByTestId('print-slot-tech2'));

    const removeButtons = slot2.getAllByRole('button', { name: 'Remove' });
    fireEvent.click(removeButtons[0]);
    await waitFor(() => expect(call).toHaveBeenCalledWith('/print-slots/assignments/a-next', { method: 'DELETE' }));
    expect(await slot2.findByRole('status')).toHaveTextContent('Removed the Mar 1, 2027 entry from Tech 2.');

    fireEvent.click(slot2.getByRole('button', { name: 'Save slot' }));
    expect(await slot2.findByRole('alert')).toHaveTextContent('Owner account required');
  });
});
