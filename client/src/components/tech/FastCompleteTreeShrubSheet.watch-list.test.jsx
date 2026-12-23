// @vitest-environment jsdom
// Tree & Shrub Fast Complete no longer shows the watch list (owner 2026-12-22),
// even when the server sends one (GATE_TS_WATCH_LIST). Synthetic data only.
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FastCompleteTreeShrubSheet from './FastCompleteTreeShrubSheet';
import { clearGuidedPhotoQueue } from '../../lib/photo-local-queue';

vi.mock('../../lib/completion-photo', () => ({
  prepareCompletionPhoto: vi.fn(async (file) => ({
    data: `data:image/jpeg;base64,${file.name}`,
    name: file.name,
    capturedAt: '2026-10-04T14:00:00.000Z',
  })),
}));

vi.setConfig({ testTimeout: 30000 });

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(async () => {
  cleanup();
  // Photos left on the phone by an unfinished visit come back; not between tests.
  await clearGuidedPhotoQueue('svc-ts');
  vi.restoreAllMocks();
});

const CATALOG = [
  { id: 'iron', name: 'Chelated Iron Plus', category: 'micronutrient', tsFlags: {} },
];
const VISIT = {
  id: 'svc-ts', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-ts',
  serviceType: 'Tree & Shrub Program', scheduledDate: '2026-10-04', address: { line1: '123 Main St' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-ts', customerName: 'Pat Jones', serviceType: 'Tree & Shrub', address: '123 Main St', timeLabel: '2:00 PM' };

const WATCH_LIST = [
  { key: 'scale', label: 'Scale', signal: 'Possible scale', referOnly: false },
  { key: 'whitefly', label: 'Whitefly', signal: 'Possible whitefly', referOnly: false },
  { key: 'root_rot', label: 'Root or collar rot', signal: 'Possible root or collar rot', referOnly: false },
  { key: 'bed_weeds', label: 'Bed weeds', signal: 'Possible bed weeds', referOnly: false },
  { key: 'trunk_conk_base', label: 'Trunk conk at the base', signal: 'Possible trunk conk at the base', referOnly: true },
];
const BASE_CONTEXT = {
  eligible: true, reason: null, service: VISIT, products: CATALOG,
  monthProducts: [{ productId: 'iron', method: 'foliar_spray' }],
  lastVisit: { plantGroups: ['Palms'], areasTreated: [], products: [] },
  warnings: [],
};
const CONTEXT = { ...BASE_CONTEXT, watchList: WATCH_LIST };

const PREVIEW = {
  scores: { foliageFullness: 80 },
  observations: 'Some thin foliage.',
  scoredCount: 2,
  photoCount: 2,
  signature: 'sig-1',
  aiSummary: 'AI flagged 1 item to review.',
  findings: [{ key: 'pest_activity', label: 'Pest-pressure signals', detail: 'Possible pest-pressure signals on foliage.', defaultAction: 'monitor' }],
  watchSignals: ['scale', 'trunk_conk_base'],
  suggestedCondition: 'Fair',
  status: 'complete',
};

function makeRequest({ context = CONTEXT, preview = PREVIEW } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/tree-shrub/fast-context')) return context;
    if (path.endsWith('/tree-shrub/assess-preview')) return preview;
    if (path.endsWith('/tech-tips')) return { available: false };
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  request.calls = calls;
  return request;
}

async function openSheet(request = makeRequest()) {
  render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} />);
  await screen.findByRole('button', { name: /^Chelated Iron Plus/ });
  return request;
}

const addPhoto = async (slot, name) => {
  fireEvent.change(screen.getByLabelText(`${slot} photo file`), { target: { files: [new File(['x'], name, { type: 'image/jpeg' })] } });
  await screen.findByAltText(`${slot} photo`);
};
const addBothPhotos = async () => {
  await addPhoto('Front beds', 'front.jpg');
  await addPhoto('Palm or feature plant', 'palm.jpg');
};

test('a context with a watch list shows no list, asks for no watch read and sends no watch items', async () => {
  const request = await openSheet();
  await addBothPhotos();
  fireEvent.click(screen.getByRole('button', { name: 'Analyze photos' }));
  await screen.findByText('Pest-pressure signals');
  expect(screen.queryByText(/watch list/i)).toBeNull();
  expect(screen.queryByText('Possible scale')).toBeNull();
  expect(JSON.parse(request.calls.find((c) => c.path.endsWith('/assess-preview')).options.body)).toEqual({ photos: [{ data: expect.any(String) }, { data: expect.any(String) }] });
  fireEvent.click(screen.getByRole('button', { name: 'Complete tree & shrub' }));
  await waitFor(() => expect(request.calls.some((c) => c.path.endsWith('/complete'))).toBe(true));
  const body = JSON.parse(request.calls.find((c) => c.path.endsWith('/complete')).options.body);
  expect(body.treeShrubReview).not.toHaveProperty('watchItems');
});
