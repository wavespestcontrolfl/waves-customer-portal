// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ProgressSliderCard from './ProgressSliderCard';

afterEach(cleanup);

const frame = (n, label, extra = {}) => ({
  label, date: `2026-1${n}-09`, url: `v${n}.jpg`, originalUrl: `v${n}.jpg`, lightMatchedUrl: `v${n}-lm.jpg`, isDefaultBaseline: false, ...extra,
});
const FRAMES = [
  frame(0, 'Oct 9', { timeEt: '10:00 AM', lightLabel: 'Overcast' }),
  frame(1, 'Nov 9', { timeEt: '3:30 PM', lightLabel: 'Full sun', isDefaultBaseline: true }),
  frame(2, 'Dec 9', { timeEt: '4:11 PM', lightLabel: 'Sun & shadows' }),
];
const show = (frames, rest = {}) => render(<ProgressSliderCard slider={{ subject: 'lawn', note: null, frames, ...rest }} />);
const shown = () => screen.getAllByRole('img').map((el) => el.getAttribute('src'));

describe('ProgressSliderCard', () => {
  it('opens on the flagged earlier photo, shows both dates, and lets the customer pick another', () => {
    show(FRAMES);
    expect(shown()).toEqual(['v2-lm.jpg', 'v1-lm.jpg']);
    expect(screen.getByText('Drag the slider to compare your lawn across visits.')).toBeTruthy();
    expect(screen.getByText('Nov 9 · 3:30 PM · Full sun')).toBeTruthy();
    expect(screen.getByText('Dec 9 · 4:11 PM · Sun & shadows')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Oct 9' }));
    expect(shown()).toEqual(['v2-lm.jpg', 'v0-lm.jpg']);
  });

  it('shows the light-matched picture on both photos or on neither', () => {
    show(FRAMES);
    fireEvent.click(screen.getByRole('button', { name: 'View original' }));
    expect(shown()).toEqual(['v2.jpg', 'v1.jpg']);
    cleanup();
    show([FRAMES[1], { ...FRAMES[2], lightMatchedUrl: undefined }]);
    expect(shown()).toEqual(['v2.jpg', 'v1.jpg']);
    expect(screen.queryByRole('button', { name: /View original|Light-matched/ })).toBeNull();
  });

  it('one visit is one photo marked as the starting point, with nothing to drag', () => {
    show([FRAMES[2]]);
    expect(shown()).toEqual(['v2.jpg']);
    expect(screen.getByText('Your starting point')).toBeTruthy();
    expect(screen.queryByRole('slider')).toBeNull();
    expect(screen.queryByText(/Drag/)).toBeNull();
  });

  it('prints the two untouched photos side by side, then brings the slider back', () => {
    show(FRAMES);
    fireEvent(window, new Event('beforeprint'));
    expect(shown()).toEqual(['v1.jpg', 'v2.jpg']);
    expect(screen.queryByRole('slider')).toBeNull();
    fireEvent(window, new Event('afterprint'));
    expect(screen.getByRole('slider')).toBeTruthy();
  });

  it('moves with the keyboard and drops the hint after the first move', () => {
    show(FRAMES);
    const slider = screen.getByRole('slider');
    expect(screen.getByTestId('progress-slider-hint').textContent).toBe('Drag to compare');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider.getAttribute('aria-valuenow')).toBe('55');
    expect(screen.queryByTestId('progress-slider-hint')).toBeNull();
    fireEvent.keyDown(slider, { key: 'End' });
    expect(slider.getAttribute('aria-valuenow')).toBe('100');
  });

  it('prints the note it is given, names plants on a tree report, and is absent without photos', () => {
    show(FRAMES, { subject: 'plants', note: 'A note.' });
    expect(screen.getByText('A note.')).toBeTruthy();
    expect(screen.getByText('Drag the slider to compare your plants across visits.')).toBeTruthy();
    cleanup();
    expect(show([]).container.innerHTML).toBe('');
    expect(render(<ProgressSliderCard />).container.innerHTML).toBe('');
  });
});
