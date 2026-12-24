// @vitest-environment jsdom
// Theme gate for /report/project — official compliance documents render as
// the plain navy/beige paper (owner ruling 2026-07-16): WDO inspection
// reports join the pre-construction termite certificate in never mounting
// the glass scene. Every other project type keeps glass.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ProjectReportViewPage from './ProjectReportViewPage';

function payload(projectType, extra = {}) {
  return {
    projectType,
    status: 'sent',
    title: '',
    customerName: 'Test Customer',
    serviceAddress: '123 Test St, Testville, FL 34000',
    technicianName: 'Alex',
    projectDate: '2026-06-28',
    sentAt: '2026-06-28T18:30:00Z',
    fdacsPdfAvailable: false,
    recommendations: null,
    followupDate: null,
    followupFindings: null,
    followupCompletedAt: null,
    upcomingAppointment: null,
    findings: {},
    photos: [],
    ...extra,
  };
}

function renderProjectReport(data) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => data })));
  return render(
    <MemoryRouter initialEntries={['/report/project/test-token-000']}>
      <Routes>
        <Route path="/report/project/:token" element={<ProjectReportViewPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-glass-theme');
});

describe('ProjectReportViewPage theme', () => {
  it('WDO inspection reports render as the paper document (no glass scene, no shared template)', async () => {
    const { container, findAllByText, queryByRole } = renderProjectReport(payload('wdo_inspection'));
    await findAllByText(/wdo inspection/i);
    expect(container.querySelector('.project-report-page')).not.toBeNull();
    expect(document.documentElement).not.toHaveAttribute('data-glass-theme');
    expect(container.querySelector('.project-report-page')).not.toHaveClass('customer-report-template');
    expect(container.querySelector('.report-header')).toBeNull();
    expect(queryByRole('region', { name: 'Share feedback' })).not.toBeInTheDocument();
  });

  it('the pre-construction certificate stays the paper document (no shared template)', async () => {
    const { container, findAllByText, queryByRole } = renderProjectReport(payload('pre_treatment_termite_certificate'));
    await findAllByText(/Certificate of Compliance/i);
    expect(container.querySelector('.project-report-page')).not.toBeNull();
    expect(document.documentElement).not.toHaveAttribute('data-glass-theme');
    expect(container.querySelector('.project-report-page')).not.toHaveClass('customer-report-template');
    expect(container.querySelector('.report-header')).toBeNull();
    expect(queryByRole('region', { name: 'Share feedback' })).not.toBeInTheDocument();
  });

  it('a regular termite treatment report keeps the glass theme and takes the shared template', async () => {
    const { container, findByRole } = renderProjectReport(payload('termite_treatment'));
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-glass-theme');
    });
    // The glass attribute is set before the fetch resolves: wait for the loaded report before reading its classes.
    expect(await findByRole('heading', { level: 3, name: "How did today's visit go?" })).toBeInTheDocument();
    expect(container.querySelector('.project-report-page')).not.toBeNull();
    expect(container.querySelector('.project-report-page')).toHaveClass('customer-report-template');
    expect(container.querySelector('.report-header')).not.toBeNull();
    expect(await findByRole('region', { name: 'Share feedback' }))
      .toHaveAttribute('data-section', 'review-request-project');
  });

  it('a regular report takes the template class and the shared header with the project title and recorded address', async () => {
    const { container, findByRole } = renderProjectReport(payload('termite_treatment', {
      title: 'Perimeter treatment',
      customerEmail: 'TEST@EXAMPLE.COM',
      customerPhone: '9415551212',
      customerAddress: '123 Test St, Testville, FL 34000',
    }));
    await findByRole('heading', { level: 1, name: "Hi Test, here's your termite treatment report!" });
    expect(container.querySelector('.project-report-page')).toHaveClass('customer-report-template');
    expect(container.querySelector('.report-template-stack')).not.toBeNull();
    const header = container.querySelector('.report-header');
    expect(header).not.toBeNull();
    expect(header).toHaveTextContent('Project report · Perimeter treatment');
    expect(header).toHaveTextContent('Test Customer');
    expect(header).toHaveTextContent('test@example.com');
    expect(header).toHaveTextContent('(941) 555-1212');
    expect(header).toHaveTextContent('123 Test St, Testville, FL 34000');
  });
});

describe('ProjectReportViewPage greeting', () => {
  it('greets a blank-first-name customer "Hi there", not their surname', async () => {
    const { findByRole } = renderProjectReport(payload('termite_treatment', { customerName: 'Example', customerFirstName: null }));
    const heading = await findByRole('heading', { level: 1 });
    expect(heading.textContent).toMatch(/^Hi there,/);
    expect(heading.textContent).not.toContain('Example');
  });

  it('greets by the customer\'s own first name', async () => {
    const { findByRole } = renderProjectReport(payload('termite_treatment', { customerName: 'Sample Example', customerFirstName: 'Sample' }));
    expect((await findByRole('heading', { level: 1 })).textContent).toMatch(/^Hi Sample,/);
  });
});

describe('ProjectReportViewPage action bar — same four boxes on every report (owner rule 2026-07-16)', () => {
  it('shows Download / Share / Print / Portal Login even with no filed PDF (print-dialog fallback)', async () => {
    const { findByRole, getByRole } = renderProjectReport(payload('wdo_inspection', { fdacsPdfAvailable: false }));
    const download = await findByRole('button', { name: /download pdf/i });
    expect(download).toBeInTheDocument();
    expect(getByRole('button', { name: /share/i })).toBeInTheDocument();
    expect(getByRole('button', { name: /print/i })).toBeInTheDocument();
    expect(getByRole('link', { name: /portal login/i })).toBeInTheDocument();
  });

  it('a filed WDO report downloads the real FDACS PDF with ?download=1 and renders no duplicate View FDACS button', async () => {
    const { findByRole, queryByRole } = renderProjectReport(payload('wdo_inspection', { fdacsPdfAvailable: true }));
    const download = await findByRole('link', { name: /download pdf/i });
    expect(download).toHaveAttribute('href', expect.stringContaining('/fdacs-pdf?download=1'));
    expect(queryByRole('link', { name: /view fdacs-13645/i })).toBeNull();
  });

  it('a WDO report without a filed PDF never links to the blank FDACS template', async () => {
    const { findByText, container } = renderProjectReport(payload('wdo_inspection', { fdacsPdfAvailable: false }));
    await findByText(/No signed FDACS-13645 PDF copy is attached/i);
    expect(container.querySelector('a[href*="fdacs-13645-wdo-inspection-report.pdf"]')).toBeNull();
  });

  it('official WDO reports suppress BookingCta, always keep Section 2 findings visible, and preserve photo caption casing', async () => {
    const aiNarrative = [
      'WHAT WE INSPECTED',
      'Full interior and exterior WDO inspection.',
      'WHAT WE FOUND',
      'Live subterranean termites in garage framing.',
      'WHAT WE RECOMMEND',
      'Schedule a full perimeter termite treatment promptly.',
    ].join('\n');
    const { findByText, queryByRole } = renderProjectReport(payload('wdo_inspection', {
      fdacsPdfAvailable: true,
      recommendations: aiNarrative,
      findings: {
        wdo_finding: 'Visible evidence of WDO observed',
        live_wdo: 'Subterranean termites on east garage wall',
        treated_at_inspection: 'No',
        pesticide_used: 'Stale pesticide name',
      },
      photos: [
        { id: 'ph-1', visit: 'primary', url: 'https://example.invalid/1.jpg', caption: 'Termidor SC notice near garage', category: 'notice' },
      ],
    }));
    // Section 2 findings remain visible even with AI section headings + filed PDF.
    expect(await findByText('Subterranean termites on east garage wall')).toBeInTheDocument();
    // Stale Section 4 treatment fields stay hidden when treated_at_inspection is No.
    expect(document.body.textContent).not.toContain('Stale pesticide name');
    // Official WDO report never injects a "Book an appointment" sales button.
    expect(queryByRole('link', { name: /book an appointment/i })).toBeNull();
    // Typed caption keeps exact capitalization (no CSS textTransform: capitalize).
    const captionEl = await findByText('Termidor SC notice near garage');
    expect(captionEl.style.textTransform).toBe('');
  });

  it('non-paper termite treatment reports still render the BookingCta when treatment is recommended', async () => {
    const { findByRole } = renderProjectReport(payload('termite_treatment', {
      recommendations: 'Recommend follow-up termite treatment in 30 days.',
    }));
    expect(await findByRole('link', { name: /book an appointment/i })).toBeInTheDocument();
  });
});

describe('ProjectReportViewPage Poison Control (owner 2026-09-26)', () => {
  it.each(['termite_treatment', 'flea', 'rodent_bait_station'])(
    'a %s report the server marks poisonControl carries the tappable Poison Control line',
    async (projectType) => {
      const { findByTestId } = renderProjectReport(payload(projectType, { poisonControl: true }));
      const card = await findByTestId('project-poison-control');
      const link = card.querySelector('a[href="tel:+18002221222"]');
      expect(link).not.toBeNull();
      expect(link.textContent).toBe('1-800-222-1222');
      // project findings list no products, so the line never points at one
      expect(card.textContent).not.toMatch(/names each product/);
    },
  );

  it.each([
    ['flea', { poisonControl: false }],
    ['termite_treatment', {}],
    ['wdo_inspection', {}],
    ['pre_treatment_termite_certificate', {}],
  ])('a %s report without the server verdict carries no Poison Control line', async (projectType, extra) => {
    const { findAllByText, container } = renderProjectReport(payload(projectType, extra));
    await findAllByText(/this report is provided for your records|certificate of compliance/i);
    expect(container.querySelector('[data-testid="project-poison-control"]')).toBeNull();
    expect(container.querySelector('a[href="tel:+18002221222"]')).toBeNull();
  });

  it('names the tech who performed the visit, not the project creator, beside the FDACS ID', async () => {
    const { findByTestId } = renderProjectReport(payload('flea', {
      poisonControl: true,
      technicianName: 'Office Admin',
      applicatorName: 'Alex',
      applicatorFdacsId: 'JE000001',
    }));
    expect((await findByTestId('project-applicator-id')).textContent).toBe('Applicator: Alex · FDACS ID card #JE000001');
  });

  it('prints no applicator line when the server withholds the number', async () => {
    const { findByTestId, container } = renderProjectReport(payload('flea', { poisonControl: true, applicatorFdacsId: null }));
    await findByTestId('project-poison-control');
    expect(container.querySelector('[data-testid="project-applicator-id"]')).toBeNull();
  });

  // Owner ask 2026-09-28: every report links to the public Products & Safety
  // page from its closing strip, treatment evidence or not.
  it.each([true, false])('links to the public Products & Safety page (poisonControl %s)', async (poisonControl) => {
    const { findByRole } = renderProjectReport(payload('flea', { poisonControl }));
    const link = await findByRole('link', { name: /see every product we use and our safety protocol/i });
    expect(link.closest('[data-testid="project-report-closing"]')).not.toBeNull();
    expect(link).toHaveAttribute('href', 'https://www.wavespestcontrol.com/products-and-safety/#safety-protocol');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });
});

describe('ProjectReportViewPage pre-treat sticker', () => {
  const findings = {
    treatment_address: '100 Sample Way, Testville, FL 34000',
    lot_block: 'Lot 3',
    permit_number: 'TEST-PERMIT-1',
    treatment_date: '2026-06-28',
    product_name: 'Termidor SC',
    active_ingredient: 'Fipronil',
    epa_registration: '7969-210',
    square_footage: '2450',
    gallons_applied: '392',
    concentration_pct: '0.06',
    applicator_name: 'Alex Tester',
    applicator_fdacs_id: 'JE000000',
  };

  it('the notice fills the label blanks; slab-day final exterior line stays empty', async () => {
    const { findByTestId, getByText, queryByText } = renderProjectReport(
      payload('pre_treatment_termite_certificate', { findings }),
    );
    const sticker = await findByTestId('termite-notice-sticker');
    expect(sticker).toHaveTextContent('Notice of Termite Protection');
    expect(sticker).toHaveTextContent('06/28/2026');
    expect(sticker).toHaveTextContent('Termidor SC / Fipronil');
    expect(sticker).toHaveTextContent('2,450 sq ft');
    expect(sticker).toHaveTextContent('392 gal');
    expect(sticker).toHaveTextContent('0.06%');
    expect(sticker).not.toHaveTextContent('Date of WDO Inspection');
    // The details block keeps what the label has no blank for.
    expect(getByText('Treatment Record Details')).toBeInTheDocument();
    expect(getByText(/EPA Reg\. 7969-210/)).toBeInTheDocument();
    expect(queryByText('Pre-Construction Termite Protection')).not.toBeInTheDocument();
    // No final exterior visit recorded: no details line, and the label's date blank stays empty.
    expect(queryByText('Final exterior treatment')).not.toBeInTheDocument();
  });

  it('a certificate with every field blank still renders the notice and the details block', async () => {
    const { findByTestId, getByText, queryByText } = renderProjectReport(
      payload('pre_treatment_termite_certificate', { findings: {} }),
    );
    const sticker = await findByTestId('termite-notice-sticker');
    expect(sticker).toHaveTextContent('Notice of Termite Protection');
    expect(sticker).toHaveTextContent('Date of Final Ext. Treatment');
    expect(sticker).not.toHaveTextContent('Activate your termite warranty');
    expect(getByText('Treatment Record Details')).toBeInTheDocument();
    expect(queryByText('Final exterior treatment')).not.toBeInTheDocument();
    expect(queryByText(/Activate Your Termite Warranty/i)).not.toBeInTheDocument();
  });

  it('a recorded final exterior visit prints on its own line', async () => {
    const { findByTestId } = renderProjectReport(payload('pre_treatment_termite_certificate', {
      findings: {
        ...findings,
        final_exterior_date: '2026-09-14',
        final_exterior_product: 'Termidor SC',
        final_exterior_active_ingredient: 'Fipronil',
      },
    }));
    const sticker = await findByTestId('termite-notice-sticker');
    expect(sticker).toHaveTextContent('09/14/2026');
  });

  it('the notice carries its WV-001 form stamp and the retreatment-contract clause', async () => {
    const { findByTestId } = renderProjectReport(payload('pre_treatment_termite_certificate', {
      findings: { ...findings, warranty_type: 'Renewable 5-year retreatment bond' },
    }));
    const sticker = await findByTestId('termite-notice-sticker');
    expect(sticker).toHaveTextContent('WV-001');
    expect(sticker).toHaveTextContent('placed under a retreatment contract');
    expect(sticker).toHaveTextContent('Activate your termite warranty');
  });

  it('the builder 1-year renewable to year 5 (Rule 5E-14.105(3)) states the renewable contract', async () => {
    const { findByTestId } = renderProjectReport(payload('pre_treatment_termite_certificate', {
      findings: { ...findings, warranty_type: 'Builder 1-year, renewable yearly to year 5' },
    }));
    const sticker = await findByTestId('termite-notice-sticker');
    expect(sticker).toHaveTextContent('placed under a retreatment contract renewable by payment of an annual fee');
    expect(sticker).toHaveTextContent('Activate your termite warranty');
  });

  it('a legacy builder 1-year warranty keeps the call to action but makes no renewable-contract claim', async () => {
    const { findByTestId } = renderProjectReport(payload('pre_treatment_termite_certificate', {
      findings: { ...findings, warranty_type: 'Builder 1-year' },
    }));
    const sticker = await findByTestId('termite-notice-sticker');
    expect(sticker).not.toHaveTextContent('retreatment contract');
    expect(sticker).toHaveTextContent('Activate your termite warranty');
  });

  it('a blank warranty is missing data, not "no contract": no no-contract sentence, no warranty call to action', async () => {
    const { findByTestId } = renderProjectReport(payload('pre_treatment_termite_certificate', {
      findings: { ...findings, warranty_type: '' },
    }));
    const sticker = await findByTestId('termite-notice-sticker');
    expect(sticker).not.toHaveTextContent('No retreatment contract covers this treatment');
    expect(sticker).not.toHaveTextContent('wavespestcontrol.com/register');
  });

  it.each([['2027-12-24', '12/24/2027'], ['June 2027', 'June 2027']])('prints a renewal of %s as %s', async (renewal_due, printed) => {
    const { findByTestId } = renderProjectReport(payload('pre_treatment_termite_certificate', {
      findings: { ...findings, renewal_due },
    }));
    expect(await findByTestId('termite-notice-sticker')).toHaveTextContent(printed);
  });

  it('"No warranty" drops the contract clause and the warranty call to action', async () => {
    const { findByTestId } = renderProjectReport(payload('pre_treatment_termite_certificate', {
      findings: { ...findings, warranty_type: 'No warranty' },
    }));
    const sticker = await findByTestId('termite-notice-sticker');
    expect(sticker).not.toHaveTextContent('placed under a retreatment contract');
    expect(sticker).not.toHaveTextContent('Activate your termite warranty');
    expect(sticker).not.toHaveTextContent('wavespestcontrol.com/register');
    // FBC 105.11: every notice names reinspection and contract renewal; with no
    // warranty it recommends a contract rather than naming one.
    expect(sticker).toHaveTextContent('No retreatment contract covers this treatment');
    expect(sticker).not.toHaveTextContent('renewal of the treatment contract are needed');
    expect(sticker).toHaveTextContent('Posted per FL Building Code 105.11');
  });

  it('an addition to an existing building reads like "No warranty" (Rule 5E-14.105(3)(d))', async () => {
    const { findByTestId } = renderProjectReport(payload('pre_treatment_termite_certificate', {
      findings: { ...findings, warranty_type: 'Addition to an existing building (no warranty required)' },
    }));
    const sticker = await findByTestId('termite-notice-sticker');
    expect(sticker).not.toHaveTextContent('placed under a retreatment contract');
    expect(sticker).not.toHaveTextContent('Activate your termite warranty');
    expect(sticker).not.toHaveTextContent('wavespestcontrol.com/register');
    expect(sticker).toHaveTextContent('No retreatment contract covers this treatment');
  });

  it('prints the Bora-Care record, and a later Bora-Care application scopes the signature', async () => {
    const borate = {
      ...findings,
      applicator_attestation: 'I am the licensed Florida applicator who performed the treatment described above.',
      framing_inspection_date: '2026-06-20',
      wood_base_plate_pct: '85',
      borate_treatment_date: '2026-07-15',
    };
    const { findByText, getByText } = renderProjectReport(payload('pre_treatment_termite_certificate', { findings: borate }));
    expect(await findByText('Final framing inspection 06/20/2026 · Wood base plates 85% of all base plates · Bora-Care applied 07/15/2026')).toBeInTheDocument();
    expect(getByText('This signature covers the initial treatment only. The Bora-Care application is recorded separately above.')).toBeInTheDocument();
  });

  it('a Bora-Care share the server would refuse never prints', async () => {
    const { findByText, queryByText } = renderProjectReport(payload('pre_treatment_termite_certificate', {
      findings: { ...findings, framing_inspection_date: '2026-06-20', wood_base_plate_pct: '120' },
    }));
    expect(await findByText('Final framing inspection 06/20/2026')).toBeInTheDocument();
    expect(queryByText(/120/)).not.toBeInTheDocument();
  });

  it('a later exterior visit gets its own record line and the signature is scoped to the initial treatment', async () => {
    const { findByText, getByText } = renderProjectReport(payload('pre_treatment_termite_certificate', {
      findings: {
        ...findings,
        applicator_attestation: 'I am the licensed Florida applicator who performed the treatment described above.',
        final_exterior_date: '2026-09-14',
        final_exterior_time: '09:30',
        final_exterior_product: 'Termidor SC',
        final_exterior_active_ingredient: 'Fipronil',
        final_exterior_applicator_name: 'Sam Example',
      },
    }));
    expect(await findByText('09/14/2026 9:30 AM · Termidor SC / Fipronil · applied by Sam Example')).toBeInTheDocument();
    expect(getByText(/This signature covers the initial treatment only\./)).toBeInTheDocument();
  });
});

describe('ProjectReportViewPage follow-up appointment (day-only)', () => {
  it('day-only: the date and the arrival note, no hour', async () => {
    const { findAllByText, queryByText } = renderProjectReport(payload('termite_treatment', {
      upcomingAppointment: {
        serviceType: 'Termite Follow-up', scheduledDate: '2999-01-05', windowStart: null, technicianName: 'Alex', status: 'confirmed',
        day_only: true, arrival_note: 'Arrival window texted the day before',
      },
    }));
    const rows = await findAllByText(/Arrival window texted the day before/);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].textContent).toMatch(/January 5/);
    expect(queryByText(/\d{1,2}:\d{2} (AM|PM)/)).toBeNull();
  });

  it('an hour the server sent still shows, with no note', async () => {
    const { findAllByText, queryByText } = renderProjectReport(payload('termite_treatment', {
      upcomingAppointment: { serviceType: 'Termite Follow-up', scheduledDate: '2999-01-05', windowStart: '08:00:00', technicianName: 'Alex', status: 'confirmed' },
    }));
    const rows = await findAllByText(/8:00 AM-10:00 AM/);
    expect(rows.length).toBeGreaterThan(0);
    expect(queryByText(/texted the day before/)).toBeNull();
  });
});
