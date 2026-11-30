// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import SpecialtyReportSection from './SpecialtyReportSection';

afterEach(() => {
  cleanup();
});

describe('Phase 4A Specialty Living Visuals UI', () => {
  it('enforces >=14px font floor, 44px touch targets, <=700 weight, reduced-motion, and print styles', () => {
    const css = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/report/specialtyV2/specialtyVisuals.css'),
      'utf8',
    );
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('@media print');
    expect(css).toContain('min-height: 44px');
    expect(css).not.toMatch(/font-size:\s*(?:\d|1[0-3])px/);
    expect(css).not.toMatch(/font-weight:\s*(?:[89]\d\d|\d{4})/);
  });

  it('renders rodent whole-home warranty ONLY when active, and hides warranty on spot seals', () => {
    const { rerender, container } = render(
      <SpecialtyReportSection
        visual={{
          family: 'rodent_suite',
          subtype: 'exclusion',
          eyebrow: 'Rodent Exclusion Protection',
          title: 'Structural Entry-Point Seal Status',
          subtitle: '2 entry zones reinforced to reduce rodent access.',
          entryPoints: ['Garage door gaps', 'AC line penetration'],
          materials: ['Hardware cloth'],
          workCompleted: ['Permanent exclusion repair'],
          remainingConcerns: [],
          guaranteeBadge: { active: true, label: '1-Year Exclusion Warranty', detail: 'Whole-home exclusion coverage.' },
        }}
        live
      />,
    );
    expect(screen.getByText('1-Year Exclusion Warranty')).toBeInTheDocument();
    expect(screen.getByText('Garage door gaps')).toBeInTheDocument();
    const svgText = container.querySelector('svg text');
    expect(Number(svgText.getAttribute('font-size'))).toBeGreaterThanOrEqual(14);

    rerender(
      <SpecialtyReportSection
        visual={{
          family: 'rodent_suite',
          subtype: 'exclusion',
          eyebrow: 'Rodent Exclusion Protection',
          title: 'Structural Entry-Point Seal Status',
          subtitle: 'Targeted structural exclusion work documented on this visit.',
          entryPoints: ['Vent / screen opening'],
          materials: [],
          workCompleted: ['Temporary seal'],
          remainingConcerns: [],
          guaranteeBadge: null,
          scopeNote: 'Targeted spot seals are warranted strictly for the documented repair area.',
        }}
        live
      />,
    );
    expect(screen.queryByText(/1-Year Exclusion Warranty/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Targeted spot seals/)).toBeInTheDocument();
  });

  it('renders Waves Mister animated reservoir, nozzle count, dawn/dusk schedule, and zone chips', () => {
    const { container, rerender } = render(
      <SpecialtyReportSection
        visual={{
          family: 'waves_mister',
          subtype: 'service',
          eyebrow: 'Waves Mister System',
          title: 'Automated Reservoir & Nozzle Circuit',
          subtitle: 'Automated dawn and dusk yard barrier checks.',
          tankLevelPct: 84,
          tankStatusLabel: '84% Reservoir Fill',
          nozzleCount: 18,
          scheduleLabels: ['6:15 AM', '7:45 PM'],
          zoneLabels: ['Pool Deck', 'Patio Perimeter'],
        }}
        live
      />,
    );
    expect(screen.getByText('84% Reservoir Fill')).toBeInTheDocument();
    expect(screen.getByText('18 Active Nozzles')).toBeInTheDocument();
    expect(screen.getByText('6:15 AM')).toBeInTheDocument();
    expect(screen.getByText('Pool Deck')).toBeInTheDocument();
    expect(container.querySelector('.sv-wave-shift')).not.toBeNull();

    rerender(
      <SpecialtyReportSection
        visual={{
          family: 'waves_mister',
          subtype: 'service',
          eyebrow: 'Waves Mister System',
          title: 'Automated Reservoir & Nozzle Circuit',
          subtitle: 'Automated perimeter misting circuit documented on this visit.',
          tankLevelPct: null,
          tankGallons: null,
          tankStatusLabel: 'Reservoir Check Scheduled',
          nozzleCount: null,
          scheduleLabels: [],
          zoneLabels: [],
        }}
        live
      />,
    );
    expect(screen.getByText('Reservoir Check Scheduled')).toBeInTheDocument();
    expect(screen.queryByText('Ready')).not.toBeInTheDocument();
    expect(container.querySelector('.sv-wave-shift')).toBeNull();
  });

  it('switches interactive 21-day Bed Bug and Flea lifecycle curve milestones and suppresses when not live', () => {
    const bedBugVisual = {
      family: 'bed_bug',
      eyebrow: '21-Day Elimination Protocol',
      title: 'Three-Stage Bed Bug Clearance Timeline',
      subtitle: 'Interactive treatment cycle tracking.',
      treatedAreas: ['Guest bedroom'],
      checklist: ['Dry bedding on high heat'],
      prepStatus: 'Completed',
      guaranteeBadge: null,
      stages: [
        { id: 'day1', dayLabel: 'Day 1', title: 'Initial Treatment', summary: 'Initial treatment applied.' },
        { id: 'day14', dayLabel: 'Days 10–14', title: 'Egg Hatch & Follow-Up', summary: 'Targets newly hatched nymphs.' },
        { id: 'day21', dayLabel: 'Day 21', title: 'Final Clearance Check', summary: 'Verification inspection.' },
      ],
    };
    const { rerender, container } = render(<SpecialtyReportSection visual={bedBugVisual} live />);
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Initial treatment applied.');

    fireEvent.click(screen.getByRole('tab', { name: /Days 10–14/i }));
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Targets newly hatched nymphs.');

    rerender(
      <SpecialtyReportSection
        visual={{
          family: 'flea',
          eyebrow: 'Flea Lifecycle Break',
          title: 'Adult, Pupae & Follow-Up Emergence Curve',
          subtitle: 'Breaks dormant cocoon cycle.',
          treatedAreas: ['Carpet / rugs'],
          checklist: ['Vacuum daily for 2 weeks'],
          stages: [
            { id: 'today', dayLabel: 'Today', title: 'Adult Knockdown & IGR', summary: 'Adult & IGR applied.' },
            { id: 'days7_14', dayLabel: 'Days 7–14', title: 'Pupae Emergence Window', summary: 'Daily vacuuming vibrates pupae.' },
            { id: 'days14_21', dayLabel: 'Days 14–21', title: 'Readiness & Verification', summary: 'Maintain pet care.' },
          ],
        }}
        live
      />,
    );
    expect(screen.getByText('Vacuum daily for 2 weeks')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Days 7–14/i }));
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Daily vacuuming vibrates pupae.');

    rerender(<SpecialtyReportSection visual={bedBugVisual} live={false} />);
    expect(container.firstChild).toBeNull();
  });
});
