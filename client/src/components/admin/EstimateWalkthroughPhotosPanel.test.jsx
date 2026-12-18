// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
afterEach(cleanup);
import EstimateWalkthroughPhotosPanel from './EstimateWalkthroughPhotosPanel';

const EST_ID = '22222222-2222-4222-8222-222222222222';

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe('EstimateWalkthroughPhotosPanel', () => {
  beforeEach(() => {
    global.fetch = vi.fn();
    localStorage.setItem('waves_admin_token', 'test-admin-jwt');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  test('shows save-first prompt when estimate is not yet saved', () => {
    render(<EstimateWalkthroughPhotosPanel estimateId={null} />);
    expect(screen.getByTestId('walkthrough-photos-unsaved')).toBeTruthy();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('stays completely hidden when gate returns 404', async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({ enabled: false }, 404));
    const { container } = render(<EstimateWalkthroughPhotosPanel estimateId={EST_ID} />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    expect(container.firstChild).toBeNull();
  });

  test('renders photos, AI review badge, Mark reviewed, caption save, publish, and preview link', async () => {
    const listPayload = {
      enabled: true,
      aiEnabled: false,
      maxPhotos: 6,
      publishedCount: 1,
      canPublish: true,
      photos: [
        {
          id: 'photo-1',
          serviceKey: 'lawn_care',
          sortOrder: 0,
          title: 'Thin side turf',
          finding: 'Damp soil beside fence.',
          protocolNote: 'Targeted disease care.',
          aiGenerated: true,
          reviewedAt: null,
          visibleToCustomer: true,
          url: 'https://signed.example/photo-1.jpg',
        },
      ],
    };

    global.fetch
      .mockResolvedValueOnce(jsonResponse(listPayload))
      .mockResolvedValueOnce(jsonResponse({ photo: { ...listPayload.photos[0], reviewedAt: '2026-12-18T14:00:00Z' } }))
      .mockResolvedValueOnce(jsonResponse({ ...listPayload, photos: [{ ...listPayload.photos[0], reviewedAt: '2026-12-18T14:00:00Z' }] }))
      .mockResolvedValueOnce(jsonResponse({ status: 'frozen', publishedCount: 1 }))
      .mockResolvedValueOnce(jsonResponse({ ...listPayload, photos: [{ ...listPayload.photos[0], reviewedAt: '2026-12-18T14:00:00Z' }] }));

    render(<EstimateWalkthroughPhotosPanel estimateId={EST_ID} savedViewUrl="/estimate/sampletoken123456" />);

    expect(await screen.findByText('Site Walkthrough Photos')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Draft captions' })).toBeNull();
    expect(screen.getByText('AI draft — check before sending')).toBeTruthy();
    const previewLink = screen.getByRole('link', { name: 'Preview Estimate Glass' });
    expect(previewLink.getAttribute('href')).toBe('/estimate/sampletoken123456?adminPreview=1');

    fireEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/walkthrough-photos/photo-1'),
      expect.objectContaining({ method: 'PATCH' }),
    ));

    fireEvent.click(screen.getByRole('button', { name: 'Publish photos, no text sent' }));
    expect(await screen.findByText(/Published 1 photo to the estimate link/)).toBeTruthy();
  });

  test('shows Draft captions button only when aiEnabled is true and posts to /analyze', async () => {
    const listPayload = {
      enabled: true,
      aiEnabled: true,
      maxPhotos: 6,
      publishedCount: 0,
      canPublish: false,
      photos: [
        {
          id: 'photo-1',
          serviceKey: 'lawn_care',
          sortOrder: 0,
          title: '',
          finding: '',
          protocolNote: '',
          aiGenerated: false,
          reviewedAt: '2026-12-18T14:00:00Z',
          visibleToCustomer: true,
          url: 'https://signed.example/photo-1.jpg',
        },
      ],
    };
    const drafted = {
      ...listPayload,
      photos: [{ ...listPayload.photos[0], title: 'Thin turf', finding: 'Sparse area near edge.', aiGenerated: true, reviewedAt: null }],
    };

    global.fetch
      .mockResolvedValueOnce(jsonResponse(listPayload))
      .mockResolvedValueOnce(jsonResponse({ updatedCount: 1 }))
      .mockResolvedValueOnce(jsonResponse(drafted));

    render(<EstimateWalkthroughPhotosPanel estimateId={EST_ID} />);
    const draftBtn = await screen.findByRole('button', { name: 'Draft captions' });
    fireEvent.click(draftBtn);

    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/walkthrough-photos/analyze'),
      expect.objectContaining({ method: 'POST' }),
    ));
    expect(await screen.findByText(/Drafted captions for 1 photo/)).toBeTruthy();
    expect(screen.getByText('AI draft — check before sending')).toBeTruthy();
  });
});
