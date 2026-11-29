// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BarrierShieldSvg,
  FourteenDayTimeline,
  ProtectionStreakChip,
  TechCareStrip,
  VisitProgressRing,
} from './LivingVisuals';
import PestReportV2Section from '../pestV2/PestReportV2Section';
import CockroachReportV2Section from '../cockroachV2/CockroachReportV2Section';
import MarkedPhotoCard from '../MarkedPhotoCard';

afterEach(() => cleanup());

const STAGES = [
  { key: 'days_1_2', label: 'Today (Dry)', heading: 'Days 1–2', body: 'Exterior barrier locks in as treated areas dry.' },
  { key: 'days_3_7', label: 'Days 3–7', heading: 'Days 3–7', body: 'Brief sightings are normal as pests cross the barrier.' },
  { key: 'days_8_14', label: 'Days 8–14+', heading: 'Days 8–14+', body: 'Outdoor pressure drops steadily over the next two weeks.' },
];

describe('Wave 2 Living Visuals kit', () => {
  it('honors prefers-reduced-motion and @media print in livingVisuals.css', () => {
    const css = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/report/livingVisuals/livingVisuals.css'),
      'utf8',
    );
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('@media print');
    expect(css).toContain('min-height: 44px');
  });

  it('renders BarrierShieldSvg across home, yard, and station variants and disables live class when live=false', () => {
    for (const variant of ['home', 'yard', 'station']) {
      cleanup();
      const { container, rerender } = render(<BarrierShieldSvg variant={variant} tone="good" live />);
      expect(container.querySelector('svg')).toHaveClass('wv-live');
      rerender(<BarrierShieldSvg variant={variant} tone="attention" live={false} />);
      expect(container.querySelector('svg')).not.toHaveClass('wv-live');
    }
  });

  it('renders VisitProgressRing with >=14px text and omits when current/total is missing', () => {
    const { container, rerender } = render(<VisitProgressRing current={2} total={3} label="Knockdown progress" live />);
    const svg = container.querySelector('svg[role="img"]');
    expect(svg).toHaveAttribute('aria-label', 'Knockdown progress: 2 of 3');
    const text = svg.querySelector('text');
    expect(text).toHaveTextContent('2/3');
    expect(Number(text.getAttribute('font-size'))).toBeGreaterThanOrEqual(14);

    rerender(<VisitProgressRing current={0} total={3} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows ProtectionStreakChip only for 2+ completed visits', () => {
    const { container, rerender } = render(
      <ProtectionStreakChip streak={{ completedVisits: 1, label: '1 visit cared for by Waves' }} />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <ProtectionStreakChip streak={{ completedVisits: 6, label: '6 visits · 18 months cared for by Waves' }} />,
    );
    expect(screen.getByTestId('protection-streak-chip')).toHaveTextContent('6 visits · 18 months cared for by Waves');
  });

  it('renders TechCareStrip with photo fallback and worst-case long technician names', () => {
    const longName = 'Bartholomew-Alexandrovich Montgomery-Fitzwilliam-Sarasota';
    const { container } = render(
      <TechCareStrip
        techCare={{
          name: longName,
          photoUrl: 'https://cdn.example.com/broken.jpg',
          verifiedLine: 'FDACS Applicator Verified',
          memberBadge: 'WaveGuard Gold Member',
        }}
      />,
    );
    expect(screen.getByTestId('tech-care-strip')).toHaveTextContent(`${longName} · Waves Pest Control`);
    expect(screen.getByTestId('tech-care-strip')).toHaveTextContent('FDACS Applicator Verified · WaveGuard Gold Member');
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    fireEvent.error(img);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.wv-tech-avatar')).toHaveTextContent('B');
  });

  it('switches stages interactively with roving keyboard focus and prints all stages on print prop or beforeprint', () => {
    const { rerender } = render(<FourteenDayTimeline stages={STAGES} print={false} />);
    const tab1 = screen.getByRole('tab', { name: 'Today (Dry)' });
    const tab2 = screen.getByRole('tab', { name: 'Days 3–7' });
    const tab3 = screen.getByRole('tab', { name: 'Days 8–14+' });
    expect(tab1).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Exterior barrier locks in');

    tab1.focus();
    fireEvent.keyDown(tab1, { key: 'ArrowRight' });
    expect(tab2).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(tab2);
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Brief sightings are normal');

    fireEvent.keyDown(document.activeElement, { key: 'ArrowRight' });
    expect(tab3).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(tab3);
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Outdoor pressure drops steadily');

    fireEvent.keyDown(document.activeElement, { key: 'Home' });
    expect(tab1).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(tab1);

    fireEvent.keyDown(document.activeElement, { key: 'End' });
    expect(tab3).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(tab3);

    // Live browser printing (Cmd+P / window.print()) expands every stage via beforeprint
    // and restores the interactive tabs (keeping the selected tab) on afterprint.
    fireEvent(window, new Event('beforeprint'));
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByText(/Exterior barrier locks in/)).toBeInTheDocument();
    expect(screen.getByText(/Brief sightings are normal/)).toBeInTheDocument();
    expect(screen.getByText(/Outdoor pressure drops steadily/)).toBeInTheDocument();

    fireEvent(window, new Event('afterprint'));
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Days 8–14+' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Outdoor pressure drops steadily');

    rerender(<FourteenDayTimeline stages={STAGES} print />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByText(/Exterior barrier locks in/)).toBeInTheDocument();
  });

  it('integrates PestReportV2Section and CockroachReportV2Section with living visuals', () => {
    render(
      <PestReportV2Section
        mode="live"
        data={{
          status: { key: 'protected', label: 'Protected', tone: 'good' },
          statusSummary: 'Exterior barrier is active.',
          protectionStreak: { completedVisits: 4, label: '4 visits · 12 months cared for by Waves' },
          techCareCard: { name: 'Adam', verifiedLine: 'FDACS Applicator Verified' },
          fourteenDayTimeline: STAGES,
        }}
      />,
    );
    expect(screen.getByTestId('protection-streak-chip')).toBeInTheDocument();
    expect(screen.getByTestId('tech-care-strip')).toHaveTextContent('Adam · Waves Pest Control');
    expect(screen.getByRole('tab', { name: 'Today (Dry)' })).toBeInTheDocument();

    cleanup();
    render(
      <CockroachReportV2Section
        mode="live"
        data={{
          status: { key: 'improving', label: 'Activity dropping', tone: 'good' },
          statusSummary: 'Follow-up bait refreshed.',
          program: { treatmentNumber: 2, treatmentsTotal: 3 },
          techCareCard: { name: 'Adam' },
        }}
      />,
    );
    expect(screen.getByRole('img', { name: 'Knockdown treatment progress: 2 of 3' })).toBeInTheDocument();
    expect(screen.getByTestId('tech-care-strip')).toHaveTextContent('Adam · Waves Pest Control');
  });

  it('lets live MarkedPhotoCard toggle legend kind highlights without ever displaying a pin count', () => {
    const marked = {
      photoId: 'mp-live',
      url: 'https://cdn.example.com/wall.jpg',
      captionKey: 'foamPoints',
      legend: [
        { kind: 'foam_injection', label: 'Drilled & foamed' },
        { kind: 'wood_treatment', label: 'Wood treated' },
      ],
      marks: [
        { n: 1, x: 0.2, y: 0.3, kind: 'foam_injection', label: 'Drilled & foamed' },
        { n: 2, x: 0.7, y: 0.6, kind: 'wood_treatment', label: 'Wood treated' },
      ],
    };
    const { container } = render(<MarkedPhotoCard marked={marked} live />);
    const foamBtn = screen.getByRole('button', { name: 'Drilled & foamed' });
    const woodBtn = screen.getByRole('button', { name: 'Wood treated' });
    expect(foamBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(foamBtn);
    expect(foamBtn).toHaveAttribute('aria-pressed', 'true');
    expect(woodBtn).toHaveAttribute('aria-pressed', 'false');
    // Strictly zero pin counts in legend or copy.
    expect(container.textContent).not.toMatch(/\b2\s+(?:points|marks|pins)\b/i);
  });
});
