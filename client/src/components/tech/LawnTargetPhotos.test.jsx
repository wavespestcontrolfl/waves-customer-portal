// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import LawnTargetPhotos from './LawnTargetPhotos';

const photo = (id) => ({ id, caption: 'From above', author: 'Pat Sample, iNaturalist', license: 'CC BY 4.0', licenseUrl: 'https://example.com/l', source: 'https://example.com/s' });
const TARGETS = [{ name: 'Dollarweed', photo: photo('dollarweed-1') }, { name: 'Doveweed', photo: photo('doveweed-1') }, { name: 'Clover', photo: null }];

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('what a lawn product treats', () => {
  test('its photos open in a pop-up with every name; one opens alone with its credit, and the X goes back one step', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    const picked = vi.fn();
    render(<div onClick={picked}><LawnTargetPhotos name="Celsius" targets={TARGETS} /></div>);
    fireEvent.click(screen.getByRole('button', { name: 'What Celsius treats' }));
    expect(screen.getByRole('dialog', { name: 'Celsius' }).textContent).toContain('Clover');
    fireEvent.click(screen.getByRole('button', { name: 'Doveweed' }));
    expect(screen.getByRole('dialog', { name: 'Doveweed' }).textContent).toContain('Photo: Pat Sample, iNaturalist');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('dialog', { name: 'Celsius' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('the pop-up is above the full-screen sheet it opens from', () => {
    const sheet = Number(readFileSync('src/styles/tech-workflow.css', 'utf8').match(/\.tech-visit-overlay--stacked \{ z-index: (\d+)/)[1]);
    render(<LawnTargetPhotos name="Celsius" targets={TARGETS} />);
    fireEvent.click(screen.getByRole('button', { name: 'What Celsius treats' }));
    const layers = [];
    for (let el = screen.getByRole('dialog'); el; el = el.parentElement) layers.push(Number(el.style.zIndex) || 0);
    expect(Math.max(...layers)).toBeGreaterThan(sheet);
  });

  test('a product with no photo to show has nothing to tap', () => {
    const { container, rerender } = render(<LawnTargetPhotos name="Dylox" targets={[]} />);
    rerender(<LawnTargetPhotos name="Dylox" targets={[{ name: 'Clover', photo: null }]} />);
    expect(container.firstChild).toBeNull();
  });
});
