// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LawnReportViewPage from './LawnReportViewPage';

function renderAt(token = 'abc123') {
  return render(
    <MemoryRouter initialEntries={[`/lawn-report/${token}`]}>
      <Routes>
        <Route path="/lawn-report/:token" element={<LawnReportViewPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const REPORT = {
  first_name: 'Dana',
  city: 'Venice',
  overall_status: 'Keep an eye on it',
  summary: 'We saw stress along the sunny edge and treated it as suspected insect pressure.',
  primary_finding: 'Chinch bug pressure',
  confidence: 'moderate',
  findings: [{ name: 'Chinch bug pressure', confidence: 'moderate', severity: 'moderate', customer_note: 'Most consistent with suspected insect pressure.' }],
  watering: { customer_sequence: 'Water Wednesday and Saturday only.', restriction_summary: null },
  expectations: { weeds: null, fungus: null, insects: 'The key sign is whether the edge stops expanding.', turf_recovery: 'Thin turf recovers through new growth.' },
  watch_items: ['Watch the sunny edge for spread.'],
  seasonal_context: 'Peak season in SWFL.',
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('LawnReportViewPage', () => {
  it('the template class and the shared header with the first name and city', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report: REPORT }) })));
    const { container } = renderAt();
    expect(await screen.findByRole('heading', { level: 1, name: /Here's what we saw at your Venice lawn/i })).toBeInTheDocument();
    expect(container.querySelector('.lawn-report-page')).toHaveClass('customer-report-template');
    expect([...container.querySelectorAll('.report-header-contact > div')].map(line => line.textContent)).toEqual(['Dana', 'Venice']);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('renders the prospect report from the public payload', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report: REPORT }) })));
    renderAt();
    expect(await screen.findByText(/Here's what we saw at your Venice lawn/i)).toBeInTheDocument();
    expect(screen.getByText(REPORT.summary)).toBeInTheDocument();
    // The server's overall assessment survives the chip removal as text.
    expect(screen.getByText('Overall: Keep an eye on it')).toBeInTheDocument();
    expect(screen.getByText('Chinch bug pressure')).toBeInTheDocument();
    expect(screen.getByText('Water Wednesday and Saturday only.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /get my free lawn plan/i })).toBeInTheDocument();
  });

  it('prints the new-sod line only when the payload carries it', async () => {
    const line = 'New sod can brown in spots while it roots.';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report: { ...REPORT, new_sod: line } }) })));
    renderAt();
    expect(await screen.findByText(line)).toBeInTheDocument();
    cleanup();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report: REPORT }) })));
    renderAt();
    await screen.findByText(REPORT.summary);
    expect(screen.queryByText(/sod/i)).toBeNull();
  });

  it('prints no evidence block or basis line when the payload carries none (evidence gate off)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report: REPORT }) })));
    renderAt();
    await screen.findByText('Chinch bug pressure');
    expect(screen.queryByTestId('finding-evidence')).toBeNull();
    expect(screen.queryByText(/Why we think so/i)).toBeNull();
    expect(screen.queryByText(/Based on/i)).toBeNull();
  });

  it('prints the server evidence under its finding, and the basis line under the section title', async () => {
    const evidence = {
      why: 'Chinch bug damage shows as irregular yellow-to-brown patches in full sun.',
      certainty: 'How sure we are: moderate. The photos fit this pattern.',
      confirm: 'What would settle it: a quick float test at the edge of the patch.',
    };
    const report = {
      ...REPORT,
      basis: 'Based on 4 photos.',
      findings: [
        { ...REPORT.findings[0], evidence },
        { name: 'weed pressure', confidence: 'high', severity: 'mild', customer_note: 'We saw weed pressure.', evidence: { why: 'Weeds are visible in the photos.', certainty: 'How sure we are: high. This is clear in the photos.', confirm: null } },
        { name: 'thinning turf', confidence: 'low', severity: 'mild', customer_note: 'We saw signs consistent with thinning turf.' },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report }) })));
    renderAt();
    expect(await screen.findByText('Based on 4 photos.')).toBeInTheDocument();
    const blocks = screen.getAllByTestId('finding-evidence');
    // The third finding carries no evidence, so it gets no block.
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toHaveTextContent('Why we think so');
    expect(blocks[0]).toHaveTextContent(evidence.why);
    expect(blocks[0]).toHaveTextContent(evidence.certainty);
    expect(blocks[0]).toHaveTextContent(evidence.confirm);
    expect(blocks[1]).toHaveTextContent('Weeds are visible in the photos.');
    expect(blocks[1]).not.toHaveTextContent(/What would settle it/);
  });

  it('still prints the basis line on a report sent with no findings (codex P2 #5598 r2)', async () => {
    const report = { ...REPORT, basis: 'Based on 3 photos.', findings: [] };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report }) })));
    renderAt();
    expect(await screen.findByText('Based on 3 photos.')).toBeInTheDocument();
    expect(screen.queryByText('What we found')).toBeNull();
    // Exactly once: the findings section is absent, so only the summary card prints it.
    expect(screen.getAllByText('Based on 3 photos.')).toHaveLength(1);
  });

  it('shows a friendly not-available state on 404', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({ error: 'Report not found' }) })));
    renderAt();
    expect(await screen.findByText(/can.t find that report/i)).toBeInTheDocument();
  });

  it('keeps a temporary outage distinct from a missing report and retries', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }));
    vi.stubGlobal('fetch', fetchMock);
    renderAt();

    expect(await screen.findByText(/can.t load your report/i)).toBeInTheDocument();
    expect(screen.queryByText(/can.t find that report/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('validates the quote form before submitting', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report: { ...REPORT, first_name: '' } }) })));
    renderAt();
    const btn = await screen.findByRole('button', { name: /get my free lawn plan/i });
    fireEvent.click(btn);
    expect(await screen.findByRole('alert')).toHaveTextContent(/add your name/i);
  });
});

// "Per month" audit 2026-08-01: a tier with a monthly figure but no visit
// count used to fall back to "$45/mo" — a flat monthly framing for a plan
// billed per application. The fallback now names the billing unit instead.
describe('pricing tier fallbacks', () => {
  it('renders per-application pricing when visits are derivable', async () => {
    const report = {
      ...REPORT,
      pricing: { service_label: 'Your lawn program', tiers: [
        { label: 'Standard', monthly: 45, annual: 540, visits: 6, recommended: true },
      ] },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report }) })));
    renderAt();
    expect(await screen.findByText(/\$90\.00/)).toBeInTheDocument();
    expect(screen.getByText(/\/ application/)).toBeInTheDocument();
    expect(screen.queryByText(/\/mo\b/)).not.toBeInTheDocument();
  });

  it('never shows a monthly amount when no per-application figure is derivable', async () => {
    const report = {
      ...REPORT,
      pricing: { service_label: 'Your lawn program', tiers: [
        { label: 'Standard', monthly: 45 },
      ] },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report }) })));
    renderAt();
    expect(await screen.findByText('Priced per application')).toBeInTheDocument();
    expect(screen.queryByText(/\$45/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\/mo\b/)).not.toBeInTheDocument();
  });

  // Codex #3128 r1: legacy snapshots keep their quoted amount — the sanitized
  // per_visit field and a cadence stated in the tier label are both
  // trustworthy sources when the visit count is missing.
  it('uses the sanitized per_visit amount when visits are missing', async () => {
    const report = {
      ...REPORT,
      pricing: { service_label: 'Your lawn program', tiers: [
        { label: 'Standard', monthly: 45, per_visit: 90 },
      ] },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report }) })));
    renderAt();
    expect(await screen.findByText(/\$90\.00/)).toBeInTheDocument();
    expect(screen.getByText(/\/ application/)).toBeInTheDocument();
  });

  it('infers the cadence from the tier label for legacy snapshots', async () => {
    // The pest-identification legacy fixture shape: monthly 39 / annual 468,
    // no visits, cadence only in the label → 468 / 4 = $117.00.
    const report = {
      ...REPORT,
      pricing: { service_label: 'Your program', tiers: [
        { label: 'Quarterly Pest Control', monthly: 39, annual: 468 },
      ] },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report }) })));
    renderAt();
    expect(await screen.findByText(/\$117\.00/)).toBeInTheDocument();
    expect(screen.getByText(/\/ application/)).toBeInTheDocument();
    expect(screen.queryByText(/\$39/)).not.toBeInTheDocument();
  });
});
