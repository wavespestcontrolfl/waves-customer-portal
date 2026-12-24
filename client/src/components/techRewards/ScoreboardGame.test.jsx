// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameCards, PerkPopup, SendPerk, nextWin } from './ScoreboardGame';
import { adminFetch } from '../../lib/adminFetch';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));
const reply = (body, ok = true) => Promise.resolve({ ok, json: async () => body });

const OPTIONS = [
  { key: 'arrival', label: 'Arrive on time', unit: 'percent', goal: 90, stretch: 95 },
  { key: 'reviews', label: 'Get Google reviews', unit: 'count', goal: 2, stretch: 3 },
];
const GAME = {
  points: 2420, level: 3, intoLevel: 420, levelPoints: 1000, minMeasured: 5, weekEnd: '2027-03-07',
  pointValues: { goal: 100, stretch: 150, review: 50, plan: 100 },
  challenge: null, options: OPTIONS, suggested: 'reviews', lastWeek: { label: 'Arrive on time', points: 0 }, perks: [],
};
const picked = (index, progress) => ({ ...GAME, options: [], challenge: { ...OPTIONS[index], progress } });
const LADDER = { gateEnabled: true, hasLadderEvents: true, effectivePlans90d: 10, plansToNextTier: 2, nextTierLabel: 'Closer' };

beforeEach(() => adminFetch.mockReset());
afterEach(cleanup);

describe('nextWin', () => {
  it('names the closest prize', () => {
    expect(nextWin(GAME, null)).toBe('580 points to Level 4');
    expect(nextWin(GAME, LADDER)).toBe('2 plans to Closer');
    expect(nextWin(GAME, { ...LADDER, gateEnabled: false })).toBe('580 points to Level 4');
    expect(nextWin(picked(1, 1), null)).toBe('1 review to your weekly goal');
    expect(nextWin(picked(1, 2), null)).toBe('1 review to your stretch goal');
    expect(nextWin(picked(1, 3), null)).toBe('580 points to Level 4');
  });
});

describe('weekly challenge', () => {
  it('saves a pick and reloads the board', async () => {
    adminFetch.mockImplementation(() => reply({ ok: true }));
    const onPicked = vi.fn();
    render(<GameCards game={GAME} onPicked={onPicked} />);
    expect(screen.getByText('Your lowest score')).toBeInTheDocument();
    expect(screen.getByText(/Last week · Arrive on time · Missed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pick Get Google reviews' }));
    await waitFor(() => expect(onPicked).toHaveBeenCalled());
    expect(adminFetch).toHaveBeenCalledWith('/tech/rewards-scoreboard/challenge', { method: 'POST', body: { key: 'reviews' } });
  });
  it('shows why a pick failed and lets them try again', async () => {
    adminFetch.mockImplementation(() => reply({ error: 'You already picked.' }, false));
    render(<GameCards game={GAME} onPicked={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pick Arrive on time' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('You already picked.');
    expect(screen.getByRole('button', { name: 'Pick Arrive on time' })).toBeEnabled();
  });
  it('is read only in the owner preview', () => {
    render(<GameCards game={GAME} />);
    expect(screen.getByText('Not picked yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('calls a percent goal on track, a review goal hit, and no stops not started', () => {
    const { rerender } = render(<GameCards game={picked(0, 92)} />);
    expect(screen.getByText('On track · +100')).toBeInTheDocument();
    rerender(<GameCards game={picked(1, 2)} />);
    expect(screen.getByText('Hit · +100')).toBeInTheDocument();
    rerender(<GameCards game={picked(0, null)} />);
    expect(screen.getByText('Starts counting after 5 stops.')).toBeInTheDocument();
  });
  it('never shows a dollar figure', () => {
    render(<GameCards game={picked(1, 1)} ladder={LADDER} />);
    expect(document.body.textContent).not.toContain('$');
  });
});

describe('perks', () => {
  it('stays open until the server has marked it seen', async () => {
    adminFetch.mockImplementationOnce(() => reply({}, false)).mockImplementationOnce(() => reply({ ok: true }));
    const onClosed = vi.fn();
    render(<PerkPopup perk={{ id: 'p1', title: 'Lunch is on Waves' }} onClosed={onClosed} />);
    fireEvent.click(screen.getByRole('button', { name: 'Thanks' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onClosed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Thanks' }));
    await waitFor(() => expect(onClosed).toHaveBeenCalled());
  });
  it('lets the owner send one and shows whether earlier ones were seen', async () => {
    adminFetch.mockImplementation(() => reply({ perk: {} }));
    const onSent = vi.fn();
    render(<SendPerk technician={{ id: 't1' }} perks={[{ id: 'a', title: 'New boots', seenAt: null }]} onSent={onSent} />);
    expect(screen.getByText('Not seen')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Perk'), { target: { value: 'Lunch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(adminFetch).toHaveBeenCalledWith('/admin/tech-rewards-scoreboard/t1/perks', { method: 'POST', body: { title: 'Lunch' } });
  });
});
