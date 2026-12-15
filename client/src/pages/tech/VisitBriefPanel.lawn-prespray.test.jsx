// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VisitBriefPanel from './VisitBriefPanel';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const LAWN = { id: 'svc-1', status: 'confirmed', customerName: 'Pat Sample', customerPhone: '(941) 555-0100', address: '123 Palm Ave, Bradenton, FL 34205', serviceType: 'Lawn Care Treatment' };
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
});
