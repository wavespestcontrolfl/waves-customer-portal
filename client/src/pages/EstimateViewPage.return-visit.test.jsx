// @vitest-environment jsdom
// What changed since the last visit — renders only from a server-composed
// `returnVisit` block that names a change.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ReturnVisitStrip } from './EstimateViewPage';

afterEach(() => cleanup());

describe('ReturnVisitStrip', () => {
  it('renders nothing without a payload or on a first visit', () => {
    const { container } = render(<ReturnVisitStrip returnVisit={null} />);
    expect(container).toBeEmptyDOMElement();
    const second = render(<ReturnVisitStrip returnVisit={{ visitNumber: 1, lastVisitAt: null, changes: [] }} />);
    expect(second.container).toBeEmptyDOMElement();
  });

  it('names the server-provided changes since the previous visit', () => {
    render(<ReturnVisitStrip returnVisit={{
      visitNumber: 3,
      lastVisitAt: '2026-08-30T14:00:00.000Z',
      changes: [
        { kind: 'service_removed', label: 'Mosquito was removed from this estimate; the price below reflects that.', at: '2026-08-31T10:00:00.000Z' },
        { kind: 'extension_granted', label: 'The expiration date was extended.', at: '2026-08-31T11:00:00.000Z' },
      ],
    }} />);
    expect(screen.getByRole('heading', { name: 'Changed since August 30' })).toBeInTheDocument();
    expect(screen.getByText('Mosquito was removed from this estimate; the price below reflects that.')).toBeInTheDocument();
    expect(screen.getByText('The expiration date was extended.')).toBeInTheDocument();
    // Estimate-level wording only — never claims the current reader did it.
    expect(screen.queryByText(/\byou\b/i)).not.toBeInTheDocument();
  });

  it('renders nothing when the server named no change', () => {
    const { container } = render(<ReturnVisitStrip returnVisit={{ visitNumber: 2, lastVisitAt: '2026-08-30T14:00:00.000Z', changes: [] }} />);
    expect(container).toBeEmptyDOMElement();
  });
});
