// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LadderStart from './LadderStart';
import { SalesCards } from './Scoreboard';
import { adminFetch } from '../../lib/adminFetch';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));
const reply = (body, ok = true) => Promise.resolve({ ok, json: async () => body });
const EMPTY = { startsOn: null, letter: null, givenOn: null, ladderOn: false, locked: false };
const SAVED = { startsOn: '2027-01-11', letter: 'Offer letter v12', givenOn: '2026-12-28', ladderOn: false, locked: false };
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const open = async name => fireEvent.click(await screen.findByRole('button', { name }));

beforeEach(() => { adminFetch.mockReset(); });
afterEach(cleanup);

describe('LadderStart', () => {
  it('saves the start date and the letter, and says the ladder is still off', async () => {
    const onSaved = vi.fn();
    adminFetch.mockReturnValueOnce(reply(EMPTY)).mockReturnValueOnce(reply(SAVED));
    render(<LadderStart onSaved={onSaved} />);
    expect(await screen.findByText('No start date yet.')).toBeInTheDocument();
    await open('Set the sales ladder start');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    type('Start date', '2027-01-11'); type('Letter name and version', 'Offer letter v12'); type('Letter given on', '2026-12-28');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Starts Jan 11, 2027')).toBeInTheDocument();
    expect(screen.getByText('Offer letter v12, given Dec 28, 2026')).toBeInTheDocument();
    expect(screen.getByText('The ladder is still switched off.')).toBeInTheDocument();
    expect(adminFetch).toHaveBeenLastCalledWith('/admin/tech-rewards-scoreboard/ladder-start',
      { method: 'PUT', body: { startsOn: '2027-01-11', letter: 'Offer letter v12', givenOn: '2026-12-28' } });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('reloads the Sales card after a save', async () => {
    const salesReads = () => adminFetch.mock.calls.filter(([path]) => path.endsWith('/sales-check')).length;
    adminFetch.mockImplementation((path, options) => reply(path.endsWith('/sales-check') ? { items: [] } : options?.method === 'PUT' ? { ...SAVED, letter: 'Offer letter v13' } : SAVED));
    render(<SalesCards />);
    await open('Edit the sales ladder start');
    expect(salesReads()).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Offer letter v13/)).toBeInTheDocument();
    await waitFor(() => expect(salesReads()).toBe(2));
  });

  it('keeps the form open with the reason when a save is refused', async () => {
    adminFetch.mockReturnValueOnce(reply(SAVED)).mockReturnValueOnce(reply({ error: 'The letter has to be given on or before the start date.' }, false));
    render(<LadderStart />);
    await open('Edit the sales ladder start');
    type('Letter given on', '2027-01-12');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('on or before the start date');
    expect(screen.getByLabelText('Letter given on')).toHaveValue('2027-01-12');
  });

  it('holds the start date once a sale is recorded from then on', async () => {
    adminFetch.mockReturnValueOnce(reply({ ...SAVED, ladderOn: true, locked: true }));
    render(<LadderStart />);
    await open('Edit the sales ladder start');
    expect(screen.getByLabelText('Start date')).toBeDisabled();
    expect(screen.getByText('The ladder is switched on.')).toBeInTheDocument();
  });

  it('says when it is switched on with no start date, and offers a retry after a failed load', async () => {
    adminFetch.mockReturnValueOnce(reply({}, false)).mockReturnValueOnce(reply({ ...EMPTY, ladderOn: true }));
    render(<LadderStart />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the sales ladder.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText(/waits for a start date/)).toBeInTheDocument());
  });
});
