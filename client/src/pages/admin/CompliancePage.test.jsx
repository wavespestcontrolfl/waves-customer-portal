// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

vi.mock('../../components/admin/AdminCommandHeader', () => ({
  default: ({ sections, activeKey, onSectionChange, ariaLabel, variant }) => (
    <nav aria-label={ariaLabel} data-variant={variant}>
      {sections.map(({ key, label }) => (
        <button
          key={key}
          type="button"
          aria-current={activeKey === key ? 'page' : undefined}
          onClick={() => onSectionChange(key)}
        >
          {label}
        </button>
      ))}
    </nav>
  ),
}));

vi.mock('./CredentialsPage', () => ({
  default: () => <div>Credentials workspace</div>,
}));

import CompliancePage from './CompliancePage';
import { etDateString } from '../../lib/timezone';

beforeEach(_resetAdminReadCacheForTests);

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location-search">{location.search}</output>;
}

function renderCompliance(entry = '/admin/compliance') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route
          path="/admin/compliance"
          element={(
            <>
              <CompliancePage />
              <LocationProbe />
            </>
          )}
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe('CompliancePage Staff authentication', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    })));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses the current Phase-B Staff token for dashboard requests', async () => {
    localStorage.setItem('waves_admin_token', 'phase-b-staff-token');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    }));
    vi.stubGlobal('fetch', fetchMock);

    renderCompliance();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    for (const [, options] of fetchMock.mock.calls) {
      expect(options?.headers?.Authorization).toBe('Bearer phase-b-staff-token');
    }
    expect(screen.getByRole('navigation', { name: 'Compliance section' })).toHaveAttribute(
      'data-variant',
      'workspace',
    );
    expect(screen.getByRole('navigation', { name: 'Compliance section' }).closest('[data-ui-density]'))
      .toHaveAttribute('data-ui-density', 'comfortable');
  });

  it('deep-links to the Credentials workspace', () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    renderCompliance('/admin/compliance?source=alert&tab=credentials');

    expect(screen.getByText('Credentials workspace')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Credentials' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByTestId('location-search')).toHaveTextContent(
      '?source=alert&tab=credentials',
    );
  });

  it('keeps tab selection in the URL without dropping other context', () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    renderCompliance('/admin/compliance?source=settings');

    fireEvent.click(screen.getByRole('button', { name: 'Credentials' }));

    expect(screen.getByText('Credentials workspace')).toBeInTheDocument();
    expect(screen.getByTestId('location-search')).toHaveTextContent(
      '?source=settings&tab=credentials',
    );
  });

  it('hides the admin-only Credentials tab from technician accounts', () => {
    // /api/admin/credentials is requireAdmin while this page is
    // requireTechOrAdmin — techs must not be offered a 403-only workspace.
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'tech' }));
    renderCompliance('/admin/compliance?tab=credentials');

    expect(
      screen.queryByRole('button', { name: 'Credentials' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText('Credentials workspace'),
    ).not.toBeInTheDocument();
    // The unrecognized deep-link falls back to Applications.
    expect(screen.getByRole('button', { name: 'Applications' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it.each(['', '?tab=dashboard', '?tab=log'])('shows the totals, warnings, blackout, filters, export and every record on one screen for %j', async (query) => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'tech' }));
    const record = {
      id: 'a1', applicationDate: '2026-12-20', productName: 'Sample Herbicide', activeIngredient: 'Example active', epaRegNumber: '000-000',
      applicationRate: 2, rateUnit: 'oz', customerName: 'Pat Example', techName: 'Fixture tech', applicationMethod: 'broadcast',
    };
    vi.stubGlobal('fetch', vi.fn(async (url) => ({ ok: true, json: async () => {
      if (String(url).includes('/applications?')) return { applications: [record], total: 1 };
      if (String(url).includes('/nitrogen-status')) return { activeBlackoutCount: 1, blackoutPeriods: [{ jurisdiction: 'manatee_county', start: '2026-06-01', end: '2026-09-30' }] };
      return {
        warningCount: 7, licensedTechs: 3, expiringLicenses: 2, ytdApplications: 41, uniqueProducts: 12, restrictedUseApps: 5,
        warnings: [{ productId: 'p1', productName: 'Sample Fungicide', applied: 2, cap: 2, rollingYear: false, customerName: 'Alex Sample', customerCount: 1 }],
      };
    } })));
    renderCompliance(`/admin/compliance${query}`);
    for (const text of ['Sample Herbicide', 'Example active', '000-000', 'Pat Example', 'Fixture tech']) {
      expect(await screen.findByText(text)).toBeInTheDocument();
    }
    for (const text of ['Warnings', '7', 'Licensed techs', '3', '2 expiring soon', 'YTD applications', '41', 'Unique products', '12', 'Restricted use apps', '5', 'Sample Fungicide', 'Nitrogen blackout active', /Manatee County/]) {
      expect(screen.getAllByText(text).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole('button', { name: 'Export for DACS' })).toBeInTheDocument();
    expect(screen.getByLabelText('Search applications by product')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Applications' })).toHaveAttribute('aria-current', 'page');
    for (const name of ['Dashboard', 'Clearance', 'Scoring']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  });

  it('keeps the records and the export when the totals cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url) => (String(url).endsWith('/dashboard')
      ? { ok: false, status: 500, json: async () => ({}) }
      : { ok: true, json: async () => ({ applications: [{ id: 'a1', productName: 'Sample Herbicide' }], total: 1 }) })));
    renderCompliance();
    expect(await screen.findByText('Sample Herbicide')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load totals and warnings");
    expect(screen.getByRole('button', { name: 'Export for DACS' })).toBeEnabled();
  });

  it('keeps application filters on the existing endpoint', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ applications: [], total: 0 }) }));
    vi.stubGlobal('fetch', fetchMock);
    renderCompliance();

    fireEvent.click(screen.getByRole('button', { name: 'Applications' }));
    fireEvent.change(screen.getByLabelText('Search applications by product'), { target: { value: 'Synthetic product' } });

    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => (
      String(url).includes('/api/admin/compliance-v2/applications?')
      && String(url).includes('productName=Synthetic+product')
      && String(url).includes('limit=25')
      && String(url).includes('offset=0')
    ))).toBe(true));
  });

  it('reads a stored rate, unit and method in plain words', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const application = { id: 'a1', applicationDate: '2035-01-05', productName: 'Sample Herbicide', applicationRate: '0.6250', rateUnit: 'fl_oz/gal', applicationMethod: 'spot_treatment' };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ applications: [application], total: 1 }) })));
    renderCompliance();
    fireEvent.click(screen.getByRole('button', { name: 'Applications' }));
    expect(await screen.findByText('0.625 fl oz/gal')).toBeInTheDocument();
    expect(screen.getByText('Spot treatment')).toBeInTheDocument();
  });

  it('does not download an HTTP error as CSV and allows a successful retry', async () => {
    const createObjectURL = vi.fn(() => 'blob:synthetic-export');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    let fail = true;
    const blob = new Blob(['Date,Product\n2035-01-01,Fixture'], { type: 'text/csv' });
    const readBlob = vi.fn(async () => blob);
    vi.stubGlobal('fetch', vi.fn(async (url) => String(url).includes('/report/export')
      ? { ok: !fail, status: fail ? 503 : 200, blob: readBlob }
      : { ok: true, json: async () => ({ applications: [], total: 0 }) }));
    renderCompliance('/admin/compliance?tab=applications');
    fireEvent.click(screen.getByRole('button', { name: 'Applications' }));
    fireEvent.click(screen.getByRole('button', { name: 'Export for DACS' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Export failed (HTTP 503)');
    expect(readBlob).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    fail = false;
    const timers = vi.spyOn(globalThis, 'setTimeout');
    fireEvent.click(screen.getByRole('button', { name: 'Export for DACS' }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    // The download is still reading the file when the click returns: it is let go of later.
    expect(revokeObjectURL).not.toHaveBeenCalled();
    timers.mock.calls.find(([, delay]) => delay === 40000)[0]();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-export');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('exports the dates the list shows, and pages the list from its total', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:synthetic-export'), revokeObjectURL: vi.fn() }));
    const downloads = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() { downloads.push(this.download); });
    const urls = [];
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      urls.push(String(url));
      return String(url).includes('/report/export')
        ? { ok: true, status: 200, blob: async () => new Blob(['Date,Product'], { type: 'text/csv' }) }
        : { ok: true, json: async () => ({ applications: [], total: 60 }) };
    }));
    renderCompliance('/admin/compliance?tab=applications');
    fireEvent.click(screen.getByRole('button', { name: 'Applications' }));
    const exported = () => urls.filter((url) => url.includes('/report/export'));

    // All dates: the list sends no date; the export is asked for every date, not the server's "this year" default.
    expect(await screen.findByText('1–25 of 60 applications')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Export for DACS' }));
    await waitFor(() => expect(downloads).toEqual(['dacs-report-all-dates.csv']));
    expect(exported()[0]).toContain('startDate=2000-01-01&endDate=2999-12-31');

    const year = Number(etDateString().slice(0, 4)); // the Eastern year, as the screen reads it: the machine's clock is a year ahead on the evening of December 31
    fireEvent.change(screen.getByLabelText('Dates'), { target: { value: 'last_year' } });
    await waitFor(() => expect(urls.some((url) => url.includes(`/applications?startDate=${year - 1}-01-01&endDate=${year - 1}-12-31`))).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Export for DACS' }));
    await waitFor(() => expect(downloads[1]).toBe(`dacs-report-${year - 1}-01-01-to-${year - 1}-12-31.csv`));
    expect(exported()[1]).toContain(`startDate=${year - 1}-01-01&endDate=${year - 1}-12-31`);

    // 60 rows are three pages: the last page is reachable and the next one is not offered past it.
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(urls.some((url) => url.includes('offset=25'))).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('Page 3 of 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  });

  it('edits a license in the shared dialog with the existing payload', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const technician = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Fixture technician',
      license: 'OLD-1',
      licenseExpiry: '2027-02-01',
      licenseCategories: ['General Household Pest'],
      licenseStatus: 'active',
    };
    const fetchMock = vi.fn(async (url) => ({
      ok: true,
      json: async () => String(url).endsWith('/licenses') ? { technicians: [technician] } : {},
    }));
    vi.stubGlobal('fetch', fetchMock);
    renderCompliance('/admin/compliance?tab=licenses');

    await screen.findByText('Fixture technician');
    // The table shows the expiry like every other date on the page; the
    // dialog still edits the YYYY-MM-DD value.
    expect(screen.getByText('expires 2/1/2027')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit license' }));
    expect(screen.getByRole('dialog', { name: 'Edit license' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('License #'), { target: { value: 'NEW-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/compliance-v2/licenses/11111111-1111-4111-8111-111111111111',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          fl_applicator_license: 'NEW-2',
          license_expiry: '2027-02-01',
          license_categories: ['General Household Pest'],
        }),
      }),
    ));
    // No idCard block from the server (a technician with no hire date): no training column or buttons, no new request.
    expect(screen.queryByText('ID card and training')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Training log' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes('training'))).toBe(true);
  });

  it('shows why the server refused a license save, and keeps the dialog open', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const technician = { id: '11111111-1111-4111-8111-111111111111', name: 'Fixture technician', license: 'OLD-1', licenseExpiry: '2027-02-01', licenseCategories: [], licenseStatus: 'active' };
    vi.stubGlobal('fetch', vi.fn(async (url, init) => (init?.method === 'PUT'
      ? { ok: false, status: 400, json: async () => ({ error: 'fl_applicator_license must be 50 characters or fewer' }) }
      : { ok: true, json: async () => (String(url).endsWith('/licenses') ? { technicians: [technician] } : {}) })));
    renderCompliance('/admin/compliance?tab=licenses');
    await screen.findByText('Fixture technician');
    fireEvent.click(screen.getByRole('button', { name: 'Edit license' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save the license: fl_applicator_license must be 50 characters or fewer");
    expect(screen.getByRole('dialog', { name: 'Edit license' })).toBeInTheDocument();
  });

  // The server adds the blocks only for a technician with a hire date.
  describe('ID card and training dates', () => {
    const ID = '11111111-1111-4111-8111-111111111111';
    const employee = {
      id: ID,
      name: 'Fixture employee',
      license: null,
      licenseExpiry: '2027-06-30',
      licenseCategories: null,
      licenseStatus: 'none',
      training: { days: 2, hours: 16, categories: ['GHP'], fiveDaysDone: false, fortyHoursDone: false },
      idCard: { appliedOn: null, applicationDueOn: '2026-10-31', issuedOn: null, status: 'overdue' },
      classroom: { dueOn: null, doneOn: null, status: null },
      renewalTraining: { dueBy: '2027-06-30', doneOn: null, status: 'due' },
    };
    const owner = { id: '22222222-2222-4222-8222-222222222222', name: 'Fixture owner', license: null, licenseExpiry: null, licenseCategories: null, licenseStatus: 'none' };

    function stubFetch(extra = () => null) {
      const fetchMock = vi.fn(async (url, init = {}) => {
        const made = extra(String(url), init);
        if (made) return made;
        return { ok: true, json: async () => (String(url).endsWith('/licenses') ? { technicians: [employee, owner] } : {}) };
      });
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    it('downloads the filled ID card application, and says so when it cannot', async () => {
      localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
      vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:form'), revokeObjectURL: vi.fn() }));
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      let ok = false;
      const target = `/api/admin/compliance-v2/licenses/${ID}/id-card-application`;
      const fetchMock = stubFetch((url) => url === target && { ok, status: ok ? 200 : 500, blob: async () => new Blob(['%PDF']) });
      renderCompliance('/admin/compliance?tab=licenses');
      const [button] = await screen.findAllByRole('button', { name: 'ID application' });
      fireEvent.click(button);
      expect(await screen.findByText(/Couldn't fill in the ID card application \(HTTP 500\)/)).toBeInTheDocument();
      expect(click).not.toHaveBeenCalled();
      ok = true;
      fireEvent.click(button);
      await waitFor(() => expect(click).toHaveBeenCalledOnce());
      expect(click.mock.contexts[0].download).toBe('FDACS-13606 Fixture employee.pdf');
      expect(fetchMock).toHaveBeenCalledWith(target, expect.anything());
    });

    it('shows the dates and statuses for an employee only, and sends the four dates with the edit', async () => {
      localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
      const fetchMock = stubFetch();
      renderCompliance('/admin/compliance?tab=licenses');

      await screen.findByText('Fixture employee');
      expect(screen.getByText('ID card and training')).toBeInTheDocument();
      expect(screen.getByText(/apply by/)).toBeInTheDocument();
      expect(screen.getByText('Overdue')).toBeInTheDocument();
      expect(screen.getByText('5-day check open')).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: 'Training log' })).toHaveLength(1);
      expect(screen.getAllByRole('button', { name: 'Print record' })).toHaveLength(1);

      fireEvent.click(screen.getAllByRole('button', { name: 'Edit license' })[0]);
      fireEvent.change(screen.getByLabelText('ID card applied'), { target: { value: '2026-10-28' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
        `/api/admin/compliance-v2/licenses/${ID}`,
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            fl_applicator_license: '', license_expiry: '2027-06-30', license_categories: [],
            id_card_applied_on: '2026-10-28', id_card_issued_on: '', classroom_hours_done_on: '', renewal_training_done_on: '',
          }),
        }),
      ));
    });

    it('adds a training day from the log and removes one', async () => {
      localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
      const days = [{ id: 'd1', trainingDate: '2026-10-02', hours: 8, category: 'GHP', topics: 'Label reading', trainerName: 'Fixture operator', materials: null }];
      const fetchMock = stubFetch((url, init) => {
        if (!url.endsWith('/training-days') && !url.includes('/training-days/')) return null;
        if (init.method === 'POST' || init.method === 'DELETE') return { ok: true, json: async () => ({ success: true }) };
        return { ok: true, json: async () => ({ days, summary: { days: 1, hours: 8, categories: ['GHP'], fiveDaysDone: false, fortyHoursDone: false } }) };
      });
      renderCompliance('/admin/compliance?tab=licenses');

      await screen.findByText('Fixture employee');
      fireEvent.click(screen.getByRole('button', { name: 'Training log' }));
      await screen.findByText('Label reading');
      expect(screen.getByText(/1 day, 8 of 40 hours/)).toBeInTheDocument();

      expect(screen.getByLabelText(/^Date/)).toHaveValue(etDateString());
      fireEvent.change(screen.getByLabelText(/^Date/), { target: { value: '2026-10-03' } });
      fireEvent.change(screen.getByLabelText(/^Topics covered/), { target: { value: 'Termite biology' } });
      fireEvent.change(screen.getByLabelText(/^Trainer/), { target: { value: 'Fixture operator' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add day' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
        `/api/admin/compliance-v2/licenses/${ID}/training-days`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ training_date: '2026-10-03', hours: 8, category: 'GHP', topics: 'Termite biology', trainer_name: 'Fixture operator', materials: null }),
        }),
      ));

      // A logged day is part of the legal record: removing one asks first, and the way out removes nothing.
      const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').length;
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
      expect(await screen.findByText('Remove the GHP training day of 10/2/2026 (8 hours)?')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove day' })).not.toBeInTheDocument());
      expect(deletes()).toBe(0);
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Remove day' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
        `/api/admin/compliance-v2/licenses/${ID}/training-days/d1`,
        expect.objectContaining({ method: 'DELETE' }),
      ));
    });

    it('corrects a logged training day in the same form', async () => {
      localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
      const days = [{ id: 'd1', trainingDate: '2026-10-02', hours: 8, category: 'L&O', topics: 'Label reading', trainerName: 'Fixture operator', materials: 'SDS' }];
      const fetchMock = stubFetch((url, init) => {
        if (!url.endsWith('/training-days') && !url.includes('/training-days/')) return null;
        if (init.method === 'PUT') return { ok: true, json: async () => ({ success: true }) };
        return { ok: true, json: async () => ({ days, summary: { days: 1, hours: 8, categories: ['L&O'], fiveDaysDone: false, fortyHoursDone: false } }) };
      });
      renderCompliance('/admin/compliance?tab=licenses');
      await screen.findByText('Fixture employee');
      fireEvent.click(screen.getByRole('button', { name: 'Training log' }));
      await screen.findByText('Label reading (materials: SDS)');
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      expect(screen.getByLabelText(/^Date/)).toHaveFocus();
      expect(screen.getByLabelText(/^Date/)).toHaveValue('2026-10-02');
      expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.getByRole('button', { name: 'Add day' })).toBeInTheDocument();
      expect(screen.getByLabelText(/^Topics covered/)).toHaveValue('');

      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      fireEvent.change(screen.getByLabelText(/^Hours/), { target: { value: '6.5' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
        `/api/admin/compliance-v2/licenses/${ID}/training-days/d1`,
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ training_date: '2026-10-02', hours: 6.5, category: 'L&O', topics: 'Label reading', trainer_name: 'Fixture operator', materials: 'SDS' }),
        }),
      ));
      expect(await screen.findByRole('button', { name: 'Add day' })).toBeInTheDocument();
    });

    it('shows the printable record heading and prints it with the typed syllabus note, escaped', async () => {
      localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
      const record = {
        heading: 'Initial five-day (40-hour) pesticide applicator employee training record',
        authority: 'Rule 5E-14.1421, Florida Administrative Code; F.S. 482.091(3)',
        retention: 'Keep this record for 2 years.',
        technician: { id: ID, name: 'Fixture employee', hireDate: '2026-10-01' },
        days: [{ id: 'd1', trainingDate: '2026-10-02', hours: 8, category: 'GHP', topics: 'Label <b>reading</b>', trainerName: 'Fixture operator', materials: null }],
        totals: { days: 1, hours: 8, categories: ['GHP'], fiveDaysDone: false, fortyHoursDone: false },
        signatures: [{ role: 'Certified operator in charge', lines: ['Printed name', 'Signature'] }],
      };
      stubFetch((url) => (url.endsWith('/training-record') ? { ok: true, json: async () => record } : null));
      const written = [];
      const print = vi.fn();
      vi.stubGlobal('open', vi.fn(() => ({ document: { open: vi.fn(), write: (html) => written.push(html), close: vi.fn() }, focus: vi.fn(), print })));
      renderCompliance('/admin/compliance?tab=licenses');

      await screen.findByText('Fixture employee');
      fireEvent.click(screen.getByRole('button', { name: 'Print record' }));
      await screen.findByText(record.heading);
      fireEvent.change(screen.getByLabelText(/^Course syllabus/), { target: { value: 'Syllabus <script>x</script>' } });
      fireEvent.click(screen.getByRole('button', { name: 'Print' }));
      expect(print).toHaveBeenCalledOnce();
      const html = written.join('');
      expect(html).toContain('Rule 5E-14.1421');
      expect(html).toContain('Label &lt;b&gt;reading&lt;/b&gt;');
      expect(html).toContain('Syllabus &lt;script&gt;x&lt;/script&gt;');
      expect(html).toContain('Certified operator in charge');
      expect(html).not.toContain('<script>');

      // A print page that did not open says so, and the message clears once it does open.
      const opened = window.open;
      vi.stubGlobal('open', vi.fn(() => null));
      fireEvent.click(screen.getByRole('button', { name: 'Print' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('The print page did not open.');
      vi.stubGlobal('open', opened);
      fireEvent.click(screen.getByRole('button', { name: 'Print' }));
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
      expect(print).toHaveBeenCalledTimes(2);
    });
  });
});

// UI audit F0406: a failed dashboard load is an error with a retry, never a
// perpetual "Loading totals and warnings…" and never a blank dashboard of dashes.
describe('CompliancePage dashboard failure states', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'test-token');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders the error copy and a Try again control when the dashboard request returns 500', async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/dashboard')) return { ok: false, status: 500, json: async () => ({ error: 'boom' }) };
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock);
    renderCompliance();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Couldn't load totals and warnings: The server had a problem. Try again./);
    expect(screen.queryByText('Loading totals and warnings…')).not.toBeInTheDocument();
    const before = fetchMock.mock.calls.filter(([u]) => String(u).includes('/dashboard')).length;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      const after = fetchMock.mock.calls.filter(([u]) => String(u).includes('/dashboard')).length;
      expect(after).toBe(before + 1);
    });
  });

  it('renders the error copy when the dashboard request rejects (network)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/dashboard')) throw new Error('Failed to fetch');
      return { ok: true, json: async () => ({}) };
    }));
    renderCompliance();
    expect(await screen.findByRole('alert')).toHaveTextContent(/Failed to fetch/);
    expect(screen.queryByText('Loading totals and warnings…')).not.toBeInTheDocument();
  });
});

// Owner 2026-12-21: certificates and course hours for every staff row, with or without a hire date.
describe('certificates and course hours', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });
  const ID = '11111111-1111-4111-8111-111111111111';
  const operator = {
    id: 'c1', kind: 'certified_operator', county: null, categories: ['GHP'], issuedOn: '2026-06-30', expiresOn: '2027-06-30', renewBy: '2027-08-29', status: 'active', proofDocumentId: null,
    hours: { countsAfter: '2026-06-30', needKnown: true, missing: 2, met: false, lines: [{ label: 'Core', need: 2, have: 2 }, { label: 'GHP', need: 2, have: 0 }] },
  };
  const detail = { certificates: [operator], courses: [], documents: [{ id: 'd1', title: 'Fixture proof' }], options: { counties: ['Manatee', 'Sarasota'], categories: ['GHP', 'L&O'], credits: ['Core', 'GHP', 'Fertilizer'] } };
  const person = { id: ID, name: 'Fixture owner', license: null, licenseExpiry: null, licenseCategories: null, licenseStatus: 'none', certificates: [operator] };

  function open() {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const fetchMock = vi.fn(async (url) => ({ ok: true, json: async () => (String(url).endsWith('/licenses') ? { technicians: [person] } : detail) }));
    vi.stubGlobal('fetch', fetchMock);
    renderCompliance('/admin/compliance?tab=licenses');
    return fetchMock;
  }

  it('says "not entered" for what is unknown, and never fills it in', async () => {
    open();
    await screen.findByText('Fixture owner');
    expect(screen.getByText('expires 6/30/2027')).toBeInTheDocument();
    expect(screen.getAllByText('not entered')).toHaveLength(3);
  });

  it('starts the form from the stored certificate, so a save keeps what was not changed', async () => {
    const fetchMock = open();
    fireEvent.click(await screen.findByRole('button', { name: 'Certificates' }));
    expect(await screen.findByLabelText('Expires')).toHaveValue('2027-06-30');
    expect(screen.getByText('GHP 0 of 2 h')).toBeInTheDocument();
    expect(screen.getByText(/Last day to renew without a new exam: 8\/29\/2027/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('L&O'));
    fireEvent.click(screen.getByRole('button', { name: 'Save certificate' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/admin/compliance-v2/licenses/${ID}/certificates`, expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ kind: 'certified_operator', county: null, categories: ['GHP', 'L&O'], issued_on: '2026-06-30', expires_on: '2027-06-30', proof_document_id: '' }),
    })));
    fireEvent.change(screen.getByLabelText('Certificate'), { target: { value: 'county_fertilizer' } });
    expect(screen.getByLabelText('County')).toHaveValue('Manatee');
    expect(screen.getByLabelText('Expires')).toHaveValue('');
  });

  it.each([['Certificates', 'Save certificate'], ['Course hours', 'Add course hours']])('%s cannot be saved until the chosen proof file is uploaded', async (dialog, save) => {
    const fetchMock = open();
    const answer = fetchMock.getMockImplementation();
    let finish;
    fetchMock.mockImplementation((url, init) => (String(url).endsWith('/upload')
      ? new Promise((resolve) => { finish = () => resolve({ ok: true, json: async () => ({ id: 'd2', title: 'New proof' }) }); })
      : answer(url, init)));
    fireEvent.click(await screen.findByRole('button', { name: dialog }));
    fireEvent.change(await screen.findByLabelText('Proof file upload'), { target: { files: [new File(['x'], 'New proof.pdf', { type: 'application/pdf' })] } });
    await waitFor(() => expect(screen.getByRole('button', { name: save })).toBeDisabled());
    await act(async () => finish());
    await waitFor(() => expect(screen.getByRole('button', { name: save })).toBeEnabled());
    expect(screen.getByLabelText('Proof file')).toHaveValue('d2');
  });

  it('adds course hours with a proof file, and asks before removing a certificate', async () => {
    const fetchMock = open();
    fireEvent.click(await screen.findByRole('button', { name: 'Course hours' }));
    expect(await screen.findByLabelText(/^Date/)).toHaveValue(etDateString());
    fireEvent.change(screen.getByLabelText(/^Date/), { target: { value: '2027-03-04' } });
    fireEvent.change(screen.getByLabelText(/^Provider/), { target: { value: 'Test provider' } });
    fireEvent.change(screen.getByLabelText(/^Subject/), { target: { value: 'Label law' } });
    fireEvent.change(screen.getByLabelText('Proof file'), { target: { value: 'd1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add course hours' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/admin/compliance-v2/licenses/${ID}/courses`, expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ course_date: '2027-03-04', hours: 1, credit: 'Core', provider: 'Test provider', subject: 'Label law', proof_document_id: 'd1' }),
    })));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Certificates' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    expect(await screen.findByText(/Remove the Operator certificate from Fixture owner's record/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });
});

// Operations audit OP-08/OP-09: a failed restriction read is "unknown", never
// "No active nitrogen blackout" or "No lawn customers found", and a failed
// Check Limits says so for the customer that was checked.
describe('CompliancePage nitrogen and limits failure states', () => {
  const ok = (body) => ({ ok: true, json: async () => body });
  const fail = (status) => ({ ok: false, status, json: async () => ({ error: `HTTP ${status}` }) });
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'test-token');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the blackout status as unknown with Try again when only the nitrogen read fails', async () => {
    let nitrogenFails = true;
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/nitrogen-status')) {
        return nitrogenFails ? fail(503) : ok({ activeBlackoutCount: 0, blackoutPeriods: [] });
      }
      return ok({ ytdApplications: 3, recentApplications: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderCompliance();
    expect(await screen.findByText('Nitrogen blackout status unknown')).toBeInTheDocument();
    expect(screen.queryByText('No active nitrogen blackout')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn't load nitrogen status: The server had a problem. Try again./);
    nitrogenFails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No active nitrogen blackout')).toBeInTheDocument();
  });

  it('never reports "No lawn customers found" for a failed nitrogen read on Limits', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => (String(url).includes('/nitrogen-status') ? fail(503) : ok({}))));
    renderCompliance('/admin/compliance?tab=limits');
    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn't load nitrogen status: The server had a problem. Try again./);
    expect(screen.queryByText('No lawn customers found')).not.toBeInTheDocument();
  });

  const lawnCustomer = {
    customerId: 'cust-np', customerName: 'Pat Example', city: 'North Port', jurisdictions: ['north_port', 'sarasota_county'],
    lawnType: 'St. Augustine', nitrogenAppsYTD: 1, blackoutActive: true,
  };
  const limitRows = [
    { limitId: 'l1', productName: 'Sample Herbicide', limitType: 'annual_max_apps', limitValue: 2, limitUnit: 'applications', currentUsage: 1, status: 'warning', severity: 'hard_block', description: 'Example cap' },
    { limitId: 'l2', productName: 'Sample Fungicide', limitType: 'min_interval_days', limitValue: '14.0000', limitUnit: 'days', currentUsage: null, status: 'ok', severity: 'warning', description: 'Example interval' },
    { limitId: 'l3', matchType: 'moa_group', matchValue: '3A', limitType: 'moa_rotation_max', limitValue: 2, currentUsage: null, status: 'not_evaluated', severity: 'warning', description: 'Example rotation' },
  ];

  it('runs the limits check for the customer tapped in the list: what needs a look first, the rest folded', async () => {
    const urls = [];
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      urls.push(String(url));
      if (String(url).includes('/nitrogen-status')) return ok({ activeBlackoutCount: 1, blackoutPeriods: [], customers: [lawnCustomer] });
      return ok({ customerName: 'Pat Example', limits: limitRows });
    }));
    renderCompliance('/admin/compliance?tab=limits');
    expect(await screen.findByText('North Port, Sarasota County')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check limits for Pat Example' }));
    expect(await screen.findByText('Sample Herbicide')).toBeInTheDocument();
    expect(urls.some((url) => url.endsWith('/product-limits?customer_id=cust-np'))).toBe(true);
    // The row names its product, rule and unit; the two rules that need no look sit in the folded part.
    expect(screen.getByText('Yearly applications')).toBeInTheDocument();
    expect(screen.getByText('2 applications')).toBeInTheDocument();
    // Status and severity read as words, not as the stored value. Status is the row's one coloured tag: severity is plain text in its cell.
    expect(screen.getAllByText('Warning')).not.toHaveLength(0);
    expect(screen.getByText('Hard block')).toHaveAttribute('data-label', 'Severity');
    expect(screen.queryByText('warning')).not.toBeInTheDocument();
    expect(screen.queryByText('hard block')).not.toBeInTheDocument();
    const folded = screen.getByText('Other rules (2)').closest('details');
    expect(folded).not.toHaveAttribute('open');
    expect(folded).not.toContainElement(screen.getByText('Sample Herbicide'));
    expect(folded).toContainElement(screen.getByText('Sample Fungicide'));
    expect(folded).toContainElement(screen.getByText('14 days'));
    // A rule this page does not judge never reads "OK".
    expect(folded).toContainElement(screen.getByText('Not checked here'));
    expect(folded).toContainElement(screen.getByText('MOA group 3A'));
  });

  it('one search box narrows the lawn list and finds any other customer; a failed check names the customer and can be retried', async () => {
    let limitsFail = false;
    const urls = [];
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      urls.push(String(url));
      if (String(url).includes('/product-limits')) return limitsFail ? fail(503) : ok({ customerName: 'Synthetic Customer', limits: [] });
      if (String(url).includes('/admin/customers?search=')) {
        return ok({ customers: [
          { id: 'cust-1', firstName: 'Synthetic', lastName: 'Customer', city: 'Fixture City' },
          { id: 'cust-2', firstName: 'Second', lastName: 'Sample', city: 'Fixture City' },
          { id: 'cust-np', firstName: 'Pat', lastName: 'Example', city: 'North Port' },
        ] });
      }
      return ok({ customers: [lawnCustomer] });
    }));
    renderCompliance('/admin/compliance?tab=limits');
    await screen.findByRole('button', { name: 'Check limits for Pat Example' });

    fireEvent.change(screen.getByLabelText('Search customers'), { target: { value: 'Fixture' } });
    // The lawn list holds only open lawn visits: nobody there matches, and the other customers are offered.
    expect(await screen.findByText('No lawn customers match the search')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Check limits for Synthetic Customer' }));
    expect(await screen.findByRole('heading', { name: 'Synthetic Customer' })).toBeInTheDocument();
    expect(screen.getByText('Nothing at or near a limit')).toBeInTheDocument();
    expect(urls.some((url) => url.endsWith('/product-limits?customer_id=cust-1'))).toBe(true);
    // A customer already in the lawn list is not offered a second time.
    expect(screen.queryByRole('button', { name: 'Check limits for Pat Example' })).not.toBeInTheDocument();

    limitsFail = true;
    fireEvent.click(screen.getByRole('button', { name: 'Check limits for Second Sample' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check limits for Second Sample: HTTP 503");
    expect(screen.queryByRole('heading', { name: 'Synthetic Customer' })).not.toBeInTheDocument();
    expect(screen.queryByText('Checking…')).not.toBeInTheDocument();
    limitsFail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Synthetic Customer' })).toBeInTheDocument();
    expect(urls.filter((url) => url.endsWith('/product-limits?customer_id=cust-2'))).toHaveLength(2);
  });

  it('lists the products behind the dashboard warning number', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => (String(url).includes('/nitrogen-status') ? ok({ activeBlackoutCount: 0, blackoutPeriods: [] }) : ok({
      warningCount: 2, recentApplications: [], warnings: [
        { productId: 'p1', productName: 'Sample Herbicide', applied: 2, cap: 2, rollingYear: false, customerName: 'Alex Sample', customerCount: 4 },
        { productId: 'p2', productName: 'Sample Growth Regulator', applied: 1, cap: 2, rollingYear: true, customerName: 'Pat Example', customerCount: 1 },
      ],
    }))));
    renderCompliance();
    expect(await screen.findByText('At or near a yearly limit')).toBeInTheDocument();
    expect(screen.getByText('2 of 2 this year')).toBeInTheDocument();
    expect(screen.getByText('Alex Sample and 3 more')).toBeInTheDocument();
    expect(screen.getByText('At the limit')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 in 365 days')).toBeInTheDocument();
    expect(screen.getByText('One left')).toBeInTheDocument();
  });
});

// Owner 2026-12-21: the clearance list shows and warns; only the owner account gets the buttons.
describe('cleared to work alone', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });
  const service = {
    family: 'pest', label: 'Pest', trainingHours: { logged: 16, needed: 40 }, fieldDays: [{ category: 'GHP', days: 2, shared: 1, needed: 5 }], questions: ['Can one day count for both?'],
    certificates: [{ kind: 'id_card', label: 'ID card', state: 'not_entered' }], cleared: false, openItems: ['field days', 'ID card'], history: [],
  };
  function open(canDecide, extra = {}) {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ canDecide, people: [{ id: 'p1', name: 'Fixture tech', services: [{ ...service, ...extra }] }] }) }));
    vi.stubGlobal('fetch', fetchMock);
    renderCompliance('/admin/compliance?tab=work-alone');
    return fetchMock;
  }

  it('shows the days, the question and what is missing, with no button for an office login', async () => {
    open(false);
    expect(await screen.findByText('GHP: 2 of 5 days')).toBeInTheDocument();
    expect(screen.getByText('16 of 40 hours, all categories')).toBeInTheDocument();
    expect(screen.getByText('Can one day count for both?')).toBeInTheDocument();
    expect(screen.getByText('Not entered')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Clear Fixture tech/ })).not.toBeInTheDocument();
  });

  it('the owner clears with a note even while items are open', async () => {
    const fetchMock = open(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Clear Fixture tech for Pest' }));
    expect(screen.getByText(/Still open: field days, ID card/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('What they showed you'), { target: { value: 'Five ride-alongs' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/compliance-v2/licenses/p1/solo-clearances', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ service_family: 'pest', decision: 'cleared', note: 'Five ride-alongs' }),
    })));
  });

  it('a failed save asks again with the note still typed in', async () => {
    const fetchMock = open(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Clear Fixture tech for Pest' }));
    fireEvent.change(screen.getByLabelText('What they showed you'), { target: { value: 'Five ride-alongs' } });
    fetchMock.mockImplementationOnce(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(await screen.findByText(/It was not saved. Try again./)).toBeInTheDocument();
    expect(screen.getByLabelText('What they showed you')).toHaveValue('Five ride-alongs');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2));
    await waitFor(() => expect(screen.queryByLabelText('What they showed you')).not.toBeInTheDocument());
  });

  it('a cleared service keeps its warning and its history, and can be undone', async () => {
    const row = (id, decision) => ({ id, decision, note: `note ${id}`, decidedBy: 'Fixture owner', decidedAt: '2026-12-21T15:00:00Z' });
    open(true, { cleared: true, history: [row('2', 'cleared'), row('1', 'undone')] });
    expect(await screen.findByText('Cleared 12/21/2026 by Fixture owner')).toBeInTheDocument();
    expect(screen.getByText('Still open: field days, ID card')).toBeInTheDocument();
    expect(screen.getByText(/Undone 12\/21\/2026 by Fixture owner: note 1/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo Fixture tech for Pest' })).toBeEnabled();
  });
});
