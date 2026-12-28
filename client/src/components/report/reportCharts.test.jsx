// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PressureHistoryChart } from './GaugePrimitives';
import { LawnTrends, MowingHeightGauge, trendDateIndices } from './lawnV2/LawnReportV2';
import { LifecycleCurveVisual, WavesMisterVisual } from './specialtyV2/SpecialtyVisualsPrimitives';
import { HabitatShieldVisual, PalmInjectionVisual } from './specialtyV2/SpecialtyRemainingPrimitives';

afterEach(cleanup);

describe('customer report charts', () => {
  it('prints only the visit dates that fit, always with the latest, and the tapped one', () => {
    for (const count of [2, 3, 5, 7, 12, 26]) {
      const shown = trendDateIndices(count, 276);
      expect(shown).toContain(count - 1);
      shown.slice(1).forEach((at, n) => expect(((at - shown[n]) * 276) / (count - 1)).toBeGreaterThanOrEqual(68));
    }
    expect(trendDateIndices(5, 276)).toEqual([0, 1, 2, 3, 4]);
    expect(trendDateIndices(26, 276, 24)).toContain(24);
  });

  it('puts the latest figure under its point when the line comes down to it', () => {
    const { container } = render(<LawnTrends trends={{ waterGap: [{ label: 'Oct 1', value: 1 }, { label: 'Nov 1', value: -1 }] }} />);
    const figure = [...container.querySelectorAll('svg text')].find((t) => t.textContent === '-1"');
    const point = container.querySelectorAll('svg circle[role="button"]')[1];
    expect(Number(figure.getAttribute('y'))).toBeGreaterThan(Number(point.getAttribute('cy')));
  });

  it('puts the word Ideal under the ideal range', () => {
    render(<MowingHeightGauge mowing={{ measuredHeightInches: 2.6, idealMinInches: 3.5, idealMaxInches: 4 }} />);
    expect(screen.getByText('Ideal').style.left).toBe('62.5%'); // 3.75 of a 0 to 6 inch scale
  });

  it('shows days when visits in the score history share a month', () => {
    render(<PressureHistoryChart history={[['2026-12-02', 5], ['2026-12-11', 3], ['2026-12-20', 1]].map(([serviceDate, score]) => ({ serviceDate, score }))} />);
    ['Dec 2', 'Dec 11', 'Dec 20'].forEach((day) => expect(screen.getByText(day)).toBeTruthy());
  });

  it('gives every line and dot in the specialty drawings a color', () => {
    const visuals = [
      <LifecycleCurveVisual key="a" visual={{ stages: [{ id: 'a', dayLabel: 'Day 1', title: 'Contact', summary: 'x' }] }} />,
      <WavesMisterVisual key="b" visual={{ tankLevelPct: 50, tankStatusLabel: 'Tank level' }} />,
      <PalmInjectionVisual key="c" visual={{ title: 'Palm' }} />,
      <HabitatShieldVisual key="d" visual={{ title: 'Yard' }} />,
    ];
    const { container } = render(<div>{visuals}</div>);
    const shapes = [...container.querySelectorAll('.sv-visual-stage svg:not(.lucide) :is(path, circle, line)')];
    expect(shapes.length).toBeGreaterThan(8);
    shapes.forEach((shape) => {
      const paints = [shape.getAttribute('fill'), shape.getAttribute('stroke')].filter((paint) => paint && paint !== 'none');
      expect(paints.length, shape.outerHTML).toBeGreaterThan(0);
    });
  });
});
