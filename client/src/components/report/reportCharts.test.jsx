// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { mowingTrendHeadline, rainHeadline, scoreHistoryHeadline, waterGapHeadline, waterWeekHeadline } from './chartHeadlines';
import { PressureHistoryChart } from './GaugePrimitives';
import { LawnTrends, MowingHeightGauge, RainLast7DaysChart, WaterIntakeBar, trendDateIndices } from './lawnV2/LawnReportV2';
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

  it('writes each headline from the numbers, and claims nothing it cannot show', () => {
    expect([-0.9, -0.25, 0, 0.25, 0.6].map(waterGapHeadline)).toEqual([
      'Water was 0.9" below the weekly target', 'Water was on the weekly target', 'Water was on the weekly target',
      'Water was on the weekly target', 'Water was 0.6" above the weekly target',
    ]);
    expect(waterWeekHeadline({ status: 'low' })).toBe('Water was below the weekly target');
    expect(waterWeekHeadline({ status: 'low', scheduleOnFile: false })).toBeNull();
    expect(waterWeekHeadline({ status: 'rain_covered' })).toBeNull();
    expect([2.6, 3.5, 4, 4.5].map((h) => mowingTrendHeadline(h, [3.5, 4]))).toEqual([
      'Your grass was 0.9" shorter than ideal', 'Your grass was at an ideal height', 'Your grass was at an ideal height', 'Your grass was 0.5" taller than ideal',
    ]);
    expect(mowingTrendHeadline(3.8, null)).toBe('Your grass was last measured at 3.8"');
    expect([[0, 0], [1, 0], [1, 2]].map(rainHeadline)).toEqual(['No rain in the last 2 days', 'Rain fell on 1 of the last 2 days', 'Rain fell on all of the last 2 days']);
    expect([[4.5, 0], [1, 3], [3, 3.02]].map(([a, b]) => scoreHistoryHeadline(a, b))).toEqual(['The score fell from 4.5 to 0', 'The score rose from 1 to 3', 'The score is 3, the same as where it started']);
  });

  it('opens each lawn chart with its point, names the chart under it and does not repeat the status', () => {
    render(<div>
      <WaterIntakeBar water={{ rainInches: 0.4, irrigationInches: 0.3, targetInches: 1.2, status: 'low', scheduleOnFile: true }} />
      <RainLast7DaysChart days={[{ d: 'Mon', in: 0.4 }, { d: 'Tue', in: 0 }]} />
      <MowingHeightGauge mowing={{ measuredHeightInches: 2.6, idealMinInches: 3.5, idealMaxInches: 4, status: 'too_short' }} />
    </div>);
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Water was below the weekly target', 'Rain fell on 1 of the last 2 days', 'Your grass is a bit short',
    ]);
    ['Water This Week', 'Rain in Your Area, Last 7 Days', 'Mowing Height'].forEach((name) => expect(screen.getByText(name)).toBeTruthy());
    ['Below target', 'A bit short'].forEach((tag) => expect(screen.queryByText(tag)).toBeNull());
  });
});
