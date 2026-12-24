// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CommercialPartnerSection from './CommercialPartnerSection';
import InspectorReportPage from '../../../pages/InspectorReportPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_COMMERCIAL = {
  enabled: true,
  mode: 'read_only_capa',
  interactiveCapable: false,
  auditHeader: {
    businessName: 'Bayside Bistro & Waterfront Hospitality Group LLC',
    facilityAddress: '1840 Main St, Sarasota, FL 34236',
    serviceDate: '2026-11-29',
    serviceTypeLabel: 'Commercial Pest Control',
    fdacsLicense: 'JB351547',
    applicatorName: 'Adam',
    applicatorFdacsId: 'JE44219',
    statusLabel: 'Follow-Up Items Noted',
  },
  businessAdvisory: 'Keep staff and guests clear of treated areas until sprays have dried.',
  epaSdsPacket: [
    {
      key: 'p1',
      name: 'Demand CS',
      activeIngredient: 'Lambda-cyhalothrin',
      epaReg: '100-1066',
      signalWord: 'Caution',
      labelUrl: 'https://labels.example.com/demand-cs.pdf',
      sdsUrl: 'https://sds.example.com/demand-cs.pdf',
      applicationArea: 'Kitchen perimeter',
    },
  ],
  capa: {
    readOnly: true,
    summary: {
      total: 2,
      cleared: 1,
      open: 1,
      scorePct: 50,
      statusLabel: '1 open item for facility follow-up',
    },
    items: [
      {
        id: 'c1',
        category: 'sanitation',
        title: 'Prep sink drain foam clean',
        detail: 'No drain fly activity observed.',
        status: 'verified_cleared',
        statusLabel: 'Verified Clear',
        readOnly: true,
      },
      {
        id: 'c2',
        category: 'structural',
        title: 'Loading dock door sweep gap (1/4 in)',
        detail: 'Recommend installing replacement brush sweep.',
        status: 'open',
        statusLabel: 'Open — Waves Verifies Next Visit',
        readOnly: true,
      },
    ],
  },
  facilityStations: {
    program: 'rodent',
    total: 2,
    exceptionCount: 1,
    summaryLine: '1 facility station flagged first out of 2 monitored',
    stations: [
      {
        id: 's7',
        code: 'S-07',
        label: 'Dumpster Pad',
        status: 'activity',
        statusLabel: 'Activity Logged',
        notes: 'Light bait feeding logged; fresh block placed.',
      },
      {
        id: 's4',
        code: 'S-04',
        label: 'Loading Dock West',
        status: 'ok',
        statusLabel: 'Clear',
        notes: 'Intact and clear.',
      },
    ],
  },
  inspectorShare: {
    canCreateLink: true,
  },
};

describe('Phase 3 Commercial Partner Mode UI', () => {
  it('enforces >=14px floor, 44px touch targets, reduced-motion, and print rules in commercialV2.css', () => {
    const css = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/report/commercialV2/commercialV2.css'),
      'utf8',
    );
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('@media print');
    expect(css).toContain('min-height: 44px');
    expect(css).not.toMatch(/font-size:\s*(?:\d|1[0-3])px/);
  });

  it('renders audit header, EPA/SDS toggle, read-only CAPA list, and interactive exceptions-first facility stations', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ inspectorPath: `/report/inspector/${'b'.repeat(64)}` }),
    });

    const { container } = render(
      <CommercialPartnerSection
        commercialPartner={SAMPLE_COMMERCIAL}
        token="0123456789abcdef0123456789abcdef"
        live
      />,
    );

    expect(screen.getByText('Bayside Bistro & Waterfront Hospitality Group LLC')).toBeInTheDocument();
    expect(screen.getByText(/FDACS Lic #JB351547/)).toBeInTheDocument();
    const ringSvg = container.querySelector('svg[role="img"]');
    expect(ringSvg).toHaveClass('cp-live');
    expect(Number(ringSvg.querySelector('text').getAttribute('font-size'))).toBeGreaterThanOrEqual(14);

    // EPA/SDS packet toggles open on click
    expect(screen.queryByText('EPA Labels & Safety Data Sheets (SDS)')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Open EPA & SDS Packet/i }));
    expect(screen.getByText('EPA Labels & Safety Data Sheets (SDS)')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /EPA Label/i })).toHaveAttribute('href', 'https://labels.example.com/demand-cs.pdf');
    expect(screen.getByRole('link', { name: /SDS Sheet/i })).toHaveAttribute('href', 'https://sds.example.com/demand-cs.pdf');

    // CAPA is strictly read-only (no Mark Fixed buttons)
    expect(screen.queryByRole('button', { name: /Mark Fixed/i })).not.toBeInTheDocument();
    expect(screen.getByText('Loading dock door sweep gap (1/4 in)')).toBeInTheDocument();

    // Facility stations switch interactively
    expect(screen.getByText(/Light bait feeding logged/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'S-04 · Clear' }));
    expect(screen.getByText(/Intact and clear\./)).toBeInTheDocument();

    // Copy Read-Only Inspector Link mints and copies link
    fireEvent.click(screen.getByRole('button', { name: /Copy Read-Only Inspector Link/i }));
    await waitFor(() => expect(screen.getByText(/Read-Only Inspector Link Copied/i)).toBeInTheDocument());
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining(`/report/inspector/${'b'.repeat(64)}`));
  });

  it('renders InspectorReportPage in strictly read-only mode with EPA/SDS packet open', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        inspectorMode: true,
        readOnly: true,
        auditHeader: SAMPLE_COMMERCIAL.auditHeader,
        businessAdvisory: SAMPLE_COMMERCIAL.businessAdvisory,
        epaSdsPacket: SAMPLE_COMMERCIAL.epaSdsPacket,
        capa: SAMPLE_COMMERCIAL.capa,
        facilityStations: SAMPLE_COMMERCIAL.facilityStations,
        visitSummary: 'Serviced perimeter and verified kitchen bait stations.',
      }),
    });

    render(
      <MemoryRouter initialEntries={[`/report/inspector/${'a'.repeat(64)}`]}>
        <Routes>
          <Route path="/report/inspector/:token" element={<InspectorReportPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Read-Only Health Inspector View')).toBeInTheDocument());
    expect(document.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe('noindex, nofollow');
    expect(screen.getByText('Service Date')).toBeInTheDocument();
    expect(screen.getByText('Nov 29, 2026')).toBeInTheDocument();
    expect(screen.getByText('EPA Labels & Safety Data Sheets (SDS)')).toBeInTheDocument();
    expect(screen.getByText('Serviced perimeter and verified kitchen bait stations.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Copy Read-Only Inspector Link/i })).not.toBeInTheDocument();
  });

  it('shows not-found card when inspector token returns 404', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Report not found' }),
    });

    render(
      <MemoryRouter initialEntries={[`/report/inspector/${'c'.repeat(64)}`]}>
        <Routes>
          <Route path="/report/inspector/:token" element={<InspectorReportPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Inspector link not available')).toBeInTheDocument());
  });

  it('preserves visit-scoped trap setup semantics in facility station map', () => {
    const trappingSetupCommercial = {
      ...SAMPLE_COMMERCIAL,
      facilityStations: {
        program: 'trapping',
        initialSetup: true,
        total: 1,
        exceptionCount: 0,
        summaryLine: '1 trap placed this visit',
        stations: [
          { id: 't1', code: 'S-01', label: 'Prep Corner', status: 'setup', statusLabel: 'Set This Visit', notes: null },
        ],
      },
    };
    const trapStationMap = {
      available: true,
      program: 'trapping',
      initialSetup: true,
      summary: { total: 1, checked: 1, activity: 0 },
      stations: [
        { id: 't1', number: 1, label: 'Prep Corner', status: 'ok', cx: 0.4, cy: 0.5 },
      ],
      image: { url: '/api/reports/test/map.svg', width: 640, height: 340 },
    };

    render(
      <CommercialPartnerSection
        commercialPartner={trappingSetupCommercial}
        stationMap={trapStationMap}
        live
      />,
    );

    expect(screen.getByText('1 trap placed this visit')).toBeInTheDocument();
    expect(screen.getByText(/Numbered pins show where the traps went out on this visit/)).toBeInTheDocument();
    expect(screen.getAllByText(/Set this visit/i).length).toBeGreaterThanOrEqual(1);
  });

  it('says a bait station put in on this visit was installed, and only a trap was a trap', () => {
    for (const [program, note] of [['termite', /Bait station installed during this visit/], ['rodent', /Bait station installed during this visit/], ['trapping', /Trap placed during this visit/]]) {
      const facilityStations = { program, initialSetup: true, total: 1, exceptionCount: 0, summaryLine: '', stations: [{ id: 's1', code: 'S-01', label: null, status: 'setup', statusLabel: 'Set This Visit', notes: null }] };
      render(<CommercialPartnerSection commercialPartner={{ ...SAMPLE_COMMERCIAL, facilityStations }} live />);
      expect(screen.getByText(note)).toBeInTheDocument();
      cleanup();
    }
  });

  it('uses factual program-specific activity wording instead of claiming unrecorded bait replacement', () => {
    const trappingActivityCommercial = {
      ...SAMPLE_COMMERCIAL,
      facilityStations: {
        program: 'trapping',
        total: 1,
        exceptionCount: 1,
        summaryLine: '1 facility station flagged first out of 1 on site',
        stations: [
          { id: 't2', code: 'S-02', label: 'Back Hall', status: 'activity', statusLabel: 'Activity Logged', notes: null },
        ],
      },
    };
    render(<CommercialPartnerSection commercialPartner={trappingActivityCommercial} live />);
    expect(screen.getByText(/Activity \(capture\) logged at this station during this visit\./)).toBeInTheDocument();
    expect(screen.queryByText(/bait checked and refreshed/i)).not.toBeInTheDocument();
  });

  it('lets signed-in commercial managers mark open CAPA items fixed, syncs header readiness without inflating cleared count, and supports undo', async () => {
    localStorage.setItem('waves_token', 'mgr-jwt-123');
    const interactiveCommercial = {
      ...SAMPLE_COMMERCIAL,
      mode: 'interactive_capa',
      interactiveCapable: true,
      capa: {
        readOnly: false,
        canManage: true,
        viewerDefaults: { managerName: 'Maria Lopez', managerRole: 'General Manager' },
        summary: {
          total: 2,
          cleared: 1,
          managerMarkedFixed: 0,
          open: 1,
          scorePct: 50,
          statusLabel: '1 open item for facility follow-up',
        },
        items: [
          { ...SAMPLE_COMMERCIAL.capa.items[0], readOnly: true },
          { ...SAMPLE_COMMERCIAL.capa.items[1], readOnly: false },
        ],
      },
    };

    const markedCapaResponse = {
      ...interactiveCommercial.capa,
      summary: {
        total: 2,
        cleared: 1,
        managerMarkedFixed: 1,
        open: 0,
        scorePct: 50,
        statusLabel: '1 item marked fixed — pending Waves verification',
      },
      items: [
        interactiveCommercial.capa.items[0],
        {
          ...interactiveCommercial.capa.items[1],
          status: 'manager_marked_fixed',
          statusLabel: 'Marked Fixed — Pending Waves Verification',
          managerName: 'Maria Lopez',
          managerRole: 'General Manager',
          managerMarkedAt: '2026-12-03T15:00:00Z',
        },
      ],
    };

    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ capa: markedCapaResponse }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ capa: interactiveCommercial.capa }) });

    render(
      <CommercialPartnerSection
        commercialPartner={interactiveCommercial}
        token="0123456789abcdef0123456789abcdef"
        live
      />,
    );

    // Only open item has Mark Fixed; verified_cleared item stays locked
    const markButtons = screen.getAllByRole('button', { name: /Mark Fixed/i });
    expect(markButtons).toHaveLength(1);

    fireEvent.click(markButtons[0]);
    const nameInput = screen.getByLabelText('Your name');
    const roleInput = screen.getByLabelText('Your role');
    expect(nameInput).toHaveValue('Maria Lopez');
    expect(roleInput).toHaveValue('General Manager');

    fireEvent.click(screen.getByRole('button', { name: /Confirm Fixed/i }));
    await waitFor(() => expect(screen.getByText(/Marked fixed by Maria Lopez \(General Manager\)/)).toBeInTheDocument());

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/reports/0123456789abcdef0123456789abcdef/capa',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer mgr-jwt-123' }),
        body: JSON.stringify({
          itemId: 'c2',
          action: 'mark_fixed',
          managerName: 'Maria Lopez',
          managerRole: 'General Manager',
        }),
      }),
    );

    // Header reflects pending verification and ring stays 1/2 (never inflated)
    expect(screen.getByText('Pending Waves Verification')).toBeInTheDocument();
    expect(screen.getByText('1 item marked fixed — pending Waves verification')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Audit readiness: 1/2' })).toBeInTheDocument();

    // Undo reverts back to open and restores Follow-Up Items Noted
    fireEvent.click(screen.getByRole('button', { name: /Undo/i }));
    await waitFor(() => expect(screen.getByText('Follow-Up Items Noted')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Mark Fixed/i })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/reports/0123456789abcdef0123456789abcdef/capa',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ itemId: 'c2', action: 'undo', expectedMarkedAt: '2026-12-03T15:00:00Z' }),
      }),
    );
    localStorage.removeItem('waves_token');
  });

  it('shows manager attribution read-only on inspector view with zero Mark Fixed or Undo buttons and displays server errors safely', async () => {
    const markedPayload = {
      ...SAMPLE_COMMERCIAL,
      capa: {
        readOnly: false,
        canManage: true,
        viewerDefaults: { managerName: 'Maria Lopez', managerRole: 'General Manager' },
        summary: { total: 2, cleared: 1, managerMarkedFixed: 1, open: 0, scorePct: 50, statusLabel: '1 item marked fixed — pending Waves verification' },
        items: [
          SAMPLE_COMMERCIAL.capa.items[0],
          {
            ...SAMPLE_COMMERCIAL.capa.items[1],
            status: 'manager_marked_fixed',
            statusLabel: 'Marked Fixed — Pending Waves Verification',
            managerName: 'Maria Lopez',
            managerRole: 'General Manager',
            // Dec 4 02:30 UTC is Dec 3 9:30 PM EST — verifies America/New_York formatting
            managerMarkedAt: '2026-12-04T02:30:00Z',
            readOnly: false,
          },
        ],
      },
    };
    render(<CommercialPartnerSection commercialPartner={markedPayload} token="0123456789abcdef0123456789abcdef" inspectorMode live />);
    expect(screen.getByText(/Marked fixed by Maria Lopez \(General Manager\) · Dec 3, 2026/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Mark Fixed/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Undo/i })).not.toBeInTheDocument();

    cleanup();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: 'Already verified clear by Waves.' }),
    });
    render(
      <CommercialPartnerSection
        commercialPartner={{
          ...SAMPLE_COMMERCIAL,
          capa: {
            ...SAMPLE_COMMERCIAL.capa,
            readOnly: false,
            canManage: true,
            viewerDefaults: { managerName: 'Maria Lopez', managerRole: 'GM' },
            items: [{ ...SAMPLE_COMMERCIAL.capa.items[1], readOnly: false }],
          },
        }}
        token="0123456789abcdef0123456789abcdef"
        live
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Mark Fixed/i }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm Fixed/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Already verified clear by Waves.'));
  });

  it('joins an in-flight customer token refresh without re-adopting credentials on TOKEN_EXPIRED retry', async () => {
    const { default: api } = await import('../../../utils/api');
    localStorage.setItem('waves_token', 'expired-tok');
    localStorage.setItem('waves_refresh_token', 'ref-tok');
    api.token = 'expired-tok';
    api.refreshToken = 'ref-tok';
    api.refreshPromise = Promise.resolve('refreshed');
    const adoptSpy = vi.spyOn(api, 'adoptTokens');
    const refreshSpy = vi.spyOn(api, 'attemptRefresh').mockImplementation(async () => {
      api.token = 'fresh-tok';
      return 'refreshed';
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: 'Token expired', code: 'TOKEN_EXPIRED' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          capa: {
            ...SAMPLE_COMMERCIAL.capa,
            readOnly: false,
            canManage: true,
            items: [{ ...SAMPLE_COMMERCIAL.capa.items[1], status: 'manager_marked_fixed', managerName: 'Maria Lopez', managerRole: 'GM', managerMarkedAt: '2026-12-03T15:00:00Z', readOnly: false }],
          },
        }),
      });
    try {
      render(
        <CommercialPartnerSection
          commercialPartner={{
            ...SAMPLE_COMMERCIAL,
            capa: {
              ...SAMPLE_COMMERCIAL.capa,
              readOnly: false,
              canManage: true,
              viewerDefaults: { managerName: 'Maria Lopez', managerRole: 'GM' },
              items: [{ ...SAMPLE_COMMERCIAL.capa.items[1], readOnly: false }],
            },
          }}
          token="0123456789abcdef0123456789abcdef"
          live
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: /Mark Fixed/i }));
      fireEvent.click(screen.getByRole('button', { name: /Confirm Fixed/i }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(adoptSpy).not.toHaveBeenCalled();
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        '/api/reports/0123456789abcdef0123456789abcdef/capa',
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer fresh-tok' }) }),
      );
    } finally {
      api.refreshPromise = null;
      localStorage.removeItem('waves_token');
      localStorage.removeItem('waves_refresh_token');
    }
  });
});
