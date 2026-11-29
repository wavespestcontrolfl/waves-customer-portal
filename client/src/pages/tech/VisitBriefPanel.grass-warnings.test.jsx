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

describe('VisitBriefPanel grass & product warnings', () => {
  it('renders grass & product warnings heading and lines on a lawn visit', () => {
    renderPanel([[LAWN, {
      access: null,
      last_visit: null,
      labelGrassWarnings: {
        grassType: 'bahia',
        grassLabel: 'Bahia',
        heading: 'Bahia on file',
        lines: ['Do not spray Celsius WG, Certainty, or Blindside on Bahiagrass.'],
      },
    }]]);
    const section = screen.getByTestId('visit-brief-grass-warnings');
    expect(section).toHaveTextContent('Grass & product warnings');
    expect(screen.getByText('Bahia on file')).toBeInTheDocument();
    expect(screen.getByText('Do not spray Celsius WG, Certainty, or Blindside on Bahiagrass.')).toBeInTheDocument();
  });

  it('hides the section when absent, empty, or malformed', () => {
    renderPanel([[PEST, { access: null, last_visit: null, labelGrassWarnings: { heading: 'Bad', lines: [] } }]]);
    expect(screen.queryByTestId('visit-brief-grass-warnings')).toBeNull();
  });

  it('shows once on a grouped stop', () => {
    renderPanel([
      [PEST, { access: null, last_visit: null }],
      [LAWN, {
        access: null,
        last_visit: null,
        labelGrassWarnings: { heading: 'St. Augustine on file', lines: ['Do not spray Drive XLR8 on St. Augustine.'] },
      }],
    ]);
    expect(screen.getAllByTestId('visit-brief-grass-warnings')).toHaveLength(1);
    expect(screen.getAllByText('Do not spray Drive XLR8 on St. Augustine.')).toHaveLength(1);
  });
});
