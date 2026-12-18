// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { LawnProgressionSlider, LawnTrendChart, RainLast7DaysChart, WaterIntakeBar } from './LawnReportV2';

afterEach(cleanup);

const THREE_FRAMES = [
  { label: 'Aug 2026', date: '2026-08-10', url: 'https://img/v1.jpg', originalUrl: 'https://img/v1.jpg', lightMatchedUrl: 'https://img/v1-lm.jpg', timeEt: '10:00 AM', lightLabel: 'Overcast', score: 62, isDefaultBaseline: false },
  { label: 'Sep 2026', date: '2026-09-14', url: 'https://img/v2.jpg', originalUrl: 'https://img/v2.jpg', lightMatchedUrl: 'https://img/v2-lm.jpg', timeEt: '3:30 PM', lightLabel: 'Full sun', score: 71, isDefaultBaseline: true },
  { label: 'Oct 2026', date: '2026-10-24', url: 'https://img/v3.jpg', originalUrl: 'https://img/v3.jpg', lightMatchedUrl: 'https://img/v3-lm.jpg', timeEt: '4:11 PM', lightLabel: 'Sun & shadows', score: 84, isDefaultBaseline: false },
];

describe('LawnProgressionSlider smart baseline and light-match toggle', () => {
  it('defaults to the smart same-light baseline visit and lets customers switch to Visit 1', () => {
    render(<LawnProgressionSlider frames={THREE_FRAMES} />);
    const imgs = () => screen.getAllByRole('img').map((el) => el.getAttribute('src'));

    // Defaults to Visit 2 (Sep 2026) light-matched vs Now (Oct 2026) light-matched
    expect(imgs()).toEqual(['https://img/v3-lm.jpg', 'https://img/v2-lm.jpg']);
    expect(screen.getByText(/3:30 PM · Full sun/)).toBeTruthy();
    expect(screen.getByText(/4:11 PM · Sun & shadows/)).toBeTruthy();

    // Switch comparison to Visit 1
    fireEvent.click(screen.getByRole('button', { name: /Visit 1/ }));
    expect(imgs()).toEqual(['https://img/v3-lm.jpg', 'https://img/v1-lm.jpg']);
    expect(screen.getByText(/10:00 AM · Overcast/)).toBeTruthy();
  });

  it('switches between light-matched and untouched originals in 1 tap and hides toggle when gate is off', () => {
    render(<LawnProgressionSlider frames={THREE_FRAMES} />);
    const toggle = screen.getByRole('button', { name: 'View original' });
    fireEvent.click(toggle);
    expect(screen.getAllByRole('img').map((el) => el.getAttribute('src'))).toEqual(['https://img/v3.jpg', 'https://img/v2.jpg']);
    expect(screen.getByRole('button', { name: 'Light-matched' })).toBeTruthy();

    cleanup();
    const darkFrames = THREE_FRAMES.map(({ lightMatchedUrl: _drop, ...rest }) => rest);
    render(<LawnProgressionSlider frames={darkFrames} />);
    expect(screen.queryByRole('button', { name: /View original|Light-matched/ })).toBeNull();
  });

  it('switches to untouched original photos when browser print is triggered on the live report and restores the slider afterward', () => {
    render(<LawnProgressionSlider frames={THREE_FRAMES} />);
    expect(screen.getAllByRole('img').map((el) => el.getAttribute('src'))).toEqual(['https://img/v3-lm.jpg', 'https://img/v2-lm.jpg']);
    fireEvent(window, new Event('beforeprint'));
    expect(screen.getAllByRole('img').map((el) => el.getAttribute('src'))).toEqual(['https://img/v1.jpg', 'https://img/v3.jpg']);
    expect(screen.queryByRole('slider')).toBeNull();
    expect(screen.queryByRole('button', { name: /View original|Light-matched/ })).toBeNull();
    fireEvent(window, new Event('afterprint'));
    expect(screen.getByRole('slider')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'View original' })).toBeTruthy();
    expect(screen.getAllByRole('img').map((el) => el.getAttribute('src'))).toEqual(['https://img/v3-lm.jpg', 'https://img/v2-lm.jpg']);
  });

  it('shows the clearer drag handle and hides the Drag to compare hint once the customer interacts', () => {
    render(<LawnProgressionSlider frames={THREE_FRAMES} />);
    expect(screen.getByTestId('lawn-slider-handle')).toBeTruthy();
    expect(screen.getByTestId('lawn-slider-hint').textContent).toBe('Drag to compare');
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowRight' });
    expect(screen.queryByTestId('lawn-slider-hint')).toBeNull();
  });
});

describe('Lawn charts animate on scroll-in via IntersectionObserver', () => {
  it('holds WaterIntakeBar, RainLast7DaysChart, and LawnTrendChart until intersecting', () => {
    const callbacks = [];
    const OriginalIO = window.IntersectionObserver;
    window.IntersectionObserver = class FakeIO {
      constructor(cb) { this.cb = cb; callbacks.push(cb); }
      observe() {}
      disconnect() {}
    };
    try {
      const { container } = render(
        <>
          <WaterIntakeBar water={{ rainInches: 0.75, irrigationInches: 0.5, targetInches: 1.0, status: 'good' }} />
          <RainLast7DaysChart days={[{ d: 'Mon', in: 0.5 }, { d: 'Tue', in: 0.25 }]} />
          <LawnTrendChart title="Score" points={[{ label: 'Aug', value: 70 }, { label: 'Sep', value: 84 }]} />
        </>,
      );
      const rainBar = container.querySelector('[title="Rain"]');
      const trendLine = container.querySelector('path[stroke-dasharray="1"]');
      expect(rainBar.style.width).toBe('0%');
      expect(trendLine.getAttribute('stroke-dashoffset')).toBe('1');

      callbacks.forEach((cb) => cb([{ isIntersecting: true }]));
      // React flushes via fireEvent/rerender or act — use act-like flush via clicking a rain bar
      fireEvent.click(screen.getByRole('button', { name: /Mon:/ }));
      expect(rainBar.style.width).not.toBe('0%');
      expect(trendLine.getAttribute('stroke-dashoffset')).toBe('0');
    } finally {
      window.IntersectionObserver = OriginalIO;
    }
  });

  it('disables chart transitions and settles offscreen charts immediately on beforeprint', () => {
    const OriginalIO = window.IntersectionObserver;
    window.IntersectionObserver = class NeverIO {
      observe() {}
      disconnect() {}
    };
    try {
      const { container } = render(
        <>
          <WaterIntakeBar water={{ rainInches: 0.75, irrigationInches: 0.5, targetInches: 1.0, status: 'good' }} />
          <RainLast7DaysChart days={[{ d: 'Mon', in: 0.5 }, { d: 'Tue', in: 0.25 }]} />
          <LawnTrendChart title="Score" points={[{ label: 'Aug', value: 70 }, { label: 'Sep', value: 84 }]} />
        </>,
      );
      const rainBar = container.querySelector('[title="Rain"]');
      const irrBar = container.querySelector('[title="Irrigation"]');
      const trendLine = container.querySelector('path[stroke-dasharray="1"]');
      const trendArea = container.querySelector('path[fill^="url(#"]');
      expect(rainBar.style.width).toBe('0%');
      expect(trendLine.getAttribute('stroke-dashoffset')).toBe('1');

      fireEvent(window, new Event('beforeprint'));
      expect(rainBar.style.width).not.toBe('0%');
      expect(rainBar.style.transition).toBe('none');
      expect(irrBar.style.transition).toBe('none');
      expect(trendLine.getAttribute('stroke-dashoffset')).toBe('0');
      expect(trendLine.style.transition).toBe('none');
      expect(trendArea.style.transition).toBe('none');
    } finally {
      window.IntersectionObserver = OriginalIO;
    }
  });
});
