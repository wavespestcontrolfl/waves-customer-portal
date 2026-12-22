// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import TechFieldHome from './TechFieldHome';
import { groupServicesIntoStops, nextStopOf } from './routeStops';

afterEach(cleanup);

// The schedule answer for two stops behind one visitor gate (synthetic). An admin login gets the
// gate guidance on every row. A technician login gets none on a visit that has ended: the server
// withholds it there, and only the entry gate pin stays on the row.
const GATE_PIN = { lat: 27.451, lng: -82.411 };
const guidance = {
  neighborhoodId: 'nb-1',
  entryGate: { id: 'g-entry', label: 'Main visitor gate', accessKind: 'guardhouse', ...GATE_PIN },
};
const stop = (id, status, extra) => ({
  id, status, customerName: `Fixture ${id}`, address: `${id} Example Court, Parrish, FL 34219`,
  serviceType: 'Pest control', windowStart: '09:00', windowEnd: '10:00', gateWaypoint: GATE_PIN, ...extra,
});
const renderHome = (rows) => {
  const stops = groupServicesIntoStops(rows);
  render(<TechFieldHome section="today" stops={stops} nextStop={nextStopOf(stops)} onOpen={vi.fn()} />);
};
const SAME = /Same community — stay inside, 0 gates/;

it('tells a technician the next stop is in the community they are already inside', () => {
  renderHome([stop('100', 'completed'), stop('102', 'confirmed', { gateGuidance: guidance })]);
  expect(screen.getByText(SAME)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Drive to house' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: /Drive to Visitor Gate/i })).not.toBeInTheDocument();
});

it('still sends the technician through the visitor gate when the last stop was behind another gate', () => {
  renderHome([
    stop('100', 'completed', { gateWaypoint: { lat: 27.39, lng: -82.45 } }),
    stop('102', 'confirmed', { gateGuidance: guidance }),
  ]);
  expect(screen.queryByText(SAME)).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Drive to Visitor Gate/i })).toBeInTheDocument();
});

it('does not guess when the last stop has no gate pin at all', () => {
  renderHome([stop('100', 'completed', { gateWaypoint: undefined }), stop('102', 'confirmed', { gateGuidance: guidance, gateWaypoint: undefined })]);
  expect(screen.queryByText(SAME)).not.toBeInTheDocument();
});

it('keeps the admin answer working: guidance on both rows, matched by community', () => {
  renderHome([
    stop('100', 'completed', { gateGuidance: guidance, gateWaypoint: { lat: 27.39, lng: -82.45 } }),
    stop('102', 'confirmed', { gateGuidance: guidance }),
  ]);
  expect(screen.getByText(SAME)).toBeInTheDocument();
});
