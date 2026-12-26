// @vitest-environment jsdom
// Past visits on the tech Visit Brief (facts.past_visits): first 3, "N more" opens all, and
// the panel keeps its single Last visit block when the server sends no past_visits.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PastVisitsSection from './PastVisitsSection';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const VISITS = [
  { date: '2026-11-10', type: 'Lawn Care Treatment', notes: 'Edged the bed near the gate.', products: [{ name: 'Example Herbicide' }], callback: false },
  { date: '2026-10-20', type: 'Pest Control Re-Service', notes: 'Ants back at the lanai door.', products: [{ name: 'Example Gel Bait' }, { name: 'Example Dust' }], callback: true },
  { date: '2026-09-01', type: 'Mosquito Control', notes: null, products: [], callback: false },
  { date: '2026-08-01', type: 'Pest Control Service', notes: 'Fourth visit note.', products: [], callback: false },
  { date: '2026-07-01', type: 'Lawn Care Treatment', notes: null, products: [], callback: false },
];

describe('PastVisitsSection', () => {
  it('shows the first 3 visits and a button for the rest', () => {
    render(<PastVisitsSection memberBits={[{ facts: { past_visits: VISITS } }]} />);
    expect(screen.getByText('Past visits')).toBeInTheDocument();
    expect(screen.getByText(/Nov 10, 2026 · Lawn Care Treatment/)).toBeInTheDocument();
    expect(screen.getByText(/Sep 1, 2026 · Mosquito Control/)).toBeInTheDocument();
    expect(screen.queryByText(/Aug 1, 2026/)).toBeNull();
    expect(screen.getByText('Edged the bed near the gate.')).toBeInTheDocument();
    expect(screen.getByText('Example Gel Bait, Example Dust')).toBeInTheDocument();
    expect(screen.getByText(/Free return visit/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '2 more' })).toBeInTheDocument();
  });

  it('the button opens all five, then folds back', () => {
    render(<PastVisitsSection memberBits={[{ facts: { past_visits: VISITS } }]} />);
    fireEvent.click(screen.getByRole('button', { name: '2 more' }));
    expect(screen.getByText(/Aug 1, 2026/)).toBeInTheDocument();
    expect(screen.getByText(/Jul 1, 2026/)).toBeInTheDocument();
    expect(screen.getByText('Fourth visit note.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Less' }));
    expect(screen.queryByText(/Aug 1, 2026/)).toBeNull();
  });

  it('lists every product name of a visit, with no cut', () => {
    const names = Array.from({ length: 9 }, (_, i) => `Example Product ${i + 1}`);
    render(<PastVisitsSection memberBits={[{ facts: { past_visits: [{ ...VISITS[0], products: names.map((name) => ({ name })) }] } }]} />);
    expect(screen.getByText(names.join(', '))).toBeInTheDocument();
  });

  it('three or fewer visits: no button', () => {
    render(<PastVisitsSection memberBits={[{ facts: { past_visits: VISITS.slice(0, 3) } }]} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
