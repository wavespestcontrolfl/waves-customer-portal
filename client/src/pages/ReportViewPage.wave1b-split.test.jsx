// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import ReportViewPage from './ReportViewPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Wave 1B client bundle & CSS split invariants', () => {
  it('scopes @media print element rules under .service-report-v1 so mode=pdf is untouched', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/ReportViewPage.css'), 'utf8');
    const printBlocks = css.split('@media print').slice(1);
    expect(printBlocks.length).toBeGreaterThan(0);
    const combinedPrint = printBlocks.join('\n');
    expect(combinedPrint).toContain('.service-report-v1 img,');
    expect(combinedPrint).toContain('.service-report-v1 video');
    expect(combinedPrint).toContain('.service-report-v1 h2,');
    expect(combinedPrint).not.toMatch(/^\s*(?:img|video|h2|h3)\s*[,{]/m);
  });

  it('passes --sr-tok-* bridge vars without setting --page or --text inline on .service-report-v1', async () => {
    const payload = {
      reportVersion: 'service_report_v1',
      serviceLine: 'pest',
      serviceType: 'Quarterly Pest Control',
      serviceDate: '2026-11-29',
      customerName: 'Alex Rivera',
      summary: 'Completed exterior perimeter service.',
      applications: [],
      findings: [],
      photos: [],
      dynamicContext: {},
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => payload,
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/report/tok-wave1b']}>
        <Routes>
          <Route path="/report/:token" element={<ReportViewPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText(/Completed exterior perimeter service/i);
    const root = container.querySelector('.service-report-v1');
    expect(root).not.toBeNull();
    expect(root.style.getPropertyValue('--sr-tok-doc-max')).toMatch(/^\d+px$/);
    expect(root.style.getPropertyValue('--sr-tok-glass-navy')).toBeTruthy();
    // Never set --page / --text / --line inline — html[data-glass-theme] .service-report-v1 must win the cascade.
    expect(root.style.getPropertyValue('--page')).toBe('');
    expect(root.style.getPropertyValue('--text')).toBe('');
    expect(root.style.getPropertyValue('--line')).toBe('');
  });

  it('loads the split SmsReportPreview chunk cleanly in sms_preview mode', async () => {
    const payload = {
      reportVersion: 'service_report_v1',
      serviceLine: 'pest',
      serviceType: 'Quarterly Pest Control',
      serviceDate: '2026-11-29',
      pressureIndex: 0,
      dynamicContext: {
        aiSummary: {
          headline: 'Exterior perimeter protected.',
          body: 'No active pests observed.',
        },
        reentry: {
          customerSummary: 'Ready now',
        },
      },
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => payload,
    });
    window.history.pushState({}, '', '/report/tok-sms?mode=sms_preview');

    render(
      <MemoryRouter initialEntries={['/report/tok-sms?mode=sms_preview']}>
        <Routes>
          <Route path="/report/:token" element={<ReportViewPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('Exterior perimeter protected.')).toBeInTheDocument();
    expect(screen.getByText('View full report from the link in this text.')).toBeInTheDocument();
    window.history.pushState({}, '', '/');
  });
});
