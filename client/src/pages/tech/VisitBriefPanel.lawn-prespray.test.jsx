// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VisitBriefPanel from './VisitBriefPanel';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const LAWN = { id: 'svc-1', customerId: 'cust-1', status: 'confirmed', customerName: 'Pat Sample', customerPhone: '(941) 555-0100', address: '123 Palm Ave, Bradenton, FL 34205', serviceType: 'Lawn Care Treatment' };
const PEST = { id: 'svc-2', status: 'confirmed', customerName: 'Pat Sample', customerPhone: '(941) 555-0100', address: '123 Palm Ave, Bradenton, FL 34205', serviceType: 'Quarterly Pest Control' };

function renderPanel(members) {
  const byService = Object.fromEntries(members.map(([svc, facts]) => [svc.id, { estimate: null, brief: { brief: null, facts } }]));
  const services = members.map(([svc]) => svc);
  render(
    <VisitBriefPanel
      stop={{ key: 'row:x', isVisit: services.length > 1, services, primary: services[0], liveCount: services.length }}
      detail={{ status: 'ready', byService }}
      request={vi.fn(async () => ({}))}
      onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
    />,
  );
}

describe('VisitBriefPanel lawn pre-spray checks', () => {
  it('renders heading, base mix summary, and alerts at 14px+ on a lawn stop', () => {
    renderPanel([[LAWN, {
      access: null,
      last_visit: null,
      lawnPreSprayBrief: {
        heading: 'Pre-spray checks',
        summary: 'Base mix (December): 0-0-7 Sulfate of Potash, Humic DG',
        alerts: [
          { code: 'group11_rotation', severity: 'warn', text: 'Group 11 fungicide was used on the last 2 lawn treatments. Rotate to Velista (Group 7).' },
          { code: 'reclaimed_water', severity: 'info', text: 'Reclaimed water (purple pipe) on file — nitrogen stays cut in half.' },
        ],
      },
    }]]);

    const section = screen.getByTestId('visit-brief-lawn-prespray');
    expect(section).toHaveTextContent('Pre-spray checks');
    const summary = screen.getByTestId('visit-brief-lawn-prespray-summary');
    expect(summary).toHaveTextContent('Base mix (December): 0-0-7 Sulfate of Potash, Humic DG');
    expect(summary.style.fontSize).toBe('14px');
    const warn = screen.getByTestId('visit-brief-prespray-group11_rotation');
    expect(warn).toHaveTextContent('Rotate to Velista (Group 7)');
    expect(warn.style.fontSize).toBe('14px');
    expect(screen.getByTestId('visit-brief-prespray-reclaimed_water')).toHaveTextContent('Reclaimed water');
  });

  it('hides the section when absent, empty, or malformed', () => {
    renderPanel([[PEST, { access: null, last_visit: null, lawnPreSprayBrief: { heading: 'Pre-spray checks', summary: '   ', alerts: [{ code: 'x', text: '' }] } }]]);
    expect(screen.queryByTestId('visit-brief-lawn-prespray')).toBeNull();
  });

  it('shows once on a grouped stop', () => {
    renderPanel([
      [PEST, { access: null, last_visit: null }],
      [LAWN, {
        access: null,
        last_visit: null,
        lawnPreSprayBrief: {
          heading: 'Pre-spray checks',
          alerts: [{ code: 'celsius_annual_cap', severity: 'warn', text: 'Celsius WG is at 2/2 applications in the last 365 days.' }],
        },
      }],
    ]);
    expect(screen.getAllByTestId('visit-brief-lawn-prespray')).toHaveLength(1);
    expect(screen.getAllByText(/Celsius WG is at 2\/2/)).toHaveLength(1);
  });

  it('locks parent navigation while pre-spray photo AI is in flight without exposing personal tel/sms links when techLine is unknown', async () => {
    class FixtureFileReader {
      readAsDataURL() { this.result = 'data:image/jpeg;base64,cGhvdG8='; this.onload({ target: { result: this.result } }); }
    }
    class FixtureImage { set src(_v) { this.width = 800; this.height = 600; this.onload(); } }
    vi.stubGlobal('FileReader', FixtureFileReader);
    vi.stubGlobal('Image', FixtureImage);

    let resolveAssess;
    const request = vi.fn(() => new Promise((r) => { resolveAssess = r; }));
    const onBusyChange = vi.fn();
    render(
      <VisitBriefPanel
        stop={{ key: 'row:x', isVisit: false, services: [LAWN], primary: LAWN, liveCount: 1 }}
        detail={{ status: 'ready', byService: { [LAWN.id]: { estimate: null, brief: { brief: null, facts: { access: null, last_visit: null } } } } }}
        request={request}
        techLine={{ unknown: true, line: null }}
        onBusyChange={onBusyChange}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.queryByRole('link', { name: 'Call' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Text' })).toBeNull();

    fireEvent.click(screen.getByTestId('lawn-prespray-photo-open'));
    fireEvent.change(screen.getByLabelText('Add arrival lawn photos'), {
      target: { files: [new File(['x'], 'front.jpg', { type: 'image/jpeg' })] },
    });
    await waitFor(() => expect(screen.getByTestId('lawn-prespray-photo-submit').disabled).toBe(false));
    fireEvent.click(screen.getByTestId('lawn-prespray-photo-submit'));

    await waitFor(() => expect(onBusyChange).toHaveBeenCalledWith(true));
    // Personal tel:/sms: links must STILL be suppressed while photo AI is in flight.
    expect(screen.queryByRole('link', { name: 'Call' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Text' })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(/couldn't be checked/i);

    resolveAssess({ success: true, aiAvailable: true, assessment: { id: 'la-ok' }, photoIds: [], visitAssessment: { status: 'complete', observations: 'Clean' } });
    await screen.findByTestId('lawn-prespray-photo-brief');
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
  });
});
