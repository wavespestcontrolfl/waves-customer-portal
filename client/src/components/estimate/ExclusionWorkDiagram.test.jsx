// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import ExclusionWorkDiagram, { hasExclusionStudio } from './ExclusionWorkDiagram';

afterEach(cleanup);

const SAMPLE_STUDIO = {
  address: '4120 Palm Breeze Ln, Bradenton, FL 34205',
  imageUrl: 'https://www.mymanatee.org/gisimg/rest/services/2026/AERIAL_2026_RGB/ImageServer/exportImage?f=image',
  imageYear: 2026,
  imageLabel: 'Manatee County 2026 (3-inch)',
  runs: [
    { id: 'r1', kind: 'barrel_eave', feet: 40, source: 'tape_laser', points: [{ x: 0.2, y: 0.25 }, { x: 0.78, y: 0.25 }] },
    { id: 'r2', kind: 'mesh_soft', feet: 12.5, source: 'aerial', points: [{ x: 0.2, y: 0.72 }, { x: 0.55, y: 0.72 }] },
  ],
  pins: [
    { n: 1, x: 0.3, y: 0.3, category: 'roof_high_point', label: 'Seal roof return gap above garage', photoUrl: '/api/estimates/exclusion-photo/11111111-1111-4111-8111-111111111111/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg' },
    { n: 2, x: 0.32, y: 0.32, category: 'tile_high_bird_box', label: 'Install tile bird box at front eave' },
    { n: 3, x: 0.65, y: 0.65, category: 'advisory', label: 'Trim oak branch touching soffit' },
  ],
};

describe('ExclusionWorkDiagram (shared Glass + Field PDF component)', () => {
  it('renders aerial overlay, measured work drawing, numbered pins separating advisory notes, and photo proof strip across variants', () => {
    expect(hasExclusionStudio(null)).toBe(false);
    expect(hasExclusionStudio(SAMPLE_STUDIO)).toBe(true);

    for (const variant of ['card', 'document']) {
      cleanup();
      const { getByTestId, getAllByText } = render(
        <ExclusionWorkDiagram studio={SAMPLE_STUDIO} address={SAMPLE_STUDIO.address} variant={variant} />,
      );
      const root = getByTestId(variant === 'document' ? 'doc-exclusion-diagram' : 'exclusion-work-diagram');
      expect(root).toHaveTextContent('Barrel Eave: 40 ft');
      expect(root).toHaveTextContent('Soft Mesh: 12.5 ft');
      expect(root).toHaveTextContent('2 confirmed entry points');
      expect(root).toHaveTextContent('1 site note');
      expect(getAllByText('40 ft').length).toBeGreaterThanOrEqual(2); // Aerial SVG + Measured Drawing SVG
      expect(getByTestId('exclusion-diagram-pin-list')).toHaveTextContent('Seal roof return gap above garage');
      expect(getByTestId('exclusion-diagram-pin-list')).toHaveTextContent('Site note: Trim oak branch touching soffit');
      expect(getByTestId('exclusion-photo-proof-strip')).toHaveTextContent('#1');
    }
  });

  it('degrades gracefully on broken aerial or proof photo and reports both through onImageError', () => {
    const errors = [];
    const { container, getByTestId } = render(
      <ExclusionWorkDiagram studio={SAMPLE_STUDIO} address={SAMPLE_STUDIO.address} variant="card" onImageError={() => errors.push('err')} />,
    );
    const img = container.querySelector('img[alt*="Aerial exclusion plan"]');
    expect(img).toBeTruthy();
    fireEvent.error(img);
    expect(container.querySelector('img[alt*="Aerial exclusion plan"]')).toBeNull();
    const proofImg = container.querySelector('img[alt*="Entry point #1"]');
    expect(proofImg).toBeTruthy();
    fireEvent.error(proofImg);
    expect(container.querySelector('img[alt*="Entry point #1"]')).toBeNull();
    expect(errors).toHaveLength(2);
    // Measured work drawing still renders all runs and pins cleanly
    expect(getByTestId('exclusion-work-diagram')).toHaveTextContent('Measured work drawing');
    expect(getByTestId('exclusion-diagram-pin-list')).toHaveTextContent('Install tile bird box at front eave');
  });
});
