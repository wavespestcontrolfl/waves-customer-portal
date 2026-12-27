// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import fixtures from '../../../../shared/fixtures/search-match-fixtures.json';
import {
  cleanSearchInput,
  normalizeSearchText,
  joinHyphenApostropheText,
  tokenizeSearch,
  escapeLikePattern,
  isPhoneOnlyQuery,
  extractPhoneSearchDigits,
} from '@search-query';
import {
  filterAndRankServices,
  WDO_PICKER_SUBTITLE,
  MEMBER_TERMITE_INSPECTION_HINT,
} from '@service-search';

vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: true, known: true })),
}));

import CreateAppointmentModal from './CreateAppointmentModal';

const json = (body) => ({ ok: true, status: 200, json: async () => body });

const WDO_SVC = {
  id: 'svc-wdo',
  service_key: 'wdo_inspection',
  name: 'WDO Inspection Service',
  category: 'inspection',
  billing_type: 'one_time',
  base_price: 250,
  default_duration_minutes: 60,
};

const EXTRA_SERVICES = [1, 2, 3, 4, 5].map((n) => ({
  id: `svc-${n}`,
  service_key: `termite_sample_${n}`,
  name: `Termite Sample Service ${n}`,
  category: 'termite',
  billing_type: 'one_time',
  base_price: 100 + n,
  default_duration_minutes: 60,
}));

function installFetch(serviceResponse = [WDO_SVC]) {
  const calls = [];
  const stub = vi.fn((rawUrl) => {
    const url = String(rawUrl);
    calls.push(url);
    if (url.includes('/admin/services?')) return Promise.resolve(json({ services: serviceResponse }));
    if (url.includes('/admin/discounts')) return Promise.resolve(json({ discounts: [] }));
    if (url.includes('/admin/technicians')) return Promise.resolve(json({ technicians: [] }));
    if (url.includes('/admin/schedule/settings')) return Promise.resolve(json({}));
    if (url.includes('/admin/payers')) return Promise.resolve(json({ payers: [] }));
    if (url.includes('/admin/customers/')) return Promise.resolve(json({ properties: [], estimates: [] }));
    return Promise.resolve(json({}));
  });
  vi.stubGlobal('fetch', stub);
  return calls;
}

describe('shared search fixtures parity in browser bundle', () => {
  it.each(fixtures.normalizationCases)('$label', (tc) => {
    if (tc.cleaned !== undefined) expect(cleanSearchInput(tc.input)).toBe(tc.cleaned);
    if (tc.normalized !== undefined) expect(normalizeSearchText(tc.input)).toBe(tc.normalized);
    if (tc.joined !== undefined) expect(joinHyphenApostropheText(tc.input)).toBe(tc.joined);
    if (tc.tokens !== undefined) expect(tokenizeSearch(tc.input)).toEqual(tc.tokens);
    if (tc.phoneOnlyDigits !== undefined) expect(extractPhoneSearchDigits(tc.input)).toBe(tc.phoneOnlyDigits);
    if (tc.escapedLike !== undefined) expect(escapeLikePattern(tc.input)).toBe(tc.escapedLike);
  });

  it.each(fixtures.phoneCases)('phone parsing for "$input"', (tc) => {
    expect(isPhoneOnlyQuery(tc.input)).toBe(tc.phoneOnly);
    expect(extractPhoneSearchDigits(tc.input)).toBe(tc.digits);
  });

  it.each(fixtures.servicePickerCases)('picker query "$query"', (tc) => {
    const ranked = filterAndRankServices(fixtures.catalogServices, tc.query, { includeDescription: false });
    const keys = ranked.map((s) => s.service_key);
    if (tc.expectedKeys) expect(keys).toEqual(tc.expectedKeys);
    if (tc.expectedTopKey) expect(keys[0]).toBe(tc.expectedTopKey);
  });
});

describe('CreateAppointmentModal service picker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('waves_admin_token', 'test-token');
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('requests picker=1, shows paid Form 13645 label on WDO, shows member hint on "termite insp", and keeps selected name clean', async () => {
    const calls = installFetch([WDO_SVC]);
    render(<CreateAppointmentModal defaultDate="2026-12-05" onClose={vi.fn()} onCreated={vi.fn()} />);

    const customer = screen.getByRole('searchbox', { name: 'Search customers by name or phone' });
    const input = screen.getByRole('searchbox', { name: 'Search services' });
    for (const field of [customer, input]) {
      expect(field).toHaveAttribute('placeholder', 'Search');
      expect(field.autocomplete).toBe('off');
      expect(field.getAttribute('autocorrect')).toBe('off');
    }
    fireEvent.change(input, { target: { value: 'termite insp' } });

    await waitFor(() => {
      const row = screen.getByText('WDO Inspection Service').closest('button');
      expect(row.style.color).toBe('var(--text-primary)');
    });

    const serviceUrl = calls.find((u) => u.includes('/admin/services?'));
    expect(serviceUrl).toContain('picker=1');
    expect(serviceUrl).toContain('search=termite+insp');
    expect(screen.getByText(WDO_PICKER_SUBTITLE)).toBeTruthy();
    expect(screen.getByTestId('member-termite-inspection-hint').textContent).toContain(MEMBER_TERMITE_INSPECTION_HINT);

    // Selecting WDO persists the verbatim service name, never the display-only subtitle.
    fireEvent.click(screen.getByRole('button', { name: /WDO Inspection Service/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('member-termite-inspection-hint')).toBeNull();
    });
    expect(screen.getByText('WDO Inspection Service')).toBeTruthy();
    expect(screen.queryByText(WDO_PICKER_SUBTITLE)).toBeNull();
  });

  it('does not show the member termite inspection hint for "termite bond" or "wdo"', async () => {
    installFetch([WDO_SVC]);
    render(<CreateAppointmentModal defaultDate="2026-12-05" onClose={vi.fn()} onCreated={vi.fn()} />);

    const input = screen.getByLabelText('Search services');
    fireEvent.change(input, { target: { value: 'termite bond' } });
    await waitFor(() => expect(screen.getByText('WDO Inspection Service')).toBeTruthy());
    expect(screen.queryByTestId('member-termite-inspection-hint')).toBeNull();

    fireEvent.change(input, { target: { value: 'wdo' } });
    await waitFor(() => expect(screen.getByText('WDO Inspection Service')).toBeTruthy());
    expect(screen.queryByTestId('member-termite-inspection-hint')).toBeNull();
  });

  it('shows a scroll cue when more than 4 services match', async () => {
    installFetch(EXTRA_SERVICES);
    render(<CreateAppointmentModal defaultDate="2026-12-05" onClose={vi.fn()} onCreated={vi.fn()} />);

    const input = screen.getByLabelText('Search services');
    fireEvent.change(input, { target: { value: 'termite' } });

    await waitFor(() => {
      expect(screen.getByText('5 matches — scroll list for more')).toBeTruthy();
    });
  });
});
