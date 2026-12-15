// @vitest-environment jsdom
// Photo ID (GATE_CUSTOMER_PHOTO_ID) — the entry points and the gate hook they
// share must never disagree about whether the feature is live (the floating
// pill is the Waves Chat pill and no longer opens Photo ID, see PortalPage.help-pill.test.jsx); the sheet's picker -> photos -> analyzing -> result flow must send
// the contract's exact payload shape and render every result type + next
// step kind the server can hand back.
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// This machine regularly runs many concurrent Claude Code lanes (see
// ~/.claude/CLAUDE.md), so a resolved-mock microtask chain (file read ->
// resize -> POST) can genuinely take longer than testing-library's 1000ms
// findBy* default under load. Widen it rather than chase a flaky timeout.
configure({ asyncUtilTimeout: 5000 });

vi.mock('../../utils/api', () => ({
  default: {
    getPhotoIds: vi.fn(),
    createPhotoId: vi.fn(),
    getPhotoId: vi.fn(),
  },
}));

// Spy on (not replace) the real ET helper so a history-date regression is
// pinned by which function ran, not by the test runner's own local
// timezone happening to already be America/New_York.
vi.mock('../../lib/timezone', async () => {
  const actual = await vi.importActual('../../lib/timezone');
  return { ...actual, formatETDateTime: vi.fn(actual.formatETDateTime) };
});

import api from '../../utils/api';
import { formatETDateTime } from '../../lib/timezone';
import { PhotoIdSheet, usePhotoIdGate } from './PhotoId';

// Mirrors how PortalPage wires an entry point to the one shared gate read
// (usePhotoIdGate) — the opener and the sheet must always read the same
// status so a 404 hides both together.
function Harness({ onOpenRequest = () => {} }) {
  const gate = usePhotoIdGate();
  const [open, setOpen] = useState(false);
  const available = gate.status === 'available';
  return (
    <>
      {available && <button type="button" onClick={() => setOpen(true)} hidden={open}>Photo ID</button>}
      <PhotoIdSheet
        open={open && available}
        onClose={() => setOpen(false)}
        items={gate.items}
        onRefreshHistory={gate.refresh}
        onGateUnavailable={gate.refresh}
        onOpenRequest={onOpenRequest}
      />
    </>
  );
}

// jsdom has no canvas — keep the fixture image at or under the 1600px
// resize threshold so resizeImage's short-circuit branch resolves the
// original data URL without ever touching a canvas (see imageCompression's
// own test-file note on the same limitation).
class FixtureFileReader {
  readAsDataURL() {
    this.onload({ target: { result: 'data:image/jpeg;base64,cGhvdG8=' } });
  }
}
class FixtureImage {
  set src(_value) {
    this.width = 800;
    this.height = 600;
    this.onload();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('FileReader', FixtureFileReader);
  vi.stubGlobal('Image', FixtureImage);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const photoFile = () => new File(['photo'], 'bug.jpg', { type: 'image/jpeg' });

describe('gate: entry point', () => {
  it('hides the entry point entirely when GET /api/photo-id 404s (feature dark)', async () => {
    const err = new Error('Not found');
    err.status = 404;
    api.getPhotoIds.mockRejectedValueOnce(err);
    render(<Harness />);
    await waitFor(() => expect(api.getPhotoIds).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: /Photo ID/i })).not.toBeInTheDocument();
  });

  it('shows the button and opens the sheet listing all three types plus history', async () => {
    api.getPhotoIds.mockResolvedValueOnce({
      items: [{ id: 'h1', type: 'pest', created_at: '2026-09-01T12:00:00Z', headline: 'Ghost ant', next_step_kind: 'reservice' }],
    });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));

    expect(screen.getByRole('dialog', { name: 'Photo ID' })).toBeInTheDocument();
    expect(screen.getByText('Bug or pest')).toBeInTheDocument();
    expect(screen.getByText('Lawn spot')).toBeInTheDocument();
    expect(screen.getByText('Tree or shrub')).toBeInTheDocument();
    expect(screen.getByText('Ghost ant')).toBeInTheDocument();
  });

  it('a non-404 GET failure on the first read fails closed, same as a 404 (feature flags never fail open)', async () => {
    api.getPhotoIds.mockRejectedValueOnce(new Error('Unable to reach the server. Check your connection and try again.'));
    render(<Harness />);
    await waitFor(() => expect(api.getPhotoIds).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: /Photo ID/i })).not.toBeInTheDocument();
  });

  it('a later background-refresh blip does not retract an already-proven-available feature', async () => {
    function GateHarness() {
      const gate = usePhotoIdGate();
      return (
        <div>
          <div>status: {gate.status}</div>
          <button onClick={() => gate.refresh()}>refresh</button>
        </div>
      );
    }
    api.getPhotoIds.mockResolvedValueOnce({ items: [] });
    render(<GateHarness />);
    await screen.findByText('status: available');

    api.getPhotoIds.mockRejectedValueOnce(new Error('network blip'));
    fireEvent.click(screen.getByText('refresh'));
    await waitFor(() => expect(api.getPhotoIds).toHaveBeenCalledTimes(2));
    expect(screen.getByText('status: available')).toBeInTheDocument();
  });
});

describe('identify flow', () => {
  it('sends the exact POST payload shape and hands the same photos to the request CTA', async () => {
    // Two reads: the mount-time gate check, then the background history
    // refresh a successful identify triggers.
    api.getPhotoIds.mockResolvedValue({ items: [] });
    const onOpenRequest = vi.fn();
    render(<Harness onOpenRequest={onOpenRequest} />);

    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));

    const fileInput = document.querySelector('input[type="file"]');
    fireEvent.change(fileInput, { target: { files: [photoFile()] } });
    await screen.findByRole('img');
    expect(screen.getByRole('button', { name: 'Remove photo 1' })).toHaveStyle({ minWidth: '44px', minHeight: '44px' });

    fireEvent.change(screen.getByPlaceholderText('Anything else worth mentioning?'), {
      target: { value: 'Found it by the AC unit' },
    });

    api.createPhotoId.mockResolvedValueOnce({
      id: 'r1',
      type: 'pest',
      created_at: '2026-09-24T00:00:00Z',
      result: {
        label: 'Ghost ant',
        confidence: 'high',
        safety: { stinging: false, venomous: false, disease_vector: false, structural_threat: false },
        about: 'Common in Florida kitchens.',
        urgency: 'low',
      },
      next_step: {
        kind: 'request',
        title: 'File a request',
        body: "We'll take a look at your next visit.",
        request_prefill: { category: 'pest_issue', location: 'inside_home', note: 'Found it by the AC unit' },
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    expect(screen.getByText('Comparing against our Florida library…')).toBeInTheDocument();

    await waitFor(() => expect(api.createPhotoId).toHaveBeenCalledTimes(1));
    const [type, payload] = api.createPhotoId.mock.calls[0];
    expect(type).toBe('pest');
    expect(payload.note).toBe('Found it by the AC unit');
    expect(payload.location).toBeUndefined();
    expect(Array.isArray(payload.photos)).toBe(true);
    expect(payload.photos).toHaveLength(1);
    expect(payload.photos[0]).toMatch(/^data:image\/jpeg;base64,/);

    expect(await screen.findByText('Ghost ant')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Photo ID status' })).toHaveTextContent('Photo ID result ready.');
    expect(screen.getByText('High')).toBeInTheDocument();
    expect(screen.getByText('Common in Florida kitchens.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Request service' }));
    expect(onOpenRequest).toHaveBeenCalledTimes(1);
    const prefill = onOpenRequest.mock.calls[0][0];
    expect(prefill.category).toBe('pest_issue');
    expect(prefill.location).toBe('inside_home');
    expect(prefill.note).toBe('Found it by the AC unit');
    expect(prefill.photos).toHaveLength(1);
    expect(prefill.photos[0].data).toMatch(/^data:image\/jpeg;base64,/);
    expect(prefill.photoIdSource).toEqual({ type: 'pest', id: 'r1' });
  });

  it('shows the server 429 message and returns to the photos step so the customer can retry', async () => {
    api.getPhotoIds.mockResolvedValueOnce({ items: [] });
    render(<Harness />);

    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Lawn spot'));
    const fileInput = document.querySelector('input[type="file"]');
    expect(fileInput).not.toHaveAttribute('capture');
    fireEvent.change(fileInput, { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    const err = new Error('Please wait a bit before trying another Photo ID.');
    err.status = 429;
    api.createPhotoId.mockRejectedValueOnce(err);
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Please wait a bit before trying another Photo ID.');
    expect(screen.getByRole('button', { name: 'Identify' })).toBeInTheDocument();
  });

  it('a plain network failure (no status) shows the generic offline message', async () => {
    api.getPhotoIds.mockResolvedValueOnce({ items: [] });
    render(<Harness />);

    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Tree or shrub'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't reach Waves. Try again.");
  });
});

describe('result rendering per type + next-step CTAs', () => {
  const historyItems = [
    { id: 'p1', type: 'pest', created_at: '2026-09-01T00:00:00Z', headline: 'Ghost ant', next_step_kind: 'reservice' },
    { id: 'l1', type: 'lawn', created_at: '2026-09-02T00:00:00Z', headline: 'Front lawn', next_step_kind: 'request' },
    { id: 't1', type: 'tree_shrub', created_at: '2026-09-03T00:00:00Z', headline: 'Hibiscus', next_step_kind: 'unclear' },
    { id: 'p2', type: 'pest', created_at: '2026-09-04T00:00:00Z', headline: 'Spider', next_step_kind: 'inspection' },
    { id: 'l2', type: 'lawn', created_at: '2026-09-05T00:00:00Z', headline: 'Back lawn', next_step_kind: 'none' },
  ];

  const detailFor = (type, id) => {
    if (type === 'pest') {
      return {
        id, type, created_at: '2026-09-01T00:00:00Z',
        result: {
          label: id === 'p1' ? 'Ghost ant' : 'Wolf spider',
          confidence: 'moderate',
          safety: { stinging: false, venomous: id === 'p2', disease_vector: false, structural_threat: false },
          about: 'About this pest.',
          urgency: 'moderate',
        },
        next_step: id === 'p1'
          ? { kind: 'reservice', title: 'Covered', body: 'This is on us.', url: '/reservice/tok-123' }
          : { kind: 'inspection', title: 'Worth a look', body: "We'd like to inspect this.", request_prefill: { category: 'pest_issue', location: '', note: '' } },
      };
    }
    if (type === 'lawn') {
      return {
        id, type, created_at: '2026-09-02T00:00:00Z',
        result: {
          grass_type: 'St. Augustine',
          scores: { turf_density: 72, weed_coverage: 14, color_health: 7 },
          signals: [{ key: 'watering', label: 'Watering', level: 'adequate' }],
          observations: 'Lawn observations here.',
        },
        next_step: id === 'l1'
          ? { kind: 'request', title: 'Send this in', body: 'Our team can take a look.', request_prefill: { category: 'lawn_concern', location: 'front_yard', note: 'From Photo ID' } }
          : { kind: 'none', title: 'Looking good', body: 'Nothing to flag right now.' },
      };
    }
    return {
      id, type, created_at: '2026-09-03T00:00:00Z',
      result: {
        plant_groups: [{ label: 'Hibiscus', status: 'stressed' }],
        scores: { foliage_fullness: 60, leaf_color_vigor: 55, overall: 58 },
        signals: [{ key: 'pests', label: 'Pest pressure', level: 'low' }],
        summary: 'Tree/shrub summary here.',
      },
      next_step: { kind: 'unclear', title: 'Not sure yet', body: "Let's have the team look." },
    };
  };

  beforeEach(() => {
    api.getPhotoIds.mockResolvedValueOnce({ items: historyItems });
    api.getPhotoId.mockImplementation(async (type, id) => detailFor(type, id));
  });

  it('renders the pest result (label, confidence, safety chip, about) and the reservice CTA', async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(await screen.findByText('Ghost ant'));

    // "Ghost ant" is also the history row's own headline — wait for text
    // that only exists once the result view has actually mounted, so this
    // doesn't pass on the stale picker row still being in the document.
    expect(await screen.findByText('About this pest.')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Photo ID status' })).toHaveTextContent('Photo ID result ready.');
    expect(screen.getByText('Ghost ant')).toBeInTheDocument();
    expect(screen.getByText('Likely')).toBeInTheDocument();
    const cta = screen.getByRole('link', { name: 'Book free re-service' });
    expect(cta).toHaveAttribute('href', '/reservice/tok-123');
  });

  it('renders the lawn result (grass type, metrics, signal) and the request CTA', async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(await screen.findByText('Front lawn'));

    expect(await screen.findByText('St. Augustine')).toBeInTheDocument();
    expect(screen.getByText('72%')).toBeInTheDocument();
    expect(screen.getByText('7/10')).toBeInTheDocument();
    expect(screen.getByText('Adequate')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request service' })).toBeInTheDocument();
  });

  it('renders the tree/shrub result (plant group, scores, summary) and the "unclear" CTA label', async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(await screen.findByText('Hibiscus'));

    expect(await screen.findByText('Tree/shrub summary here.')).toBeInTheDocument();
    expect(screen.getByText('58/100')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send to the team' })).toBeInTheDocument();
  });

  it('an inspection next step also opens the request path with its own copy', async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(await screen.findByText('Spider'));

    expect(await screen.findByText("We'd like to inspect this.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request service' })).toBeInTheDocument();
    expect(screen.getByText('Venomous')).toBeInTheDocument();
  });

  it('a "none" next step shows the reassurance with no service CTA', async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(await screen.findByText('Back lawn'));

    expect(await screen.findByText('Nothing to flag right now.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request service' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Book free re-service' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Got it' })).toBeInTheDocument();
  });
});

describe('stale-flow safety (Codex r1 P1s)', () => {
  it('warns when a saved identification has no persisted photo rows', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [{ id: 'p1', type: 'pest', headline: 'Ants', created_at: '2026-09-02T00:00:00Z' }] });
    api.getPhotoId.mockResolvedValue({ id: 'p1', type: 'pest', result: { label: 'Ants' }, photos: [], next_step: { kind: 'none', title: 'Result' } });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(await screen.findByText('Ants'));
    expect(await screen.findByText('Original photos are unavailable. Add a new photo to your request.')).toBeInTheDocument();
  });

  it('closing the sheet mid-identify discards a late response instead of resurrecting it on reopen', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    let resolvePost;
    api.createPhotoId.mockImplementationOnce(() => new Promise((resolve) => { resolvePost = resolve; }));
    render(<Harness />);

    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await screen.findByText('Comparing against our Florida library…');

    // Close while the request is still in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Close Photo ID' }));
    expect(screen.queryByRole('dialog', { name: 'Photo ID' })).not.toBeInTheDocument();

    // The abandoned request finally resolves — it must not resurrect anything.
    resolvePost({
      id: 'late1', type: 'pest', created_at: '2026-09-24T00:00:00Z',
      result: { label: 'Stale roach', confidence: 'high', safety: {}, about: 'x', urgency: 'low' },
      next_step: { kind: 'none', title: 'Fine', body: 'All good.' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText('Stale roach')).not.toBeInTheDocument();

    // Reopening starts clean at the picker, not on the late result.
    fireEvent.click(screen.getByRole('button', { name: /Photo ID/i }));
    expect(await screen.findByText('What are you looking at?')).toBeInTheDocument();
    expect(screen.queryByText('Stale roach')).not.toBeInTheDocument();
  });

  it('going back from a live result to a different history item never attaches the earlier live photo', async () => {
    const items = [{ id: 'l1', type: 'lawn', created_at: '2026-09-02T00:00:00Z', headline: 'Front lawn', next_step_kind: 'request' }];
    api.getPhotoIds.mockResolvedValue({ items });
    api.getPhotoId.mockResolvedValue({
      id: 'l1', type: 'lawn', created_at: '2026-09-02T00:00:00Z',
      result: { grass_type: 'St. Augustine', scores: { turf_density: 70, weed_coverage: 10, color_health: 7 }, signals: [], observations: 'x' },
      next_step: { kind: 'request', title: 'Send this in', body: 'y', request_prefill: { category: 'lawn_concern', location: 'front_yard', note: 'z' } },
      photos: [
        { id: 'saved-1', url: 'https://signed.example/photo-1.jpg', mime_type: 'image/jpeg' },
        { id: 'saved-2', url: null, mime_type: 'image/jpeg' },
        { id: 'saved-3', url: 'https://signed.example/broken.jpg', mime_type: 'image/jpeg' },
      ],
    });
    const onOpenRequest = vi.fn();
    render(<Harness onOpenRequest={onOpenRequest} />);

    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'live1', type: 'pest', created_at: '2026-09-24T00:00:00Z',
      result: { label: 'Roach', confidence: 'high', safety: {}, about: 'x', urgency: 'low' },
      next_step: { kind: 'none', title: 'Fine', body: 'All good.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await screen.findByText('Roach');

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(await screen.findByText('Front lawn'));
    await screen.findByText('Send this in');
    expect(screen.getByAltText('Saved photo 1')).toHaveAttribute('src', 'https://signed.example/photo-1.jpg');
    expect(screen.getByText('One saved photo could not be loaded.')).toBeInTheDocument();
    fireEvent.error(screen.getByAltText('Saved photo 2'));
    await waitFor(() => expect(screen.queryByAltText('Saved photo 2')).not.toBeInTheDocument());
    expect(screen.getByText('2 saved photos could not be loaded.')).toBeInTheDocument();
    expect(screen.queryByAltText('Saved photo 1')).not.toHaveAttribute('src', expect.stringContaining('data:image/jpeg'));
    fireEvent.click(screen.getByRole('button', { name: 'Request service' }));

    expect(onOpenRequest).toHaveBeenCalledTimes(1);
    expect(onOpenRequest.mock.calls[0][0].photos).toEqual([
      { preview: 'https://signed.example/photo-1.jpg', photoId: 'saved-1', name: 'Photo ID photo 1' },
      { preview: null, photoId: 'saved-2', name: 'Photo ID photo 2' },
      { preview: null, photoId: 'saved-3', name: 'Photo ID photo 3' },
    ]);
    expect(onOpenRequest.mock.calls[0][0].photoIdSource).toEqual({ type: 'lawn', id: 'l1' });
  });

  it('switching type mid photo-read resets the busy flag instead of leaving Add stuck disabled', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    // A FileReader whose read never completes on its own — held open so the
    // test controls exactly when (if ever) it resolves.
    class DeferredFileReader {
      readAsDataURL() { DeferredFileReader.pending.push(this); }
    }
    DeferredFileReader.pending = [];
    vi.stubGlobal('FileReader', DeferredFileReader);

    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    expect(await screen.findByText('Adding…')).toBeInTheDocument();

    // Abandon this read: go back and pick a different type while it's still
    // pending — Add must not stay stuck on "Adding…" (Codex r2 P1).
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByText('Lawn spot'));
    expect(screen.getByText('Add')).toBeInTheDocument();
    expect(screen.queryByText('Adding…')).not.toBeInTheDocument();

    // The abandoned read finally resolves — must not resurrect a photo here.
    DeferredFileReader.pending[0].onload({ target: { result: 'data:image/jpeg;base64,cGhvdG8=' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
});

describe('session/account switching (Codex r5 P1)', () => {
  // PortalPage passes its `sessionEpoch` (bumped on login and on a
  // saved-property switch, since a property can belong to a different
  // customerId) as the gate's sessionKey — PortalPage itself never remounts
  // on those changes.
  function KeyedHarness({ sessionKey }) {
    const gate = usePhotoIdGate(sessionKey);
    return <div>status:{gate.status} items:{gate.items.map((i) => i.headline).join(',') || 'none'}</div>;
  }

  it('re-fetches on a sessionKey change and discards a stale response from the previous account', async () => {
    let resolveFirst;
    api.getPhotoIds.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    const { rerender } = render(<KeyedHarness sessionKey={1} />);
    await screen.findByText('status:loading items:none');

    // Switch account/session BEFORE the first (account A) request resolves.
    api.getPhotoIds.mockResolvedValueOnce({ items: [{ id: 'b1', type: 'pest', created_at: '2026-09-01T00:00:00Z', headline: 'Account B item' }] });
    rerender(<KeyedHarness sessionKey={2} />);
    await screen.findByText('status:available items:Account B item');

    // The abandoned account-A response finally arrives — must not overwrite B's data.
    resolveFirst({ items: [{ id: 'a1', type: 'pest', created_at: '2026-09-01T00:00:00Z', headline: 'Account A item' }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText('status:available items:Account B item')).toBeInTheDocument();
  });

  it('closes to loading/none SYNCHRONOUSLY on a sessionKey change — no stale-account flash before the refetch resolves', async () => {
    api.getPhotoIds.mockResolvedValueOnce({ items: [{ id: 'a1', type: 'pest', created_at: '2026-09-01T00:00:00Z', headline: 'Account A item' }] });
    const { rerender } = render(<KeyedHarness sessionKey={1} />);
    await screen.findByText('status:available items:Account A item');

    // Never resolves within this test — proves the reset isn't waiting on it.
    api.getPhotoIds.mockImplementationOnce(() => new Promise(() => {}));
    rerender(<KeyedHarness sessionKey={2} />);
    // No `await` — a passive-effect-only reset would still show account A's
    // data at this exact point; the render-phase reset shows it closed
    // immediately, in the same commit as the sessionKey change.
    expect(screen.getByText('status:loading items:none')).toBeInTheDocument();
    expect(screen.queryByText(/Account A item/)).not.toBeInTheDocument();
  });

  it('never calls GET /api/photo-id when disabled (a cancelled account) and reports unavailable immediately', async () => {
    function DisabledHarness() {
      const gate = usePhotoIdGate(1, false);
      return <div>status:{gate.status}</div>;
    }
    render(<DisabledHarness />);
    expect(screen.getByText('status:unavailable')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.getPhotoIds).not.toHaveBeenCalled();
  });
});

describe('history date formatting (Codex r7 P1)', () => {
  it('formats a history row date through the portal Eastern-time helper, not the browser local zone', async () => {
    // 02:30 UTC reads as the PREVIOUS calendar day in America/New_York —
    // exercises the exact case a browser-local (unzoned) format would get
    // wrong for a customer outside Eastern time.
    api.getPhotoIds.mockResolvedValueOnce({
      items: [{ id: 'h1', type: 'pest', created_at: '2026-09-20T02:30:00Z', headline: 'Ghost ant', next_step_kind: 'reservice' }],
    });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    await screen.findByText('Ghost ant');

    expect(formatETDateTime).toHaveBeenCalledWith('2026-09-20T02:30:00Z', { month: 'short', day: 'numeric' });
    expect(screen.getByText('Sep 19')).toBeInTheDocument();
  });
});

describe('photo validation before resize/upload (Codex r7 P2)', () => {
  it('rejects an unsupported image type before it ever reaches resize or the API', async () => {
    api.getPhotoIds.mockResolvedValueOnce({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));

    const gif = new File(['gif'], 'bug.gif', { type: 'image/gif' });
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [gif] } });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'One photo was skipped — photos must be JPG, PNG, WebP, or HEIC and under 5 MB each.',
    );
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('rejects an oversized original even when it is a supported type — the "already small enough" resize shortcut never sees it', async () => {
    api.getPhotoIds.mockResolvedValueOnce({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));

    const big = new File(['x'], 'big.jpg', { type: 'image/jpeg' });
    Object.defineProperty(big, 'size', { value: 6 * 1024 * 1024 });
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [big] } });

    expect(await screen.findByRole('alert')).toHaveTextContent('under 5 MB');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
});

describe('v2 result card (GATE_PHOTO_ID_V2, server-side)', () => {
  // Entry-level "pretty_sure" — every string below is payload text; the
  // client composes nothing about the species itself.
  const v2Entry = {
    version: 2,
    catalog_version: '2026-09-26.1',
    tier: 'ai_suggestion',
    answer: {
      level: 'entry', node_id: 'tropical-fire-ant', wording: 'pretty_sure',
      headline: "We're pretty sure: Tropical Fire Ant", subhead: 'Solenopsis geminata',
    },
    group: { id: 'ants', label: 'Ants', generic: 'an ant' },
    entry: {
      slug: 'tropical-fire-ant', common_name: 'Tropical Fire Ant', scientific_name: 'Solenopsis geminata',
      kind: 'organism', verdict: 'call', verdict_label: 'Worth a pro look',
      safety_line: 'Stings burn and can cause allergic reactions. Keep kids and pets off the mound.',
      what_it_means: 'These ants nest in mounded soil and defend it aggressively.',
      fact: 'A single mound can hold thousands of workers.',
      site_url: 'https://www.wavespestcontrol.com/pest-identifier/tropical-fire-ant/',
      look_alikes: [{ slug: 'fire-ant', common_name: 'Red Imported Fire Ant', difference: 'Workers are more uniform in size.' }],
    },
    evidence: {
      matches: ['Reddish-brown ants of mixed sizes in the same trail'],
      still_need: ['The biggest workers have an oversized, squarish head'],
    },
    candidates: [
      { slug: 'tropical-fire-ant', common_name: 'Tropical Fire Ant', scientific_name: 'Solenopsis geminata', strength: 'strong', difference_from_top: null, local: 'common_here_now' },
    ],
    next_photo: null,
    referral: null,
  };

  it('renders a pretty_sure entry card: headline, subhead, tier line, verdict chip, safety line, evidence, and the About section', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'v1', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: { label: 'unused-v1-shape' },
      v2: v2Entry,
      next_step: { kind: 'none', title: 'All set', body: 'Nothing else needed right now.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    expect(await screen.findByText("We're pretty sure: Tropical Fire Ant")).toBeInTheDocument();
    expect(screen.getByText('Solenopsis geminata')).toBeInTheDocument();
    expect(screen.getByText('AI suggestion')).toBeInTheDocument();
    expect(screen.getByText('Worth a pro look')).toBeInTheDocument();
    expect(screen.getByText(/Stings burn and can cause allergic reactions/)).toBeInTheDocument();
    expect(screen.getByText('Reddish-brown ants of mixed sizes in the same trail')).toBeInTheDocument();
    expect(screen.getByText('The biggest workers have an oversized, squarish head')).toBeInTheDocument();

    // About section is collapsed by default.
    expect(screen.queryByText('A single mound can hold thousands of workers.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'About Tropical Fire Ant' }));
    expect(screen.getByText('These ants nest in mounded soil and defend it aggressively.')).toBeInTheDocument();
    expect(screen.getByText('A single mound can hold thousands of workers.')).toBeInTheDocument();
    expect(screen.getByText(/Red Imported Fire Ant/)).toBeInTheDocument();
    expect(screen.getByText(/Workers are more uniform in size\./)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Read more on our website' });
    expect(link).toHaveAttribute('href', 'https://www.wavespestcontrol.com/pest-identifier/tropical-fire-ant/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
  });

  it('never renders a site_url on another origin, even though the rest of the About section still shows', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'v1b', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {},
      v2: { ...v2Entry, entry: { ...v2Entry.entry, site_url: 'https://evil.example.com/pest-identifier/tropical-fire-ant/' } },
      next_step: { kind: 'none', title: 'All set', body: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    await screen.findByText("We're pretty sure: Tropical Fire Ant");
    fireEvent.click(screen.getByRole('button', { name: 'About Tropical Fire Ant' }));
    expect(screen.getByText('These ants nest in mounded soil and defend it aggressively.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Read more on our website' })).not.toBeInTheDocument();
  });

  it('renders the entry role/risk/action lines from the payload, and skips any field the server omits (2026-09-26 contract delta)', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'v1d', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {},
      // action_label deliberately omitted — no server field for it.
      v2: { ...v2Entry, entry: { ...v2Entry.entry, role_label: 'Stinging pest', risk_label: 'Can bite or sting if handled or disturbed' } },
      next_step: { kind: 'none', title: 'All set', body: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    await screen.findByText("We're pretty sure: Tropical Fire Ant");
    expect(screen.getByText('What it is:')).toBeInTheDocument();
    expect(screen.getByText('Stinging pest')).toBeInTheDocument();
    expect(screen.getByText('Risk:')).toBeInTheDocument();
    expect(screen.getByText('Can bite or sting if handled or disturbed')).toBeInTheDocument();
    expect(screen.queryByText('What to do:')).not.toBeInTheDocument();
  });

  it('renders "Other possibilities" after the top candidate, with the difference and local labels', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'v1c', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {},
      v2: {
        ...v2Entry,
        candidates: [
          { slug: 'tropical-fire-ant', common_name: 'Top Species', strength: 'strong', difference_from_top: null, local: 'common_here_now' },
          {
            slug: 'alt-1', common_name: 'Alt One', strength: 'possible', difference_from_top: 'Bigger, squarish head.', local: 'common_here_now', safety_line: 'Toxic to pets if chewed.',
          },
          { slug: 'alt-2', common_name: 'Alt Two', strength: 'possible', difference_from_top: 'Solid black body.', local: 'uncommon_here' },
        ],
      },
      next_step: { kind: 'none', title: 'All set', body: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    await screen.findByText("We're pretty sure: Tropical Fire Ant");
    expect(screen.getByText('Other possibilities')).toBeInTheDocument();
    // The top candidate is not repeated inside "Other possibilities".
    expect(screen.queryByText('Top Species')).not.toBeInTheDocument();

    expect(screen.getByText('Alt One')).toBeInTheDocument();
    expect(screen.getByText('Bigger, squarish head.')).toBeInTheDocument();
    // A named alternative keeps its catalog warning (Codex #5250 r6).
    expect(screen.getByText('Toxic to pets if chewed.')).toBeInTheDocument();
    expect(screen.getByText('Alt Two')).toBeInTheDocument();
    expect(screen.getByText('Solid black body.')).toBeInTheDocument();
    const strengthChips = screen.getAllByText('Possible match');
    expect(strengthChips).toHaveLength(2);
    expect(screen.getByText('Common here now')).toBeInTheDocument();
    expect(screen.getByText('Uncommon here')).toBeInTheDocument();
  });

  it('a group-level answer (no entry) keeps the leading candidate in "Other possibilities" instead of dropping it (Codex #4882 P2)', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'v2groupcand', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {},
      v2: {
        version: 2, catalog_version: '2026-09-26.1', tier: 'needs_more_evidence',
        answer: { level: 'group', node_id: 'ants', wording: 'group_only', headline: 'Looks like an ant', subhead: null },
        group: { id: 'ants', label: 'Ants', generic: 'an ant' },
        entry: null,
        evidence: {},
        candidates: [
          { slug: 'top-ant', common_name: 'Top Ant', strength: 'strong', difference_from_top: null, local: 'common_here_now' },
          { slug: 'alt-ant', common_name: 'Alt Ant', strength: 'possible', difference_from_top: 'Smaller, rounder head.', local: 'uncommon_here' },
        ],
        next_photo: null,
        referral: null,
      },
      next_step: { kind: 'unclear', title: 'Not sure yet', body: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    expect(await screen.findByText('Looks like an ant')).toBeInTheDocument();
    // No entry card names Top Ant, so it must still surface as a possibility
    // instead of being silently discarded as "already shown".
    expect(screen.getByText('Other possibilities')).toBeInTheDocument();
    expect(screen.getByText('Top Ant')).toBeInTheDocument();
    expect(screen.getByText('Alt Ant')).toBeInTheDocument();
    expect(screen.getByText('Smaller, rounder head.')).toBeInTheDocument();
  });

  it('renders source-backed generic medical guidance when an unapproved species cannot be named', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    const safety = 'Widow bites can be medically significant. See a doctor for a suspected bite, and call 911 if someone has trouble breathing.';
    api.createPhotoId.mockResolvedValueOnce({
      id: 'v2medical', type: 'pest', created_at: '2026-09-26T00:00:00Z', result: {},
      v2: {
        version: 2, catalog_version: '2026-09-26.1', tier: 'needs_more_evidence',
        answer: { level: 'subgroup', node_id: 'widow-spiders', wording: 'group_only', headline: 'Looks like a widow spider', subhead: 'Latrodectus' },
        group: { id: 'spiders', label: 'Spiders', generic: 'a spider' }, entry: null,
        generic_safety_line: safety, evidence: {}, candidates: [], next_photo: null, referral: null,
      },
      next_step: { kind: 'unclear', title: 'Not sure yet', body: 'A clearer photo would help.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    expect(await screen.findByText('Looks like a widow spider')).toBeInTheDocument();
    expect(screen.getByText(safety)).toBeVisible();
    expect(screen.queryByRole('button', { name: /^About /i })).not.toBeInTheDocument();
  });

  it('an unresolved group answer with next_photo shows the retake card; tapping it returns to photos with the ask banner and keeps the existing photo', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    const v2GroupOnly = {
      version: 2, catalog_version: '2026-09-26.1', tier: 'needs_more_evidence',
      answer: { level: 'group', node_id: 'ants', wording: 'group_only', headline: 'Looks like an ant', subhead: null },
      group: { id: 'ants', label: 'Ants', generic: 'an ant' },
      entry: null,
      evidence: {},
      candidates: [],
      next_photo: {
        ask: 'A close-up showing the waist from the side would settle it.', why: 'That view separates the two most likely ants.', safety_line: 'The compared look-alike can sting.',
      },
      referral: null,
    };
    api.createPhotoId.mockResolvedValueOnce({
      id: 'v2g', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {}, v2: v2GroupOnly,
      next_step: { kind: 'unclear', title: 'Not sure yet', body: "We'll take another look." },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    expect(await screen.findByText('Looks like an ant')).toBeInTheDocument();
    expect(screen.getByText('Needs more evidence')).toBeInTheDocument();
    // No entry means no verdict chip / About section.
    expect(screen.queryByRole('button', { name: /^About /i })).not.toBeInTheDocument();
    expect(screen.getByText('A photo that would help confirm it')).toBeInTheDocument();
    expect(screen.getByText('A close-up showing the waist from the side would settle it.')).toBeInTheDocument();
    expect(screen.getByText('That view separates the two most likely ants.')).toBeInTheDocument();
    // The compared look-alike's own warning shows with the comparison (Codex #5250 r7).
    expect(screen.getByText('The compared look-alike can sting.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Take this photo' }));
    // Back on the photos step, with the retake ask shown as a banner...
    expect(await screen.findByText('A close-up showing the waist from the side would settle it.')).toBeInTheDocument();
    // ...and the existing photo kept (not cleared).
    expect(screen.getByRole('img')).toBeInTheDocument();
    expect(screen.queryByText(/3-photo limit/)).not.toBeInTheDocument();

    // "Identify" from here runs a normal new identification — no invented params.
    api.createPhotoId.mockResolvedValueOnce({
      id: 'v2g2', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {}, v2: { ...v2GroupOnly, next_photo: null },
      next_step: { kind: 'none', title: 'Fine', body: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await waitFor(() => expect(api.createPhotoId).toHaveBeenCalledTimes(2));
    const [, secondPayload] = api.createPhotoId.mock.calls[1];
    expect(secondPayload.photos).toHaveLength(1);
  });

  it('the retake banner tells the customer to remove a photo first when already at the 3-photo limit', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), {
      target: { files: [photoFile(), photoFile(), photoFile()] },
    });
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(3));

    api.createPhotoId.mockResolvedValueOnce({
      id: 'v2full', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {},
      v2: {
        version: 2, catalog_version: '2026-09-26.1', tier: 'needs_more_evidence',
        answer: { level: 'group', node_id: 'ants', wording: 'group_only', headline: 'Looks like an ant', subhead: null },
        group: { id: 'ants', label: 'Ants', generic: 'an ant' }, entry: null, evidence: {}, candidates: [],
        next_photo: { ask: 'A photo from directly above would settle it.', why: 'y' }, referral: null,
      },
      next_step: { kind: 'unclear', title: 'Not sure yet', body: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Take this photo' }));

    expect(await screen.findByText('A photo from directly above would settle it.')).toBeInTheDocument();
    expect(screen.getByText(/3-photo limit/)).toBeInTheDocument();
    expect(screen.getAllByRole('img')).toHaveLength(3);

    // Codex #4882 r1: the limit line follows the live count — removing a
    // photo clears it while the ask stays.
    fireEvent.click(screen.getByRole('button', { name: 'Remove photo 1' }));
    expect(screen.queryByText(/3-photo limit/)).not.toBeInTheDocument();
    expect(screen.getByText('A photo from directly above would settle it.')).toBeInTheDocument();
  });

  it('next_photo.photo_can_confirm === false shows the ask under a "can\'t confirm" heading with no retake button', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'v2cantconfirm', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {},
      v2: {
        version: 2, catalog_version: '2026-09-26.1', tier: 'needs_more_evidence',
        answer: { level: 'group', node_id: 'ants', wording: 'group_only', headline: 'Looks like an ant', subhead: null },
        group: { id: 'ants', label: 'Ants', generic: 'an ant' }, entry: null, evidence: {}, candidates: [],
        next_photo: {
          ask: 'These two can only be told apart with a lab sample.',
          why: 'A technician can confirm it on an inspection.',
          photo_can_confirm: false,
        },
        referral: null,
      },
      next_step: { kind: 'unclear', title: 'Not sure yet', body: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    expect(await screen.findByText("A photo can't confirm this one")).toBeInTheDocument();
    expect(screen.getByText('These two can only be told apart with a lab sample.')).toBeInTheDocument();
    expect(screen.getByText('A technician can confirm it on an inspection.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Take this photo' })).not.toBeInTheDocument();
    expect(screen.queryByText('A photo that would help confirm it')).not.toBeInTheDocument();
  });

  it('next_photo.photo_can_confirm === true keeps the normal retake flow (same as missing)', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'v2canconfirm', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {},
      v2: {
        version: 2, catalog_version: '2026-09-26.1', tier: 'needs_more_evidence',
        answer: { level: 'group', node_id: 'ants', wording: 'group_only', headline: 'Looks like an ant', subhead: null },
        group: { id: 'ants', label: 'Ants', generic: 'an ant' }, entry: null, evidence: {}, candidates: [],
        next_photo: { ask: 'A side close-up would help.', why: 'y', photo_can_confirm: true },
        referral: null,
      },
      next_step: { kind: 'unclear', title: 'Not sure yet', body: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    expect(await screen.findByText('A photo that would help confirm it')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Take this photo' })).toBeInTheDocument();
  });

  it('a history-sourced retake clears an unrelated note/location left over from an earlier, abandoned photos-step visit (Codex round-0 P1)', async () => {
    api.getPhotoIds.mockResolvedValue({
      items: [{ id: 'h1', type: 'pest', created_at: '2026-09-25T00:00:00Z', headline: 'Ants', next_step_kind: 'unclear' }],
    });
    api.getPhotoId.mockResolvedValueOnce({
      id: 'h1', type: 'pest', created_at: '2026-09-25T00:00:00Z',
      result: {},
      v2: {
        version: 2, catalog_version: '2026-09-26.1', tier: 'needs_more_evidence',
        answer: { level: 'group', node_id: 'ants', wording: 'group_only', headline: 'Looks like an ant', subhead: null },
        group: { id: 'ants', label: 'Ants', generic: 'an ant' }, entry: null, evidence: {}, candidates: [],
        next_photo: { ask: 'A close-up from the side would settle it.', why: 'y' }, referral: null,
      },
      next_step: { kind: 'unclear', title: 'Not sure yet', body: 'x' },
      photos: [],
    });
    render(<Harness />);

    // Start a DIFFERENT, abandoned photos-step visit — note/location entered
    // but never identified — then back out to the picker.
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(screen.getByPlaceholderText('Anything else worth mentioning?'), {
      target: { value: 'Found near the garage' },
    });
    fireEvent.change(screen.getByLabelText('Where on the property (optional)'), { target: { value: 'garage_lanai' } });
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    // Now open the unrelated history item and retake its next photo.
    fireEvent.click(await screen.findByText('Ants'));
    fireEvent.click(await screen.findByRole('button', { name: 'Take this photo' }));

    expect(await screen.findByText('A close-up from the side would settle it.')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Anything else worth mentioning?')).toHaveValue('');
    expect(screen.getByLabelText('Where on the property (optional)')).toHaveValue('');

    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');
    api.createPhotoId.mockResolvedValueOnce({
      id: 'h1-retake', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {}, v2: null, next_step: { kind: 'none', title: 'Fine', body: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await waitFor(() => expect(api.createPhotoId).toHaveBeenCalledTimes(1));
    const [, payload] = api.createPhotoId.mock.calls[0];
    expect(payload.note).toBeUndefined();
    expect(payload.location).toBeUndefined();
  });

  it('a history-sourced retake clears busyPhotos left stuck by an abandoned photo read on an earlier visit (Codex round-0 P1)', async () => {
    api.getPhotoIds.mockResolvedValue({
      items: [{ id: 'h2', type: 'pest', created_at: '2026-09-25T00:00:00Z', headline: 'Roaches', next_step_kind: 'unclear' }],
    });
    api.getPhotoId.mockResolvedValueOnce({
      id: 'h2', type: 'pest', created_at: '2026-09-25T00:00:00Z',
      result: {},
      v2: {
        version: 2, catalog_version: '2026-09-26.1', tier: 'needs_more_evidence',
        answer: { level: 'group', node_id: 'roaches', wording: 'group_only', headline: 'Looks like a roach', subhead: null },
        group: { id: 'roaches', label: 'Roaches', generic: 'a roach' }, entry: null, evidence: {}, candidates: [],
        next_photo: { ask: 'The underside would help.', why: 'y' }, referral: null,
      },
      next_step: { kind: 'unclear', title: 'Not sure yet', body: 'x' },
      photos: [],
    });
    // A FileReader whose read never completes on its own (same pattern as the
    // "switching type mid photo-read" test above).
    class DeferredFileReader {
      readAsDataURL() { DeferredFileReader.pending.push(this); }
    }
    DeferredFileReader.pending = [];
    vi.stubGlobal('FileReader', DeferredFileReader);
    render(<Harness />);

    // Start adding a photo on a DIFFERENT, abandoned visit and leave the read
    // pending, then back out to the picker without it ever resolving.
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    expect(await screen.findByText('Adding…')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    // Open the unrelated history item and retake its next photo.
    fireEvent.click(await screen.findByText('Roaches'));
    fireEvent.click(await screen.findByRole('button', { name: 'Take this photo' }));

    // Add must not be stuck disabled on "Adding…", and a fresh photo/Identify
    // must both work.
    await screen.findByText('The underside would help.');
    expect(screen.getByText('Add')).toBeInTheDocument();
    expect(screen.queryByText('Adding…')).not.toBeInTheDocument();

    vi.stubGlobal('FileReader', FixtureFileReader);
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');
    api.createPhotoId.mockResolvedValueOnce({
      id: 'h2-retake', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {}, v2: null, next_step: { kind: 'none', title: 'Fine', body: 'x' },
    });
    expect(screen.getByRole('button', { name: 'Identify' })).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await waitFor(() => expect(api.createPhotoId).toHaveBeenCalledTimes(1));
  });

  it('a referral next_step renders the referral text and a Done button, with no request CTA', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'v2ref', type: 'pest', created_at: '2026-09-26T00:00:00Z',
      result: {},
      v2: {
        version: 2, catalog_version: '2026-09-26.1', tier: 'needs_more_evidence',
        answer: { level: 'entry', node_id: 'honey-bee', wording: 'likely', headline: 'Likely: Honey Bee', subhead: 'Apis mellifera' },
        group: { id: 'bees', label: 'Bees', generic: 'a bee' },
        entry: null, evidence: {}, candidates: [], next_photo: null,
        referral: { kind: 'bee_relocation', text: 'Honey bees are protected — we referred this to a local beekeeper for relocation.' },
      },
      next_step: { kind: 'referral', title: 'Referred out', body: 'We connected you with a local beekeeper.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));

    expect(await screen.findByText(/Honey bees are protected/)).toBeInTheDocument();
    expect(screen.getByText('Referred out')).toBeInTheDocument();
    expect(screen.getByText('We connected you with a local beekeeper.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request service' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send to the team' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Book free re-service' })).not.toBeInTheDocument();
  });
});

describe('request handoff falls back to live inputs (Codex r7 P2)', () => {
  it('a live actionable result missing request_prefill falls back to the type/note/location the customer already entered', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    const onOpenRequest = vi.fn();
    render(<Harness onOpenRequest={onOpenRequest} />);

    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Lawn spot'));
    const fileInput = document.querySelector('input[type="file"]');
    expect(fileInput).not.toHaveAttribute('capture');
    fireEvent.change(fileInput, { target: { files: [photoFile()] } });
    await screen.findByRole('img');
    fireEvent.change(screen.getByPlaceholderText('Anything else worth mentioning?'), {
      target: { value: 'Yellow patches by the driveway' },
    });
    fireEvent.change(screen.getByLabelText('Where on the property (optional)'), { target: { value: 'back_yard' } });

    api.createPhotoId.mockResolvedValueOnce({
      id: 'x1', type: 'lawn', created_at: '2026-09-24T00:00:00Z',
      result: { grass_type: 'Bahia', scores: { turf_density: 50, weed_coverage: 20, color_health: 5 }, signals: [], observations: 'obs' },
      next_step: { kind: 'unclear', title: 'Not sure yet', body: "Let's have the team look." }, // no request_prefill
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await screen.findByText('Not sure yet');
    fireEvent.click(screen.getByRole('button', { name: 'Send to the team' }));

    expect(onOpenRequest).toHaveBeenCalledTimes(1);
    const call = onOpenRequest.mock.calls[0][0];
    expect(call.category).toBe('lawn_concern');
    expect(call.location).toBe('back_yard');
    expect(call.note).toBe('Yellow patches by the driveway');
    expect(call.photos).toHaveLength(1);
  });

  it('a live tree/shrub result with no request_prefill falls back to a blank category (no matching ticket category exists)', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    const onOpenRequest = vi.fn();
    render(<Harness onOpenRequest={onOpenRequest} />);

    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Tree or shrub'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'x2', type: 'tree_shrub', created_at: '2026-09-24T00:00:00Z',
      result: { plant_groups: [], scores: { foliage_fullness: 50, leaf_color_vigor: 50, overall: 50 }, signals: [], summary: 's' },
      next_step: { kind: 'request', title: 'Send this in', body: 'y' }, // no request_prefill
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await screen.findByText('Send this in');
    fireEvent.click(screen.getByRole('button', { name: 'Request service' }));

    expect(onOpenRequest).toHaveBeenCalledTimes(1);
    expect(onOpenRequest.mock.calls[0][0].category).toBe('');
  });

  it('a HISTORY result missing request_prefill stays blank — no live note/location to fall back to', async () => {
    api.getPhotoIds.mockResolvedValueOnce({
      items: [{ id: 'h1', type: 'pest', created_at: '2026-09-01T00:00:00Z', headline: 'Ghost ant', next_step_kind: 'unclear' }],
    });
    api.getPhotoId.mockResolvedValueOnce({
      id: 'h1', type: 'pest', created_at: '2026-09-01T00:00:00Z',
      result: { label: 'Ghost ant', confidence: 'high', safety: {}, about: 'x', urgency: 'low' },
      next_step: { kind: 'unclear', title: 'Not sure', body: 'y' }, // no request_prefill
    });
    const onOpenRequest = vi.fn();
    render(<Harness onOpenRequest={onOpenRequest} />);

    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(await screen.findByText('Ghost ant'));
    await screen.findByText('Not sure');
    fireEvent.click(screen.getByRole('button', { name: 'Send to the team' }));

    expect(onOpenRequest).toHaveBeenCalledTimes(1);
    const call = onOpenRequest.mock.calls[0][0];
    expect(call.category).toBe('');
    expect(call.location).toBe('');
    expect(call.note).toBe('');
    expect(call.photos).toHaveLength(0);
    expect(call.photoIdSource).toEqual({ type: 'pest', id: 'h1' });
  });
});

describe('lawn/tree_shrub/palm subject: picker, chips, guided shots (L5 — dark until the server sends v2.kind === "workup")', () => {
  it('shows Palm alongside Lawn spot and Tree or shrub', async () => {
    api.getPhotoIds.mockResolvedValueOnce({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    expect(screen.getByText('Palm')).toBeInTheDocument();
  });

  it('a pest identify sends no subject/chips field at all (unchanged request shape)', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Bug or pest'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');
    expect(screen.queryByText('A few quick questions (optional)')).not.toBeInTheDocument();
    expect(screen.queryByText('Three photos that help most')).not.toBeInTheDocument();

    api.createPhotoId.mockResolvedValueOnce({
      id: 'p1', type: 'pest', created_at: '2026-09-28T00:00:00Z',
      result: { label: 'x' }, next_step: { kind: 'none', title: 'x', body: 'y' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await waitFor(() => expect(api.createPhotoId).toHaveBeenCalledTimes(1));
    const [type, payload] = api.createPhotoId.mock.calls[0];
    expect(type).toBe('pest');
    expect(payload.subject).toBeUndefined();
    expect(payload.chips).toBeUndefined();
  });

  it('a lawn identify sends subject: "lawn", the guided shot labels, and serializes tapped chips (grass type omitted; "not sure" on pets omits the key)', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Lawn spot'));
    const fileInput = document.querySelector('input[type="file"]');
    expect(fileInput).not.toHaveAttribute('capture');
    fireEvent.change(fileInput, { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    expect(screen.getByText('Three photos that help most')).toBeInTheDocument();
    expect(screen.getByText('The edge where bad meets good, from about 3 feet away')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /grass type/i })).not.toBeInTheDocument();

    fireEvent.click(within(screen.getByRole('group', { name: 'Watering, days per week' })).getByRole('button', { name: '3+ days' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Anything applied in the last 2 weeks, by anyone' })).getByRole('button', { name: 'Fertilizer' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'When did it start' })).getByRole('button', { name: 'Weeks' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Is it spreading' })).getByRole('button', { name: 'Yes' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Light' })).getByRole('button', { name: 'Full sun' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Do pets use this area' })).getByRole('button', { name: 'Not sure' }));

    api.createPhotoId.mockResolvedValueOnce({
      id: 'l1', type: 'lawn', created_at: '2026-09-28T00:00:00Z',
      result: {}, next_step: { kind: 'none', title: 'x', body: 'y' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await waitFor(() => expect(api.createPhotoId).toHaveBeenCalledTimes(1));
    const [type, payload] = api.createPhotoId.mock.calls[0];
    expect(type).toBe('lawn');
    expect(payload.subject).toBe('lawn');
    expect(payload.chips).toEqual({
      watering_days: 3, recent_application: 'fertilizer', onset: 'weeks', spreading: true, light: 'full_sun',
    });
  });

  it('a palm identify POSTs to the tree_shrub route with subject: "palm" and a free-text plant name (plant_slug stays null)', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Palm'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    fireEvent.change(screen.getByPlaceholderText('e.g. Queen palm'), { target: { value: '  Queen palm  ' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Which fronds' })).getByRole('button', { name: 'Oldest' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Fruit dropping early' })).getByRole('button', { name: 'No' }));

    api.createPhotoId.mockResolvedValueOnce({
      id: 'pm1', type: 'tree_shrub', created_at: '2026-09-28T00:00:00Z',
      result: {}, next_step: { kind: 'none', title: 'x', body: 'y' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await waitFor(() => expect(api.createPhotoId).toHaveBeenCalledTimes(1));
    const [type, payload] = api.createPhotoId.mock.calls[0];
    expect(type).toBe('tree_shrub');
    expect(payload.subject).toBe('palm');
    expect(payload.chips).toEqual({ fronds: 'oldest', fruit_dropping: false, plant_slug: null, plant_name: 'Queen palm' });
  });

  it('a tree/shrub identify sends subject: "tree_shrub" with its own chip set (no recent_application/onset chips)', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Tree or shrub'));
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    fireEvent.click(within(screen.getByRole('group', { name: 'Watering' })).getByRole('button', { name: 'By hand' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Where it started' })).getByRole('button', { name: 'Top' }));

    api.createPhotoId.mockResolvedValueOnce({
      id: 't1', type: 'tree_shrub', created_at: '2026-09-28T00:00:00Z',
      result: {}, next_step: { kind: 'none', title: 'x', body: 'y' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await waitFor(() => expect(api.createPhotoId).toHaveBeenCalledTimes(1));
    const [type, payload] = api.createPhotoId.mock.calls[0];
    expect(type).toBe('tree_shrub');
    expect(payload.subject).toBe('tree_shrub');
    expect(payload.chips).toEqual({ watering: 'hand', where_started: 'top', plant_slug: null });
  });
});

describe('lawn/tree_shrub/palm workup card (renders only when data.v2.kind === "workup")', () => {
  const workupSymptom = {
    version: 2, kind: 'workup', catalog_version: '2026-09-28.1', subject_type: 'lawn', tier: 'needs_more_evidence',
    subject: {
      plant: { slug: 'st-augustinegrass', common_name: 'St. Augustinegrass', source: 'account', wording: null },
      weeds: [{
        slug: 'purple-nutsedge', common_name: 'Purple Nutsedge', scientific_name: 'Cyperus rotundus',
        wording: 'pretty_sure', verdict: 'call', what_it_means: 'Nutsedge spreads by tubers.', fact: 'A nutsedge fact.',
      }],
    },
    answer: { level: 'symptom', symptom: 'browning', headline: 'Brown patches in the lawn', subhead: null, wording: null, node_id: null },
    observed: ['Irregular yellow to brown patches that do not recover from the center'],
    possibilities: [{
      slug: 'chinch-bug', common_name: 'Southern Chinch Bug', kind: 'organism', strength: 'possible', outcome: null,
      confirmable_by: null, fits: ['Damage along a hot, sunny edge'], not_yet: ['A blade/crown close-up showing the bugs'],
      local: ['peak_season'], what_it_means: 'Chinch bugs feed at the base of the grass and cause irregular patches.',
      verdict: 'call', action: 'specialist',
    }],
    evidence: {
      photos: 3,
      chips: { watering_days: 3, recent_application: 'none', onset: 'weeks', spreading: true, light: 'full_sun' },
      account: { grass_type: 'st-augustinegrass' },
    },
    settle_it: {
      kind: 'field_test', who: 'customer', name: 'Soap flush',
      how: 'Mix dish soap in a bucket of water and pour it on the edge.',
      reads_as: 'Chinch bugs float up within 5 minutes.', photo_can_confirm: true,
    },
    next_step_hint: { kind: 'inspection', text: 'A technician checks this on your next visit.' },
    referral: null,
    quality: { usable: true, issue: 'none' },
  };

  async function openLawnResultWith(v2) {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Lawn spot'));
    const fileInput = document.querySelector('input[type="file"]');
    expect(fileInput).not.toHaveAttribute('capture');
    fireEvent.change(fileInput, { target: { files: [photoFile()] } });
    await screen.findByRole('img');
    api.createPhotoId.mockResolvedValueOnce({
      id: 'w1', type: 'lawn', created_at: '2026-09-28T00:00:00Z',
      result: { grass_type: 'unused-v1-shape' }, v2,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await screen.findByText(v2.answer.headline);
    return screen.getByRole('dialog', { name: 'Photo ID' });
  }

  it('renders every section, in order, with the fixed section labels and the weed identity chip under the headline', async () => {
    const dialog = await openLawnResultWith(workupSymptom);
    const text = dialog.textContent;

    expect(screen.getByText('Brown patches in the lawn')).toBeInTheDocument();
    expect(screen.getByText('Needs more evidence')).toBeInTheDocument();
    expect(screen.getByText("Also spotted: Purple Nutsedge — we're pretty sure")).toBeInTheDocument();
    expect(screen.getByText('What we can see')).toBeInTheDocument();
    expect(screen.getByText('Irregular yellow to brown patches that do not recover from the center')).toBeInTheDocument();
    expect(screen.getByText('What may explain it')).toBeInTheDocument();
    expect(screen.getByText('Southern Chinch Bug')).toBeInTheDocument();
    expect(screen.getByText('Possible match')).toBeInTheDocument();
    expect(screen.getByText('Peak season')).toBeInTheDocument();
    expect(screen.getByText('Evidence we have')).toBeInTheDocument();
    expect(screen.getByText('3 photos')).toBeInTheDocument();
    expect(screen.getByText('Watered 3+ days/week')).toBeInTheDocument();
    expect(screen.getByText('No application in the last 2 weeks')).toBeInTheDocument();
    expect(screen.getByText('The one thing that would settle it')).toBeInTheDocument();
    expect(text).toContain('A technician checks this on your next visit.');
    expect(screen.getByRole('button', { name: 'Request service' })).toBeInTheDocument();

    // Order: headline -> tier -> What we can see -> What may explain it ->
    // Evidence we have -> The one thing that would settle it -> next step.
    const idx = (s) => text.indexOf(s);
    expect(idx('Brown patches in the lawn')).toBeGreaterThanOrEqual(0);
    expect(idx('Needs more evidence')).toBeGreaterThan(idx('Brown patches in the lawn'));
    expect(idx('What we can see')).toBeGreaterThan(idx('Needs more evidence'));
    expect(idx('What may explain it')).toBeGreaterThan(idx('What we can see'));
    expect(idx('Evidence we have')).toBeGreaterThan(idx('What may explain it'));
    expect(idx('The one thing that would settle it')).toBeGreaterThan(idx('Evidence we have'));
    expect(idx('A technician checks this on your next visit.')).toBeGreaterThan(idx('The one thing that would settle it'));
  });

  it('a field_test settle_it marks the test optional and always pairs it with the technician line', async () => {
    const dialog = await openLawnResultWith(workupSymptom);
    expect(dialog.textContent).toContain('Soap flush');
    expect(dialog.textContent).toContain('(optional)');
    expect(screen.getByText('Chinch bugs float up within 5 minutes.')).toBeInTheDocument();
    expect(dialog.textContent).toContain('or a technician checks it on your next visit.');
    // field_test never gets a retake button — only photo/retake kinds do.
    expect(screen.queryByRole('button', { name: 'Take this photo' })).not.toBeInTheDocument();
  });

  it('an inspection next_step_hint opens the same request handoff as today\'s next-step CTAs', async () => {
    await openLawnResultWith(workupSymptom);
    const onOpenRequest = vi.fn();
    cleanup();
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness onOpenRequest={onOpenRequest} />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Lawn spot'));
    const fileInput = document.querySelector('input[type="file"]');
    expect(fileInput).not.toHaveAttribute('capture');
    fireEvent.change(fileInput, { target: { files: [photoFile()] } });
    await screen.findByRole('img');
    api.createPhotoId.mockResolvedValueOnce({
      id: 'w1', type: 'lawn', created_at: '2026-09-28T00:00:00Z', result: {}, v2: workupSymptom,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await screen.findByText(workupSymptom.answer.headline);
    fireEvent.click(screen.getByRole('button', { name: 'Request service' }));
    expect(onOpenRequest).toHaveBeenCalledTimes(1);
  });

  const workupNamed = {
    version: 2, kind: 'workup', catalog_version: 'x', subject_type: 'palm', tier: 'ai_suggestion',
    subject: { plant: { slug: 'queen-palm', common_name: 'Queen Palm', source: 'photo', wording: 'likely' }, weeds: [] },
    answer: {
      level: 'entry', symptom: null, headline: "We're pretty sure: Potassium Deficiency",
      subhead: 'Nutrient disorder', wording: 'pretty_sure', node_id: 'potassium-deficiency-palm',
    },
    observed: ['Translucent yellow-orange spotting on the oldest fronds', 'Frizzled leaflet tips'],
    possibilities: [
      {
        slug: 'potassium-deficiency-palm', common_name: 'Potassium Deficiency', kind: 'disorder', strength: 'strong',
        outcome: 'manageable', confirmable_by: 'photo', fits: ['Translucent yellow-orange spots on the oldest fronds'],
        not_yet: [], local: ['fits_fronds'], what_it_means: 'Potassium moves from old to new growth, so deficiency shows oldest first.',
        verdict: 'watch', action: 'fix_conditions',
      },
      {
        slug: 'lethal-bronzing', common_name: 'Lethal Bronzing', kind: 'disease', strength: 'possible',
        outcome: 'no_cure', confirmable_by: 'lab', fits: ['Also starts on the oldest fronds'],
        not_yet: ['Premature fruit drop', 'Spear leaf condition'], local: [],
        what_it_means: 'Lethal bronzing has no cure and is confirmed by a lab test.', verdict: 'call', action: 'specialist',
      },
    ],
    evidence: { photos: 2, chips: { fronds: 'oldest', recently_planted: false }, account: {} },
    settle_it: { kind: 'photo', text: 'A photo of the crown showing the spear leaf and any fruit stalks.', photo_can_confirm: true },
    next_step_hint: { kind: 'specialist', text: 'This needs a licensed arborist or palm specialist; a technician can point you to one.' },
    referral: null,
    quality: { usable: true, issue: 'none' },
  };

  it('a named condition renders the "Likely/pretty sure" headline + subhead, the outcome chip, and a photo settle_it retake button; specialist next_step_hint shows text + Done (no request CTA)', async () => {
    const dialog = await openLawnResultWith(workupNamed);
    expect(screen.getByText("We're pretty sure: Potassium Deficiency")).toBeInTheDocument();
    expect(screen.getByText('Nutrient disorder')).toBeInTheDocument();
    expect(screen.getByText('AI suggestion')).toBeInTheDocument();
    expect(screen.getByText('Cannot be cured')).toBeInTheDocument();
    expect(screen.getByText('Fits which fronds')).toBeInTheDocument();
    expect(dialog.textContent).toContain('A photo of the crown showing the spear leaf and any fruit stalks.');
    expect(screen.getByRole('button', { name: 'Take this photo' })).toBeInTheDocument();
    expect(dialog.textContent).toContain('This needs a licensed arborist or palm specialist');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request service' })).not.toBeInTheDocument();
  });

  it('a possibility or weed carrying a catalog safety line shows it in the row, the sheet and under the weed chips (Codex #5250 r3)', async () => {
    const poison = 'Some fairy-ring mushrooms are poisonous; keep children and pets away from them.';
    const sap = 'The milky sap can irritate skin and eyes.';
    const withWarnings = {
      ...workupNamed,
      subject: { ...workupNamed.subject, weeds: [{ slug: 'spotted-spurge', common_name: 'Spotted Spurge', wording: 'likely', safety_line: sap }] },
      possibilities: [{ ...workupNamed.possibilities[1], slug: 'fairy-ring', common_name: 'Fairy Ring', safety_line: poison }],
    };
    await openLawnResultWith(withWarnings);
    expect(screen.getByText(sap)).toBeInTheDocument();
    expect(screen.getByText(poison)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Fairy Ring'));
    const sheet = await screen.findByRole('dialog', { name: 'Fairy Ring' });
    expect(within(sheet).getByText(poison)).toBeInTheDocument();
  });

  it('a referral renders its text once instead of crashing the card, and the named plant shows with its warning (Codex #5250 r4)', async () => {
    const referralText = 'This needs a licensed arborist or palm specialist; a technician can point you to one.';
    const petWarning = 'All parts of sago palm are toxic to dogs, cats and horses; call your vet right away if a pet chews any part.';
    const referred = {
      ...workupNamed,
      subject_type: 'tree_shrub',
      subject: { plant: { slug: 'sago-palm', common_name: 'Sago Palm', source: 'photo', wording: 'pretty_sure', safety_line: petWarning }, weeds: [] },
      next_step_hint: { kind: 'specialist', text: referralText },
      referral: { kind: 'arborist', text: referralText },
    };
    const dialog = await openLawnResultWith(referred);
    expect(screen.getAllByText(referralText)).toHaveLength(1);
    expect(screen.getByText("Plant: Sago Palm — we're pretty sure")).toBeInTheDocument();
    expect(screen.getByText(petWarning)).toBeInTheDocument();
    expect(dialog.textContent).toContain('Potassium Deficiency');
  });

  it('an account grass on file shows as the grass on file', async () => {
    await openLawnResultWith(workupSymptom);
    expect(screen.getByText('Grass on file: St. Augustinegrass')).toBeInTheDocument();
  });

  it('tapping a possibility opens a sheet with its what_it_means', async () => {
    await openLawnResultWith(workupNamed);
    fireEvent.click(screen.getByText('Lethal Bronzing'));
    expect(await screen.findByRole('dialog', { name: 'Lethal Bronzing' })).toBeInTheDocument();
    expect(screen.getByText('Lethal bronzing has no cure and is confirmed by a lab test.')).toBeInTheDocument();
  });

  const workupRetake = {
    version: 2, kind: 'workup', catalog_version: 'x', subject_type: 'lawn', tier: 'needs_more_evidence',
    subject: { plant: null, weeds: [] },
    answer: { level: 'symptom', symptom: 'none', headline: "We couldn't tell from these photos", subhead: null, wording: null, node_id: null },
    observed: [],
    possibilities: [],
    evidence: { photos: 1, chips: {}, account: {} },
    settle_it: { kind: 'retake', text: 'Take the three photos again in better light: the whole area, the edge where bad meets good, and a close-up.' },
    next_step_hint: { kind: 'unclear', text: "We're not sure yet — the team can take a look." },
    referral: null,
    quality: { usable: false, issue: 'blurry' },
  };

  it('a zero-possibility workup shows the retake settle_it + button, and tapping it returns to photos keeping the existing photo; unclear next_step_hint offers "Send to the team"', async () => {
    await openLawnResultWith(workupRetake);
    expect(screen.getByText(/Take the three photos again in better light/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send to the team' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Take these photos again' }));
    expect(await screen.findByText(/Take the three photos again in better light/)).toBeInTheDocument();
    // Back on the photos step with the existing (live) photo kept.
    expect(screen.getAllByRole('img').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: 'Identify' })).toBeInTheDocument();
  });

  it('a palm workup opened from history (stored under the tree_shrub route) restores the palm subject on retake, so resubmitting still sends subject: "palm"', async () => {
    api.getPhotoIds.mockResolvedValueOnce({
      items: [{ id: 'pmh1', type: 'tree_shrub', created_at: '2026-09-27T00:00:00Z', headline: workupNamed.answer.headline, next_step_kind: 'specialist' }],
    });
    api.getPhotoId.mockResolvedValueOnce({
      id: 'pmh1', type: 'tree_shrub', created_at: '2026-09-27T00:00:00Z',
      result: { plant_groups: [] }, v2: workupNamed,
      photos: [{ id: 'ph1', url: 'https://example.com/saved.jpg' }],
    });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(await screen.findByText(workupNamed.answer.headline));
    await screen.findByRole('button', { name: 'Take this photo' });

    fireEvent.click(screen.getByRole('button', { name: 'Take this photo' }));
    // Back on the photos step — a history-sourced retake starts with no
    // photos (openHistoryItem clears live photos), so a new one is added.
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photoFile()] } });
    await screen.findByRole('img');

    api.createPhotoId.mockResolvedValueOnce({
      id: 'pm2', type: 'tree_shrub', created_at: '2026-09-28T00:00:00Z', result: {}, next_step: { kind: 'none', title: 'x', body: 'y' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    await waitFor(() => expect(api.createPhotoId).toHaveBeenCalledTimes(1));
    const [type, payload] = api.createPhotoId.mock.calls[0];
    expect(type).toBe('tree_shrub');
    expect(payload.subject).toBe('palm');
  });

  const workupIdentity = {
    version: 2, kind: 'identity', subject_type: 'palm', tier: 'ai_suggestion',
    answer: { level: 'entry', headline: "We're pretty sure: Queen Palm", subhead: 'Syagrus romanzoffiana', wording: 'pretty_sure' },
    entry: {
      slug: 'queen-palm', common_name: 'Queen Palm', scientific_name: 'Syagrus romanzoffiana', kind: 'host_plant',
      verdict: 'ally', verdict_label: 'A palm we know well', what_it_means: 'A common landscape palm in SW Florida.',
    },
    candidates: [],
    next_photo: null,
    quality: { usable: true, issue: 'none' },
  };

  it('kind: "identity" still renders through the existing V2Result, unchanged', async () => {
    const dialog = await openLawnResultWith(workupIdentity);
    expect(screen.getByText("We're pretty sure: Queen Palm")).toBeInTheDocument();
    expect(screen.getByText('Syagrus romanzoffiana')).toBeInTheDocument();
    expect(screen.getByText('AI suggestion')).toBeInTheDocument();
    expect(screen.getByText('A palm we know well')).toBeInTheDocument();
    // None of the workup-only section headings render for an identity answer.
    expect(dialog.textContent).not.toContain('What may explain it');
    expect(dialog.textContent).not.toContain('The one thing that would settle it');
  });

  it('an unrecognized v2.kind falls back to today\'s v1 result body instead of guessing at a shape', async () => {
    api.getPhotoIds.mockResolvedValue({ items: [] });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(screen.getByText('Lawn spot'));
    const fileInput = document.querySelector('input[type="file"]');
    expect(fileInput).not.toHaveAttribute('capture');
    fireEvent.change(fileInput, { target: { files: [photoFile()] } });
    await screen.findByRole('img');
    api.createPhotoId.mockResolvedValueOnce({
      id: 'w2', type: 'lawn', created_at: '2026-09-28T00:00:00Z',
      result: { grass_type: 'Bahia', scores: { turf_density: 50, weed_coverage: 5, color_health: 6 } },
      v2: { version: 2, kind: 'some_future_kind' },
      next_step: { kind: 'none', title: 'x', body: 'y' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Identify' }));
    expect(await screen.findByText('Bahia')).toBeInTheDocument();
  });

  it('a v1 lawn response (no v2) renders LawnResult exactly as before', async () => {
    api.getPhotoIds.mockResolvedValueOnce({
      items: [{ id: 'l1', type: 'lawn', created_at: '2026-09-02T00:00:00Z', headline: 'Front lawn', next_step_kind: 'request' }],
    });
    api.getPhotoId.mockResolvedValueOnce({
      id: 'l1', type: 'lawn', created_at: '2026-09-02T00:00:00Z',
      result: {
        grass_type: 'St. Augustine',
        scores: { turf_density: 72, weed_coverage: 14, color_health: 7 },
        signals: [{ key: 'watering', label: 'Watering', level: 'adequate' }],
        observations: 'Lawn observations here.',
      },
      next_step: { kind: 'request', title: 'Send this in', body: 'Our team can take a look.', request_prefill: { category: 'lawn_concern', location: 'front_yard', note: 'From Photo ID' } },
    });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(await screen.findByText('Front lawn'));
    expect(await screen.findByText('St. Augustine')).toBeInTheDocument();
    expect(screen.getByText('72%')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request service' })).toBeInTheDocument();
    expect(screen.queryByText('What may explain it')).not.toBeInTheDocument();
  });

  it('history reopen renders the stored workup the same way as a live result', async () => {
    api.getPhotoIds.mockResolvedValueOnce({
      items: [{ id: 'w3', type: 'lawn', created_at: '2026-09-27T00:00:00Z', headline: workupSymptom.answer.headline, next_step_kind: 'inspection' }],
    });
    api.getPhotoId.mockResolvedValueOnce({
      id: 'w3', type: 'lawn', created_at: '2026-09-27T00:00:00Z',
      result: { grass_type: 'unused-v1-shape' }, v2: workupSymptom,
    });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: /Photo ID/i }));
    fireEvent.click(await screen.findByText(workupSymptom.answer.headline));
    expect(await screen.findByText('What may explain it')).toBeInTheDocument();
    expect(screen.getByText('Southern Chinch Bug')).toBeInTheDocument();
    expect(screen.getByText('The one thing that would settle it')).toBeInTheDocument();
  });
});
