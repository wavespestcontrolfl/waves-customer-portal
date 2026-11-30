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

  it('renders all 8 Phase 4B specialty visuals with >=14px SVG text and FL Rule 5E-14.151 honey bee guidance', () => {
    const samples = [
      {
        family: 'palm_injection',
        inspectionOnly: false,
        eyebrow: 'Trunk Vascular Delivery',
        title: 'Systemic Palm Uptake & Canopy Care',
        subtitle: 'Targeted trunk delivery supports frond vigor.',
        palmsServiced: 4,
        speciesLabel: 'Sabal palm',
        palmCondition: 'Good',
        observations: ['Firm spear leaf'],
        treatedAreas: ['Entry palms'],
        workCompleted: ['Palm injection completed'],
        checklist: ['Avoid over-pruning'],
      },
      {
        family: 'termite_liquid_foam',
        subtype: 'foam_borate',
        inspectionOnly: false,
        eyebrow: 'Structural Barrier Protection',
        title: 'Perimeter Soil & Wood Framing Shield',
        subtitle: 'Wood treatment reinforces documented framing.',
        targetTermite: 'Drywood termites',
        methodLabel: 'Wood treatment',
        treatedAreas: ['Attic framing'],
        scopeNote: 'Report observations cover accessible treated zones only.',
      },
      {
        family: 'stinging_insects',
        subtype: 'honey_bee_referral',
        inspectionOnly: true,
        eyebrow: 'FL Rule 5E-14.151 Triage',
        title: 'Honey Bee Live-Removal & Eligibility Review',
        subtitle: 'Honey bees are eligible for live removal via fdacs.gov.',
        followupWindow: 'FDACS-registered beekeeper directory: fdacs.gov',
        treatedAreas: ['North eave'],
        checklist: ['Consult an FDACS-registered beekeeper at fdacs.gov.'],
      },
      {
        family: 'lawn_specialty_addons',
        subtype: 'aeration_topdress',
        inspectionOnly: false,
        eyebrow: 'Soil & Root Exchange',
        title: 'Core Aeration & Turf Recovery Profile',
        subtitle: 'Relieves soil compaction for deeper root growth.',
        treatedAreas: ['Front lawn'],
        checklist: ['Maintain normal watering cycles.'],
      },
      {
        family: 'tick_control',
        inspectionOnly: false,
        eyebrow: 'Tick Barrier Defense',
        title: 'Perimeter & Shaded Edge Tick Shield',
        subtitle: 'Targeted tick control applied across shaded turf edges.',
        treatedAreas: ['Fence edge'],
        defaultGuidance: ['Trim tall brush along borders.'],
      },
      {
        family: 'fire_ants',
        inspectionOnly: false,
        eyebrow: 'Colony Bait & Mound Control',
        title: 'Broadcast & Active Mound Protection',
        subtitle: 'Granular bait transfer from outside inward.',
        treatedAreas: ['Back lawn'],
        checklist: ['Leave treated mounds undisturbed.'],
      },
      {
        family: 'non_wdo_inspection',
        inspectionOnly: true,
        eyebrow: 'Diagnostic Walkthrough',
        title: 'Accessible Zone Inspection Summary',
        subtitle: 'Visual inspection across accessible zones.',
        treatedAreas: ['Garage', 'Attic entry'],
        observations: ['Past evidence only'],
        limitations: ['Locked shed'],
        checklist: ['Seal entry gaps'],
      },
      {
        family: 'one_time_and_event',
        subtype: 'mosquito_event',
        inspectionOnly: false,
        eyebrow: 'Event Comfort Preparation',
        title: 'Outdoor Gathering Zone Shield',
        subtitle: 'Resting foliage addressed prior to your outdoor gathering.',
        treatedAreas: ['Lanai exterior'],
        observations: ['Calm conditions'],
        checklist: ['Empty standing water weekly'],
      },
    ];

    for (const sample of samples) {
      const { container, unmount } = render(<SpecialtyReportSection visual={sample} live />);
      expect(screen.getByText(sample.title)).toBeInTheDocument();
      for (const textNode of container.querySelectorAll('svg text')) {
        expect(Number(textNode.getAttribute('font-size'))).toBeGreaterThanOrEqual(14);
      }
      unmount();
    }
  });
});
