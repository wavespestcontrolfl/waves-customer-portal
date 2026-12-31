// @vitest-environment jsdom
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ScheduleStatusTicker, { ScheduleStatusBar } from './ScheduleStatusTicker';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('ScheduleStatusTicker', () => {
  it('adds the rest of the day totals and keeps the finish time current', () => {
    vi.useFakeTimers({ now: new Date('2026-07-15T17:43:00Z') });
    const { container } = render(<ScheduleStatusTicker totals={{ doneCount: 1, leftCount: 1 }}
      plan={{ range: { totalCount: 3, totalMin: 105, revenue: 970.3, services: [{ status: 'confirmed', estimatedDuration: 85 }] }, today: true }} />);
    const labels = [...container.querySelectorAll('[data-ticker-primary="true"] .schedule-status-item')].map((el) => el.textContent);
    expect(labels).toEqual(['1 done', '1 left', '3 services', '~1h 45m total', 'ETA 3:08 PM', '$970.30 revenue']);
    for (let i = 0; i < 6; i += 1) act(() => { vi.advanceTimersByTime(60000); });
    expect(container.querySelector('[data-ticker-primary="true"]')).toHaveTextContent('ETA 3:14 PM');
  });

  it('combines weather and route totals into one continuously scrolling ticker where every item has an icon and uniform weight', () => {
    const { container } = render(
      <ScheduleStatusTicker
        weather={{
          weatherTemp: 57,
          windSpeed: 5,
          rainProbability: 0,
          sprayStatus: 'GO',
          zoneRainAlerts: [['sarasota', 60]],
          zoneLabels: { sarasota: 'Sarasota' },
        }}
        totals={{
          doneCount: 1,
          leftCount: 5,
          openHoursCount: 3,
          driveLabel: '~1h 15m',
        }}
      />,
    );

    const ticker = container.querySelector('[data-status-ticker="true"]');
    expect(ticker).not.toBeNull();
    expect(ticker.querySelector('strong')).toBeNull();

    const primary = ticker.querySelector('[data-ticker-primary="true"]');
    const clone = ticker.querySelector('[data-ticker-clone="true"]');
    expect(primary).not.toBeNull();
    expect(clone).not.toBeNull();
    expect(clone).toHaveAttribute('aria-hidden', 'true');

    const expectedLabels = [
      '57°F',
      '5 mph',
      '0% rain',
      'Spray: Go',
      'Sarasota 60%',
      '1 done',
      '5 left',
      '3 open hrs',
      '~1h 15m driving',
    ];
    const items = [...primary.querySelectorAll('.schedule-status-item')];
    expect(items.map((el) => el.textContent)).toEqual(expectedLabels);
    for (const item of items) {
      expect(item.querySelector('svg')).not.toBeNull();
      expect(item).not.toHaveClass('uppercase');
    }
    expect(within(primary).getByText('Sarasota 60%').closest('.schedule-status-item')).toHaveClass('text-alert-fg');

    // Duplicate group mirrors the exact same items for a seamless infinite loop.
    expect([...clone.querySelectorAll('.schedule-status-item')].map((el) => el.textContent)).toEqual(expectedLabels);
  });

  it('pauses on pointer down and keyboard activation, and resumes on release or blur', () => {
    const { container } = render(
      <ScheduleStatusTicker
        weather={{ weatherTemp: 57, windSpeed: 5, rainProbability: 0, sprayStatus: 'CHECK WIND' }}
        totals={{ doneCount: 0, leftCount: 2, openHoursCount: 1, driveLabel: null }}
      />,
    );
    const ticker = container.querySelector('[data-status-ticker="true"]');
    expect(ticker).toHaveAttribute('tabindex', '0');
    expect(ticker).not.toHaveAttribute('data-paused');

    fireEvent.pointerDown(ticker);
    expect(ticker).toHaveAttribute('data-paused', 'true');
    fireEvent.pointerUp(ticker);
    expect(ticker).not.toHaveAttribute('data-paused');

    fireEvent.pointerDown(ticker);
    expect(ticker).toHaveAttribute('data-paused', 'true');
    fireEvent.pointerCancel(ticker);
    expect(ticker).not.toHaveAttribute('data-paused');

    fireEvent.keyDown(ticker, { key: ' ' });
    expect(ticker).toHaveAttribute('data-paused', 'true');
    fireEvent.keyDown(ticker, { key: 'Enter' });
    expect(ticker).not.toHaveAttribute('data-paused');

    fireEvent.keyDown(ticker, { key: ' ' });
    expect(ticker).toHaveAttribute('data-paused', 'true');
    fireEvent.blur(ticker);
    expect(ticker).not.toHaveAttribute('data-paused');
  });

  it('renders desktop ScheduleStatusBar with icons on every weather metric and no duplicate loop copy', () => {
    const { container } = render(
      <ScheduleStatusBar
        weather={{ weatherTemp: 57, windSpeed: 5, rainProbability: 10, sprayStatus: 'HOLD' }}
      />,
    );
    const bar = container.querySelector('[data-testid="schedule-weather-bar"]');
    expect(bar).not.toBeNull();
    expect(bar.querySelector('[data-ticker-clone="true"]')).toBeNull();
    const items = [...bar.querySelectorAll('.schedule-status-item')];
    expect(items.map((el) => el.textContent)).toEqual(['57°F', '5 mph', '10% rain', 'Spray: Hold']);
    for (const item of items) {
      expect(item.querySelector('svg')).not.toBeNull();
    }
    expect(items[3]).toHaveClass('text-alert-fg');
  });

  it('preserves light-mode alert/caution colors, border-box sizing, and reduced-motion swipe fallback in CSS', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/components/schedule/phoneSchedule.css'), 'utf8');
    expect(css).toMatch(/\.schedule-status-ticker\s*\{[^}]*box-sizing:\s*border-box;/);
    expect(css).toMatch(/\.schedule-status-item--alert\s*\{\s*color:\s*#c8312f;/);
    expect(css).toMatch(/\.schedule-status-item--caution\s*\{\s*color:\s*#b45309;/);
    // A tap leaves :focus and :hover behind on a phone; neither may stop the ticker.
    expect(css).not.toMatch(/\.schedule-status-ticker:focus(-within)? /);
    expect(css).toMatch(/@media \(hover: hover\) \{\s*\.schedule-status-ticker:hover/);
    expect(css).toMatch(/@keyframes schedule-status-ticker-scroll/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.schedule-status-ticker__track\s*\{\s*animation:\s*none;/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.schedule-status-ticker__clone\s*\{\s*display:\s*none;/);
  });
});
