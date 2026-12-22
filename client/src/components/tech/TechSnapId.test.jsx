// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TechSnapId from './TechSnapId';

vi.mock('../../utils/ibImages', () => ({
  fileToImagePart: vi.fn(),
}));

import { fileToImagePart } from '../../utils/ibImages';

const MODES = [
  { id: 'auto', label: 'Auto' },
  { id: 'pest', label: 'Pest' },
  { id: 'weed_lawn', label: 'Weed / Lawn' },
  { id: 'label', label: 'Label' },
  { id: 'gate_code', label: 'Gate Code' },
];

const SAMPLE_RESULT = {
  mode: 'pest',
  category: 'pest',
  name: 'Ghost Ants',
  scientificName: 'Tapinoma melanocephalum',
  confidence: 'high',
  summary: 'Tiny ants with dark head and pale translucent legs near backsplash.',
  protocolKey: 'pest',
  protocolSubkey: null,
  protocol: {
    key: 'pest',
    subkey: null,
    title: 'Pest Control Protocol',
    notes: ['Callback with live activity: rotate active ingredient class.'],
    safetyRules: ['Keep bait away from repellent sprays.'],
    approvedProducts: [
      { name: 'Atticus Antapex WSG', rate: '10 g/gal', sprayVolume: '1 gal per 1,000 sq ft', where: 'Inside: cracks and crevices', limit: 'Not for Pharaoh ants' },
      { name: 'Taurus SC', rate: '0.4 fl oz/gal', sprayVolume: '2 qt per 160 linear ft', where: 'Outside: foundation band', limit: 'Max 4 exterior apps/year' },
    ],
  },
  fieldGuidance: ['Apply non-repellent interior crack & crevice', 'Place gel bait away from repellent'],
  safetyNotes: ['Wear nitrile gloves when mixing'],
  extractedText: 'EPA Reg. No. 91234-401',
  needsConfirmation: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  fileToImagePart.mockResolvedValue({
    mediaType: 'image/jpeg',
    data: '/9j/4AAQSkZJRg==',
    name: 'bug.jpg',
    previewUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TechSnapId', () => {
  it('renders nothing while disabled (enabled: false)', async () => {
    const techFetch = vi.fn().mockResolvedValue({ enabled: false, modes: MODES });
    const { container } = render(<TechSnapId techFetch={techFetch} />);
    await waitFor(() => expect(techFetch).toHaveBeenCalledWith('/tech/snap-id'));
    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('button', { name: /Identify/i })).not.toBeInTheDocument();
  });

  it('shows Identify button when enabled, opens inline panel with no capture attribute, uploads downscaled photo, and renders protocol + copyable text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const techFetch = vi.fn((path, opts) => {
      if (path === '/tech/snap-id') return Promise.resolve({ enabled: true, modes: MODES });
      if (path === '/tech/snap-id/analyze') {
        expect(opts.method).toBe('POST');
        const body = JSON.parse(opts.body);
        expect(body.mode).toBe('pest');
        expect(body.note).toBe('Under kitchen sink');
        expect(body.image).toEqual({ data: '/9j/4AAQSkZJRg==', mediaType: 'image/jpeg' });
        return Promise.resolve({ ok: true, result: SAMPLE_RESULT });
      }
      return Promise.reject(new Error(`Unexpected path ${path}`));
    });

    render(<TechSnapId techFetch={techFetch} />);
    const openBtn = await screen.findByRole('button', { name: /Identify/i });
    fireEvent.click(openBtn);

    // Switch mode and enter hint note.
    fireEvent.click(screen.getByRole('button', { name: 'Pest' }));
    expect(screen.getByRole('button', { name: 'Pest' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(screen.getByLabelText('Optional photo note'), { target: { value: 'Under kitchen sink' } });

    // File input must NOT set capture so iOS offers Camera + Photo Library.
    const fileInput = screen.getByLabelText('Choose photo to identify');
    expect(fileInput).toHaveAttribute('accept', 'image/*');
    expect(fileInput).not.toHaveAttribute('capture');

    const file = new File(['img'], 'bug.jpg', { type: 'image/jpeg' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    // Result renders name, scientific name, badge, Adam warning, protocol card, guidance, and extracted text.
    expect(await screen.findByText('Ghost Ants')).toBeInTheDocument();
    expect(screen.getByText('Tapinoma melanocephalum')).toBeInTheDocument();
    expect(screen.getByText('High')).toBeInTheDocument();
    expect(screen.getByText(/Needs Adam's look/i)).toBeInTheDocument();
    expect(screen.getByText(/Waves Approved Protocol: Pest Control Protocol/i)).toBeInTheDocument();
    expect(screen.getByText('Atticus Antapex WSG')).toBeInTheDocument();
    expect(screen.getByText(/2 qt per 160 linear ft/i)).toBeInTheDocument();
    expect(screen.getByText(/Callback with live activity: rotate active ingredient class/i)).toBeInTheDocument();
    expect(screen.getByText(/Restriction: Not for Pharaoh ants/i)).toBeInTheDocument();
    expect(screen.getByText(/Restriction: Max 4 exterior apps\/year/i)).toBeInTheDocument();
    expect(screen.getByText(/Keep bait away from repellent sprays/i)).toBeInTheDocument();
    expect(screen.getByText(/Check physical product label before mixing/i)).toBeInTheDocument();
    expect(screen.getByText('EPA Reg. No. 91234-401')).toBeInTheDocument();

    // 1-tap Copy button copies extracted text and shows Copied feedback.
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('EPA Reg. No. 91234-401'));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();

    // All inline text/controls stay >= 14px.
    const small = [...document.querySelectorAll('[style]')]
      .filter((el) => el.style.fontSize && parseFloat(el.style.fontSize) < 14);
    expect(small).toEqual([]);

    // Snap another resets to the photo picker; Close collapses back to Identify.
    fireEvent.click(screen.getByRole('button', { name: 'Snap another' }));
    expect(screen.getByRole('button', { name: /Take or Choose Photo/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close photo identifier' }));
    expect(screen.getByRole('button', { name: /Identify/i })).toBeInTheDocument();
  });

  it('displays a clean alert when /tech/snap-id/analyze fails', async () => {
    const techFetch = vi.fn((path) => {
      if (path === '/tech/snap-id') return Promise.resolve({ enabled: true, modes: MODES });
      return Promise.reject(new Error('Hourly Snap-to-ID limit reached (20/hour).'));
    });

    render(<TechSnapId techFetch={techFetch} />);
    fireEvent.click(await screen.findByRole('button', { name: /Identify/i }));

    const fileInput = screen.getByLabelText('Choose photo to identify');
    fireEvent.change(fileInput, { target: { files: [new File(['img'], 'bug.jpg', { type: 'image/jpeg' })] } });

    expect(await screen.findByRole('alert')).toHaveTextContent('Hourly Snap-to-ID limit reached');
  });

  it('ignores a late analyze response after the panel is closed mid-request', async () => {
    let resolveAnalyze;
    const techFetch = vi.fn((path) => {
      if (path === '/tech/snap-id') return Promise.resolve({ enabled: true, modes: MODES });
      return new Promise((resolve) => {
        resolveAnalyze = resolve;
      });
    });

    render(<TechSnapId techFetch={techFetch} />);
    fireEvent.click(await screen.findByRole('button', { name: /Identify/i }));

    const fileInput = screen.getByLabelText('Choose photo to identify');
    fireEvent.change(fileInput, { target: { files: [new File(['img'], 'bug.jpg', { type: 'image/jpeg' })] } });

    await waitFor(() => expect(techFetch).toHaveBeenCalledWith('/tech/snap-id/analyze', expect.any(Object)));

    // Close panel while request is still in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Close photo identifier' }));
    expect(screen.getByRole('button', { name: /Identify/i })).toBeInTheDocument();

    // Resolve stale request after close; reopening must show a fresh picker, not the stale result.
    resolveAnalyze({ ok: true, result: SAMPLE_RESULT });
    await Promise.resolve();
    await Promise.resolve();

    fireEvent.click(screen.getByRole('button', { name: /Identify/i }));
    expect(screen.getByRole('button', { name: /Take or Choose Photo/i })).toBeInTheDocument();
    expect(screen.queryByText('Ghost Ants')).not.toBeInTheDocument();
  });

  it('sends selected serviceType and grassType when Check Jug mode is active', async () => {
    const jugModes = [...MODES, { id: 'epa_jug', label: 'Check Jug' }];
    const capturedBodies = [];
    const techFetch = vi.fn((path, opts) => {
      if (path === '/tech/snap-id') return Promise.resolve({ enabled: true, modes: jugModes });
      if (path === '/tech/snap-id/analyze') {
        capturedBodies.push(JSON.parse(opts.body));
        return Promise.resolve({ ok: true, result: { ...SAMPLE_RESULT, mode: 'epa_jug', category: 'label', name: 'LESCO Manicure 6FL' } });
      }
      return Promise.reject(new Error(`Unexpected path ${path}`));
    });

    render(<TechSnapId techFetch={techFetch} />);
    fireEvent.click(await screen.findByRole('button', { name: /Identify/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Check Jug' }));
    fireEvent.change(screen.getByLabelText('Service type for jug check'), { target: { value: 'lawn' } });
    fireEvent.change(screen.getByLabelText('Grass type for jug check'), { target: { value: 'st_augustine' } });
    fireEvent.change(screen.getByLabelText('Choose photo to identify'), {
      target: { files: [new File(['img'], 'jug.jpg', { type: 'image/jpeg' })] },
    });

    expect(await screen.findByText('LESCO Manicure 6FL')).toBeInTheDocument();
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]).toMatchObject({ mode: 'epa_jug', serviceType: 'lawn', grassType: 'st_augustine' });
  });

  it.each([
    ['the owner, on a pest', true, 'pest', true],
    ['the owner, on a gate code', true, 'gate_code', false],
    ['anyone else', false, 'pest', false],
  ])('offers "Save as example" to %s: %s', async (_who, canSaveExample, category, offered) => {
    const techFetch = vi.fn((path) => Promise.resolve(path === '/tech/snap-id' ? { enabled: true, modes: MODES, canSaveExample } : { result: { ...SAMPLE_RESULT, category } }));
    render(<TechSnapId techFetch={techFetch} />);
    fireEvent.click(await screen.findByRole('button', { name: /Identify/i }));
    fireEvent.change(screen.getByLabelText('Choose photo to identify'), { target: { files: [new File(['img'], 'bug.jpg', { type: 'image/jpeg' })] } });
    await screen.findByText('Ghost Ants');
    expect(screen.queryAllByRole('button', { name: 'Save as example' })).toHaveLength(offered ? 1 : 0);
    if (!offered) return;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ subjects: [{ value: 'ghost-ant', label: 'Ghost Ant', group: 'Ants' }], suggested: 'ghost-ant' }) })));
    fireEvent.click(screen.getByRole('button', { name: 'Save as example' }));
    expect(await screen.findByLabelText(/What the photo shows/)).toHaveValue('ghost-ant');
    expect(screen.getByRole('button', { name: 'Save photo' })).toBeDisabled();
  });
});
