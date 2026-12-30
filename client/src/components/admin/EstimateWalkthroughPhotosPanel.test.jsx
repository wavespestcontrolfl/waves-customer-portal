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

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/walkthrough-photos/photo-1'),
      expect.objectContaining({ method: 'PATCH' }),
    ));

    fireEvent.click(screen.getByRole('button', { name: 'Publish photos, no text sent' }));
    expect(await screen.findByText(/Published 1 photo to the estimate link/)).toBeTruthy();
  });

  test('the two note boxes use the shared 16 px text box, so an iPhone does not zoom in on a tap', async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({
      enabled: true,
      aiEnabled: false,
      maxPhotos: 6,
      publishedCount: 0,
      canPublish: true,
      photos: [{ id: 'photo-1', serviceKey: 'lawn_care', sortOrder: 0, title: 'Thin side turf', finding: 'Damp soil.', protocolNote: 'Disease care.', aiGenerated: false, reviewedAt: null, visibleToCustomer: false, url: 'https://signed.example/photo-1.jpg' }],
    }));
    render(<EstimateWalkthroughPhotosPanel estimateId={EST_ID} />);
    for (const label of [/What we saw/, /How our protocol handles it/]) {
      const box = await screen.findByLabelText(label);
      expect(box.tagName).toBe('TEXTAREA');
      expect(box.className).toMatch(/\bui-control\b/);
      expect(box.className).toMatch(/\btext-16\b|\bui-control-(comfortable|compact|touch)\b/);
      expect(box.className).not.toMatch(/\btext-14\b/);
    }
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

  test.each([
    ['a photo the customer may be seeing', { publishedCount: 1, visibleToCustomer: true }, true],
    ['a hidden photo', { publishedCount: 1, visibleToCustomer: false }, false],
    ['a photo on an estimate with nothing published', { publishedCount: 0, visibleToCustomer: true }, false],
  ])('the delete question names the customer estimate only when it matters: %s', async (_name, { publishedCount, visibleToCustomer }, warns) => {
    global.fetch.mockResolvedValueOnce(jsonResponse({
      enabled: true, aiEnabled: false, maxPhotos: 6, publishedCount, canPublish: true,
      photos: [{ id: 'p1', serviceKey: 'lawn_care', sortOrder: 0, title: 'Lawn A', finding: '', protocolNote: '', aiGenerated: false, reviewedAt: null, visibleToCustomer, url: 'https://signed.example/1.jpg' }],
    }));
    render(<EstimateWalkthroughPhotosPanel estimateId={EST_ID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Delete this photo?')).toBeTruthy();
    expect(screen.getByText(/It cannot be brought back\./)).toBeTruthy();
    expect(Boolean(screen.queryByText(/comes off there too/))).toBe(warns);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('preserves unsaved captions on sibling photo when another photo is saved', async () => {
    const p1 = { id: 'p1', serviceKey: 'lawn_care', sortOrder: 0, title: 'Lawn A', finding: '', protocolNote: '', aiGenerated: false, reviewedAt: '2026-12-18T14:00:00Z', visibleToCustomer: true, url: 'https://signed.example/1.jpg' };
    const p2 = { id: 'p2', serviceKey: 'tree_shrub', sortOrder: 1, title: 'Shrub B', finding: '', protocolNote: '', aiGenerated: false, reviewedAt: '2026-12-18T14:00:00Z', visibleToCustomer: true, url: 'https://signed.example/2.jpg' };
    const base = { enabled: true, aiEnabled: false, maxPhotos: 6, publishedCount: 0, canPublish: false, photos: [p1, p2] };
    const afterSave = { ...base, photos: [{ ...p1, title: 'Lawn A Saved' }, { ...p2 }] };

    global.fetch
      .mockResolvedValueOnce(jsonResponse(base))
      .mockResolvedValueOnce(jsonResponse({ photo: afterSave.photos[0] }))
      .mockResolvedValueOnce(jsonResponse(afterSave));

    render(<EstimateWalkthroughPhotosPanel estimateId={EST_ID} />);
    await screen.findByTestId('walkthrough-photo-row-p1');

    fireEvent.change(screen.getByDisplayValue('Shrub B'), { target: { value: 'Shrub B Unsaved Edit' } });
    fireEvent.change(screen.getByDisplayValue('Lawn A'), { target: { value: 'Lawn A Saved' } });
    const saveBtns = screen.getAllByRole('button', { name: 'Save' });
    fireEvent.click(saveBtns[0]);

    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(3));
    expect(screen.getByDisplayValue('Shrub B Unsaved Edit')).toBeTruthy();
  });

  test('clears stale photos when switching estimates and ignores late responses from previous estimate', async () => {
    const EST_B = '33333333-3333-4333-8333-333333333333';
    let resolveA;
    let resolveB;
    global.fetch
      .mockImplementationOnce(() => new Promise((r) => { resolveA = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveB = r; }));

    const { rerender, queryByTestId } = render(<EstimateWalkthroughPhotosPanel estimateId={EST_ID} />);
    rerender(<EstimateWalkthroughPhotosPanel estimateId={EST_B} />);

    resolveA(jsonResponse({ enabled: true, aiEnabled: false, maxPhotos: 6, publishedCount: 1, canPublish: true, photos: [{ id: 'stale-a', serviceKey: 'general', sortOrder: 0, title: 'Estimate A Photo', finding: '', protocolNote: '', aiGenerated: false, reviewedAt: '2026-12-18T14:00:00Z', visibleToCustomer: true, url: 'https://signed.example/a.jpg' }] }));
    await Promise.resolve();
    expect(queryByTestId('walkthrough-photo-row-stale-a')).toBeNull();

    resolveB(jsonResponse({ enabled: true, aiEnabled: false, maxPhotos: 6, publishedCount: 0, canPublish: false, photos: [{ id: 'fresh-b', serviceKey: 'general', sortOrder: 0, title: 'Estimate B Photo', finding: '', protocolNote: '', aiGenerated: false, reviewedAt: '2026-12-18T14:00:00Z', visibleToCustomer: true, url: 'https://signed.example/b.jpg' }] }));
    expect(await screen.findByTestId('walkthrough-photo-row-fresh-b')).toBeTruthy();
    expect(queryByTestId('walkthrough-photo-row-stale-a')).toBeNull();
  });

  test('renders recoverable error alert with Retry on non-404 initial load failure', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ error: 'Temporary server error' }, 500))
      .mockResolvedValueOnce(jsonResponse({ enabled: true, aiEnabled: false, maxPhotos: 6, publishedCount: 0, canPublish: false, photos: [] }));

    render(<EstimateWalkthroughPhotosPanel estimateId={EST_ID} />);
    expect(await screen.findByTestId('walkthrough-photos-error')).toBeTruthy();
    expect(screen.getByText('Temporary server error')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('walkthrough-photos-panel')).toBeTruthy();
  });
});
