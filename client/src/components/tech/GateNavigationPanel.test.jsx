// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockAdminFetch } = vi.hoisted(() => ({ mockAdminFetch: vi.fn() }));
vi.mock('../../lib/adminFetch', () => ({ adminFetch: mockAdminFetch }));

import GateNavigationPanel from './GateNavigationPanel';

const GATED_SERVICE = {
  id: 'visit-1',
  address: '4100 Synthetic Cove Way, Bradenton, FL 34211',
  accessCode: '1234',
  gateGuidance: {
    neighborhoodId: 'nb-1',
    entryGate: {
      id: 'g-entry', label: 'South Visitor Guardhouse', accessKind: 'guardhouse',
      lat: 27.4512, lng: -82.4112, laneNote: 'Stay in right visitor lane',
    },
    exitGate: {
      id: 'g-exit', label: 'South Automatic Exit', accessKind: 'open_exit',
      lat: 27.4508, lng: -82.4109, laneNote: 'Sensor opens automatically',
    },
    hasRestrictedExit: true,
    insideTrack: [[27.4512, -82.4112], [27.4525, -82.412], [27.454, -82.413]],
  },
};

beforeEach(() => { mockAdminFetch.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('GateNavigationPanel', () => {
  it('renders nothing for normal ungated stops', () => {
    const { container } = render(<GateNavigationPanel service={{ id: 'v-plain', address: '123 Main St' }} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders gate-first CTA without waypoints, direct-to-house fallback, exit link, and offline SVG track', () => {
    render(<GateNavigationPanel service={GATED_SERVICE} />);
    const gateLink = screen.getByRole('link', { name: /Drive to Visitor Gate/i });
    expect(gateLink).toHaveAttribute('href', 'https://www.google.com/maps/dir/?api=1&destination=27.4512%2C-82.4112&travelmode=driving');
    expect(gateLink.getAttribute('href')).not.toContain('waypoints=');

    expect(screen.getByRole('link', { name: 'Direct to house' }))
      .toHaveAttribute('href', 'https://www.google.com/maps/dir/?api=1&destination=4100%20Synthetic%20Cove%20Way%2C%20Bradenton%2C%20FL%2034211&travelmode=driving');
    expect(screen.getByRole('link', { name: 'Drive to Exit Gate' }))
      .toHaveAttribute('href', 'https://www.google.com/maps/dir/?api=1&destination=27.4508%2C-82.4109&travelmode=driving');

    fireEvent.click(screen.getByRole('button', { name: /Guide inside \(offline\)/i }));
    expect(screen.getByTestId('inside-track-svg')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Recorded path from South Visitor Guardhouse to house/i })).toBeInTheDocument();
  });

  it('shows same-community banner and routes directly to house when consecutive stops share a community', () => {
    render(<GateNavigationPanel service={GATED_SERVICE} sameCommunity />);
    expect(screen.getByText(/Same community — stay inside, 0 gates/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Drive to Visitor Gate/i })).toBeNull();
    expect(screen.getByRole('link', { name: 'Drive to house' })).toBeInTheDocument();
  });

  it('submits a parked gate issue report to POST /admin/community-gates/visits/:id/report', async () => {
    mockAdminFetch.mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ id: 'obs-1', status: 'disputed' }) });
    render(<GateNavigationPanel service={GATED_SERVICE} />);

    fireEvent.click(screen.getByRole('button', { name: 'Report gate issue' }));
    fireEvent.change(screen.getByLabelText('Gate issue type'), { target: { value: 'closed' } });
    fireEvent.change(screen.getByLabelText('Gate issue note'), { target: { value: 'Construction barrier' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));

    await waitFor(() => {
      expect(mockAdminFetch).toHaveBeenCalledWith(
        '/admin/community-gates/visits/visit-1/report',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ outcome: 'closed', direction: 'report', note: 'Construction barrier', gateId: 'g-entry' }),
        }),
      );
    });
    expect(await screen.findByText(/Reported gate issue/i)).toBeInTheDocument();
  });

  it('speaks the gate brief when Web Speech is available and hides the button when unavailable', () => {
    const speak = vi.fn();
    const cancel = vi.fn();
    function MockUtterance(text) { this.text = text; }
    window.speechSynthesis = { speak, cancel };
    window.SpeechSynthesisUtterance = MockUtterance;

    render(<GateNavigationPanel service={GATED_SERVICE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Read gate brief' }));
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak.mock.calls[0][0].text).toContain('South Visitor Guardhouse');
    expect(speak.mock.calls[0][0].text).toContain('1 2 3 4');

    cleanup();
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
    render(<GateNavigationPanel service={GATED_SERVICE} />);
    expect(screen.queryByRole('button', { name: 'Read gate brief' })).toBeNull();
  });
});
