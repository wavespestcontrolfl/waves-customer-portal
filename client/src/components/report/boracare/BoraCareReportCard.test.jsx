// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import BoraCareReportCard, { formatBoraCareVolumeLine, resolveBoraCareAreaLabel } from './BoraCareReportCard';
import ServiceReportDocument from '../../../pages/ServiceReportDocument';

afterEach(() => cleanup());

describe('BoraCareReportCard', () => {
  it('renders confirmed Bora-Care wood treatment facts and omits soil/foam/shield claims', () => {
    const { container } = render(
      <BoraCareReportCard
        summary={{
          eyebrow: 'Borate Wood Treatment',
          title: 'Bora-Care Wood Treatment',
          subtitle: 'Applied Bora-Care (EPA 64405-1, 40% borate) to accessible bare wood framing.',
          confirmedAtticSqFt: 1554,
          concentrateGal: 6.8,
          dilutionLabel: '1:1 mix',
          finishedSolutionGal: 13.6,
          applicationMethodLabel: 'Wood spray',
          targetOrganism: 'Drywood termites',
          treatedAreas: ['Attic trusses & rafters', 'Top plates'],
          exclusions: ['Painted/sealed wood excluded'],
          noticeLocation: 'Attic access',
          scopeNote: 'Painted, sealed, or inaccessible wood cannot absorb borate and is outside the treated scope.',
        }}
      />,
    );

    expect(screen.getByText('Bora-Care Wood Treatment')).toBeInTheDocument();
    expect(screen.getByText('1,554 sq ft')).toBeInTheDocument();
    expect(screen.getByText('6.8 gal concentrate (1:1 mix · 13.6 gal mixed solution)')).toBeInTheDocument();
    expect(screen.getByText('Wood spray')).toBeInTheDocument();
    expect(screen.getByText('Drywood termites')).toBeInTheDocument();
    expect(screen.getByText('Attic trusses & rafters, Top plates')).toBeInTheDocument();
    expect(screen.getByText('Painted/sealed wood excluded')).toBeInTheDocument();
    expect(screen.getByText('Posted at Attic access')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/soil\s+barrier|foam\s+void|shield/i);
  });

  it('suppresses missing fields cleanly without placeholders', () => {
    render(
      <BoraCareReportCard
        summary={{
          eyebrow: 'Borate Wood Treatment',
          title: 'Bora-Care Wood Treatment',
          concentrateGal: 7,
          dilutionLabel: '1:1 mix',
          finishedSolutionGal: 14,
          treatedAreas: [],
          exclusions: [],
        }}
      />,
    );

    expect(screen.getByText('7 gal concentrate (1:1 mix · 14 gal mixed solution)')).toBeInTheDocument();
    expect(screen.queryByText('Attic floor')).toBeNull();
    expect(screen.queryByText('Areas treated')).toBeNull();
    expect(screen.queryByText('Florida treatment notice')).toBeNull();
  });

  it('never says Bora-Care went on the whole property, and leaves the other products of a mixed visit alone', () => {
    const summary = { treatedAreas: ['Attic trusses', 'Top plates'] };
    const boraCare = { product: { name: 'Bora-Care', epa_reg: '64405-1' } };
    const other = { product: { name: 'Demand CS', epa_reg: '100-1066' } };
    const label = (raw, app, from = summary) => resolveBoraCareAreaLabel(raw, from, { fallbackToTreatedAreas: true, app });
    expect(label('Your whole property', boraCare)).toBe('Attic trusses, Top plates');
    expect(label('Whole property', boraCare, { treatedAreas: [] })).toBeNull();
    expect(label('Your whole property', boraCare, null)).toBeNull(); // a mixed visit with no Bora-Care summary
    expect(label('Garage, Attic', boraCare)).toBe('Garage, Attic');
    expect(label('Your whole property', other)).toBe('Your whole property');
  });

  it('formats concentrate and mixed volume cleanly', () => {
    expect(formatBoraCareVolumeLine({ concentrateGal: 6.8, dilutionLabel: '1:1 mix', finishedSolutionGal: 13.6 }))
      .toBe('6.8 gal concentrate (1:1 mix · 13.6 gal mixed solution)');
    expect(formatBoraCareVolumeLine({ concentrateGal: 7 })).toBe('7 gal concentrate');
    expect(formatBoraCareVolumeLine(null)).toBe('');
  });

  it('renders Bora-Care Wood Treatment facts with parity in ServiceReportDocument PDF and omits generic Treated area recorded', () => {
    const { container } = render(
      <ServiceReportDocument
        token="bora-pdf-test"
        data={{
          reportVersion: 'service_report_v1',
          serviceLine: 'termite',
          serviceType: 'Bora-Care Wood Treatment Service',
          serviceDisplayName: 'Bora-Care Wood Treatment Service',
          serviceDate: '2026-12-19',
          customerName: 'Jordan Miller',
          technicianName: 'Adam Benetti',
          treatmentPerformed: true,
          summary: 'Applied Bora-Care borate solution to accessible attic wood framing.',
          boraCareSummary: {
            eyebrow: 'Borate Wood Treatment',
            title: 'Bora-Care Wood Treatment',
            confirmedAtticSqFt: 1554,
            concentrateGal: 6.8,
            dilutionLabel: '1:1 mix',
            finishedSolutionGal: 13.6,
            applicationMethodLabel: 'Wood spray',
            targetOrganism: 'Drywood termites',
            treatedAreas: ['Attic trusses & rafters'],
            exclusions: ['Painted/sealed wood excluded'],
            noticeLocation: 'Attic access',
            scopeNote: 'Painted, sealed, or inaccessible wood cannot absorb borate and is outside the treated scope.',
          },
          applications: [{
            id: 'app-1',
            product: {
              name: 'Bora-Care',
              epa_reg: '64405-1',
              active_ingredient: 'Disodium octaborate tetrahydrate 40.0%',
            },
            method: 'wood_spray',
            methodLabel: 'Wood spray',
            rate: '1',
            rateUnit: 'gal/gal',
            totalAmount: '6.8',
            amountUnit: 'gal',
            targets: ['Drywood termites'],
            zone_ids: [],
          }],
        }}
      />,
    );

    expect(screen.getByText('Bora-Care Wood Treatment')).toBeInTheDocument();
    expect(screen.getByText('1,554 sq ft')).toBeInTheDocument();
    expect(screen.getByText('6.8 gal concentrate (1:1 mix · 13.6 gal mixed solution)')).toBeInTheDocument();
    expect(screen.getByText('Posted at Attic access')).toBeInTheDocument();
    expect(container.textContent).not.toContain('Treated area recorded');
    expect(container.textContent).not.toMatch(/soil\s+barrier|foam\s+void/i);
  });

  it('labels areas as Areas inspected and omits treatment-only facts for inspection-only assessments', () => {
    render(
      <BoraCareReportCard
        summary={{
          eyebrow: 'Wood Treatment Assessment',
          title: 'Bora-Care Wood Assessment',
          inspectionOnly: true,
          subtitle: 'Visual review of accessible framing documented without borate application on this visit.',
          confirmedAtticSqFt: 1500,
          concentrateGal: 6,
          dilutionLabel: '1:1 mix',
          finishedSolutionGal: 12,
          applicationMethodLabel: 'Wood spray',
          treatedAreas: ['Attic'],
          noticeLocation: 'Attic hatch',
        }}
      />,
    );

    expect(screen.getByText('Areas inspected')).toBeInTheDocument();
    expect(screen.getByText('Attic')).toBeInTheDocument();
    expect(screen.queryByText('Areas treated')).not.toBeInTheDocument();
    expect(screen.queryByText('Product & mix applied')).not.toBeInTheDocument();
    expect(screen.queryByText('Application method')).not.toBeInTheDocument();
    expect(screen.queryByText('Florida treatment notice')).not.toBeInTheDocument();
  });
});
