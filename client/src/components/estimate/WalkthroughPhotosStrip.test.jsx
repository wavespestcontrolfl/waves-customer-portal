// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
afterEach(cleanup);
import WalkthroughPhotosStrip, {
  groupWalkthroughPhotos,
  shouldSuppressGenericIntelligenceCard,
  documentWalkthroughItems,
  walkthroughPageState,
} from './WalkthroughPhotosStrip';

describe('groupWalkthroughPhotos and suppression rules', () => {
  const sampleBlock = {
    items: [
      { id: 'p1', serviceKey: 'lawn_care', title: 'Thin side turf', finding: 'Damp soil beside fence.', protocolNote: 'Seasonal disease care.', imageUrl: 'https://cdn.example/1.jpg' },
      { id: 'p2', serviceKey: 'tree_shrub', title: 'Foxtail fronds', finding: 'Potassium yellowing on lower fronds.', protocolNote: 'Targeted micronutrient drench.', imageUrl: 'https://cdn.example/2.jpg' },
      { id: 'p3', serviceKey: 'general', title: 'Back patio line', finding: 'Shrubs close to siding.', protocolNote: 'Trim clearance plus perimeter barrier.', imageUrl: 'https://cdn.example/3.jpg' },
    ],
  };

  test('places service photos inside matching active service sections and only literal general into generalItems', () => {
    const grouped = groupWalkthroughPhotos(sampleBlock, [{ key: 'lawn_care' }, { key: 'tree_shrub' }]);
    expect(grouped.bySectionKey.lawn_care.map((i) => i.id)).toEqual(['p1']);
    expect(grouped.bySectionKey.tree_shrub.map((i) => i.id)).toEqual(['p2']);
    expect(grouped.generalItems.map((i) => i.id)).toEqual(['p3']);
    expect(grouped.renderedCount).toBe(3);
  });

  test('strictly hides opted-out service photos without dumping them into generalItems', () => {
    const grouped = groupWalkthroughPhotos(sampleBlock, [{ key: 'lawn_care' }]);
    expect(grouped.bySectionKey.lawn_care.map((i) => i.id)).toEqual(['p1']);
    expect(grouped.bySectionKey.tree_shrub).toBeUndefined();
    expect(grouped.generalItems.map((i) => i.id)).toEqual(['p3']);
    expect(grouped.renderedCount).toBe(2);
  });

  test('suppresses generic intelligence card only when photos render and no misting/exclusion/roof diagram is active', () => {
    expect(shouldSuppressGenericIntelligenceCard({ renderedWalkthroughCount: 0 })).toBe(false);
    expect(shouldSuppressGenericIntelligenceCard({ renderedWalkthroughCount: 2 })).toBe(true);
    expect(shouldSuppressGenericIntelligenceCard({ renderedWalkthroughCount: 2, mistingLayout: { imageUrl: 'https://x/m.png' } })).toBe(false);
    expect(shouldSuppressGenericIntelligenceCard({ renderedWalkthroughCount: 2, exclusionStudio: { runs: [{ id: 'r1' }], pins: [] } })).toBe(false);
    expect(shouldSuppressGenericIntelligenceCard({ renderedWalkthroughCount: 2, roofPoints: { imageUrl: 'https://x/r.png', pins: [{ x: 0.2, y: 0.2, type: 'gable_vents' }] } })).toBe(false);
  });

  test('documentWalkthroughItems extracts valid items with URLs', () => {
    expect(documentWalkthroughItems({})).toEqual([]);
    expect(documentWalkthroughItems({ walkthroughPhotos: sampleBlock })).toHaveLength(3);
  });
});

describe('WalkthroughPhotosStrip rendering', () => {
  const items = [
    {
      id: 'p1',
      serviceKey: 'lawn_care',
      title: 'Thin side turf',
      finding: 'Damp soil observed beside fence line.',
      protocolNote: 'Seasonal turf disease care and watering window guidance.',
      imageUrl: 'https://cdn.example/turf.jpg',
    },
  ];

  test('renders inline Glass card with What we saw and How our protocol handles it', () => {
    render(<WalkthroughPhotosStrip items={items} variant="card" />);
    expect(screen.getByTestId('walkthrough-photos-inline')).toBeTruthy();
    expect(screen.getByText('Thin side turf')).toBeTruthy();
    expect(screen.getByText(/Damp soil observed beside fence line/)).toBeTruthy();
    expect(screen.getByText(/Seasonal turf disease care/)).toBeTruthy();
  });

  test('renders PDF document mode with eager loading, sync decoding, and onImageError callback', () => {
    const onError = vi.fn();
    render(<WalkthroughPhotosStrip items={items} variant="document" onImageError={onError} />);
    const img = screen.getByRole('img', { name: 'Thin side turf' });
    expect(img.getAttribute('loading')).toBe('eager');
    expect(img.getAttribute('decoding')).toBe('sync');
    fireEvent.error(img);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test('renders nothing when items are empty', () => {
    const { container } = render(<WalkthroughPhotosStrip items={[]} variant="card" />);
    expect(container.firstChild).toBeNull();
  });

  test('walkthroughPageState renders matched one-time service photos in generalItems while hiding opted-out services', () => {
    const data = {
      pricing: {
        oneTimeBreakdown: {
          items: [
            { service: 'rodent_exclusion', optedOut: false },
            { service: 'mosquito', optedOut: true },
          ],
        },
      },
      walkthroughPhotos: {
        items: [
          { id: '1', serviceKey: 'rodent_exclusion', sortOrder: 0, title: 'Gable gap', imageUrl: 'https://signed.example/1.jpg' },
          { id: '2', serviceKey: 'mosquito', sortOrder: 1, title: 'Opted-out photo', imageUrl: 'https://signed.example/2.jpg' },
          { id: '3', serviceKey: 'general', sortOrder: 2, title: 'Yard overview', imageUrl: 'https://signed.example/3.jpg' },
        ],
      },
    };
    const state = walkthroughPageState(data, [], 'one_time', { summary: 'Property review' });
    expect(state.generalItems.map((i) => i.id)).toEqual(['1', '3']);
    expect(state.renderedCount).toBe(2);
    expect(state.effectiveIntelligence).toBeNull();
  });
});
