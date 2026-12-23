// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { LawnTrendChart, RainLast7DaysChart, WaterIntakeBar } from './LawnReportV2';

afterEach(cleanup);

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
          <LawnTrendChart title="Mowing Height" points={[{ label: 'Aug', value: 70 }, { label: 'Sep', value: 84 }]} />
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
          <LawnTrendChart title="Mowing Height" points={[{ label: 'Aug', value: 70 }, { label: 'Sep', value: 84 }]} />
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
