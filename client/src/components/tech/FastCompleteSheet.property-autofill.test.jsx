// @vitest-environment jsdom
// PR 3 (GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL): property-sized General Pest
// tanks, Taurus SC 0.4 fl oz/gal (0.03%) & 4x/yr EPA 53883-279 compliance guards,
// Crosscheck Plus <= 0.64 fl oz/gal EPA 10404-120 ceiling, unknown-size labeling,
// Mosquito/Fire Ant/Tick auto-fill, TopChoice EPA 432-1217 1x/12-month fail-closed guard,
// and explicit non-autofill for Termite/Rodent bait station cartridges.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { amountBox, productLine, sprayBothTanks, tapGallons, typeGallons } from './productLinesTestKit';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => <div role="dialog" aria-label="Tracer" /> }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => <div role="dialog" aria-label="Photo manager" /> }));

import { pickedFeetByStop, shownFeetByStop } from '../../lib/pest-tanks';
import FastCompleteSheet from './FastCompleteSheet';

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const PRODUCTS = [
  { id: 'tau', name: 'Taurus SC', epa_reg_number: '53883-279', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
  { id: 'cc', name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120', category: 'Insecticide', default_rate: '0.25-1', default_unit: 'fl_oz/gal' },
  { id: 'surf', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' },
  { id: 'poly', name: 'Suspend Polyzone', category: 'Insecticide', default_rate: '0.75-1.5', default_unit: 'fl_oz/gal' },
  { id: 'tekko', name: 'Tekko Pro IGR', category: 'IGR', default_rate: '1', default_unit: 'fl_oz/gal' },
  { id: 'topchoice', name: 'Topchoice Granular Insecticide', epa_reg_number: '101563-36', category: 'Insecticide', formulation: 'granular', default_rate_per_1000: '2', rate_unit: 'lb/1000sf' },
  { id: 'trelona', name: 'Trelona Compressed Termite Bait Cartridges', category: 'Termiticide', formulation: 'bait' },
];

function mockSheetRequest({
  service,
  defaultProducts = { source: 'none', products: [] },
  dosageHints = null,
  propertySizedAutofill = true,
  taurusYearly = { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 },
  topchoiceYearly = { count: 0, eligible: true, lastAppliedDate: null },
  lane = null,
  typedType = null,
  typedValues = {},
  registry = null,
  eligible = true,
} = {}) {
  return vi.fn(async (path) => {
    const clean = path.split('?')[0];
    if (clean.endsWith('/pest-recap/context')) {
      return {
        ok: true,
        eligible,
        reportFlow: !!service?.reportFlow,
        lane,
        typedType,
        service,
        products: PRODUCTS,
        dosageHints,
        taurusYearly,
        ...(propertySizedAutofill ? { propertySizedAutofill: true, ...(topchoiceYearly ? { topchoiceYearly } : {}) } : {}),
      };
    }
    if (clean.endsWith('/default-products')) return defaultProducts;
    if (clean.endsWith('/tech-rating-allowed')) return { allowed: true, firstVisit: false };
    if (clean.endsWith('/tech-tips')) return { available: false };
    if (clean.endsWith('/blog-posts')) return { available: false, posts: [] };
    if (clean.endsWith('/photos')) return { photos: [] };
    if (clean.endsWith('/treatment-zone')) return { enabled: false, treatmentZone: null };
    if (clean.endsWith('/property-map') && registry) return registry;
    if (clean.endsWith('/typed-facts')) {
      return { available: true, status: 'read', type: typedType, heard: {}, unclearFields: [], values: typedValues, stationRead: 'read', stationExceptions: [] };
    }
    if (clean === '/admin/schedule/generate-report') {
      return { report: 'WHAT WE FOUND\nStations checked.\n\nWHAT WE DID AND WHY\nService complete.' };
    }
    return {};
  });
}

describe('PR 3: GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL & EPA label guards', () => {
  test.each([[true], [false]])('opens on the size the Job tab showed, with property sizing on (%s) or off', async (propertySizedAutofill) => {
    shownFeetByStop.set('svc-picked', 400);
    try {
      const svc = { id: 'svc-picked', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', serviceKey: 'quarterly_pest', reportFlow: true, laneFlow: false, typedFlow: false, status: 'confirmed' };
      const request = mockSheetRequest({ service: svc, propertySizedAutofill, dosageHints: { homeSqft: 3200, homeSqftSource: 'lookup' } });
      render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);
      expect(await screen.findByRole('button', { name: 'LESCO Crosscheck Plus — 3½ gal · 2.19 fl oz' })).toBeTruthy();
    } finally {
      shownFeetByStop.clear();
    }
  });

  test('General Pest 3,200 sq ft home opens on its own Taurus and Crosscheck tanks with Taurus stamped 0.4 fl oz/gal (no false over-limit warning on 4th 0.03% visit)', async () => {
    const svc = {
      id: 'svc-gp6', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', serviceKey: 'quarterly_pest',
      reportFlow: true, laneFlow: false, typedFlow: false, status: 'confirmed',
    };
    const request = mockSheetRequest({
      service: svc,
      dosageHints: { homeSqft: 3200, homeSqftSource: 'lookup' },
      // 3 low-rate visits already applied this year -> 4th 0.03% fits (eligible=true), 0.06% does NOT fit (eligibleHigh=false).
      taurusYearly: { count: 3, high: 0, low: 3, eligible: true, eligibleHigh: false, year: 2026 },
    });

    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);

    expect(await screen.findByRole('button', { name: /^Taurus SC — ¾ gal/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^LESCO Crosscheck Plus — 2¼ gal/ })).toBeTruthy();
    // Must NOT falsely warn over-limit because rateInput='0.4' classifies the tank as 0.03%.
    expect(screen.queryByText(/Over the label's yearly Taurus limit/i)).toBeNull();

    expect(screen.getByRole('button', { name: 'Taurus SC — ¾ gal · 0.3 fl oz' })).toBeTruthy();
    expect(within(productLine('Taurus SC')).getByText('0.4 fl oz per gallon')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'LESCO Crosscheck Plus — 2¼ gal · 1.41 fl oz' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'LESCO 90/10 Nonionic Surfactant — 2¼ gal · 0.14 fl oz' })).toBeTruthy();

    // More gallons at the same mix is still 0.03%.
    typeGallons('Taurus SC', '8');
    expect(screen.getByRole('button', { name: 'Taurus SC — 8 gal · 3.2 fl oz' })).toBeTruthy();
    expect(screen.queryByText(/Over the label's yearly Taurus limit/i)).toBeNull();
  });

  test('new feet around the home move the planned gallons and leave the tapped ones', async () => {
    const svc = { id: 'svc-feet', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', serviceKey: 'quarterly_pest', reportFlow: true, laneFlow: false, typedFlow: false, status: 'confirmed' };
    render(<FastCompleteSheet service={svc} request={mockSheetRequest({ service: svc, dosageHints: { linearFtPerimeter: 240 } })} onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByRole('button', { name: 'Taurus SC — ¾ gal · 0.3 fl oz' });
    typeGallons('LESCO Crosscheck Plus', '6');
    fireEvent.change(screen.getByLabelText('Feet around home (estimate)'), { target: { value: '400' } });
    expect(screen.getByRole('button', { name: 'Taurus SC — 1¼ gal · 0.5 fl oz' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'LESCO Crosscheck Plus — 6 gal · 3.75 fl oz' })).toBeTruthy();
    shownFeetByStop.clear();
    pickedFeetByStop.clear();
  });

  test('a tap on a spray\'s amount opens its box; what is typed stands when the feet change, until gallons are tapped', async () => {
    const svc = { id: 'svc-typed', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', serviceKey: 'quarterly_pest', reportFlow: true, laneFlow: false, typedFlow: false, status: 'confirmed' };
    const base = mockSheetRequest({ service: svc, dosageHints: { linearFtPerimeter: 240 } });
    render(<FastCompleteSheet service={svc} request={base} onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByRole('button', { name: 'Taurus SC — ¾ gal · 0.3 fl oz' });
    expect(within(productLine('Taurus SC')).queryByLabelText('How much?')).toBeNull();
    fireEvent.click(within(productLine('Taurus SC')).getByRole('button', { name: 'Change amount' }));
    const box = within(productLine('Taurus SC')).getByLabelText('How much?');
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: '0.45' } });
    fireEvent.change(screen.getByLabelText('Feet around home (estimate)'), { target: { value: '400' } });
    expect(screen.getByRole('button', { name: 'Taurus SC — 0.45 fl oz' })).toBeTruthy();
    tapGallons('Taurus SC', '2');
    expect(screen.getByRole('button', { name: 'Taurus SC — 2 gal · 0.8 fl oz' })).toBeTruthy();
    shownFeetByStop.clear();
    pickedFeetByStop.clear();
  });

  test('a re-service records the amount typed on a spray, with no gallons and no made-up rate', async () => {
    const svc = { id: 'svc-typed-re', customerName: 'Pat Jones', serviceType: 'Pest Re-Service', serviceKey: 'pest_re_service', reportFlow: false, laneFlow: false, typedFlow: false, status: 'confirmed', isCallback: true };
    let sent = null;
    const base = mockSheetRequest({ service: svc, dosageHints: { homeSqft: 3200, homeSqftSource: 'lookup' } });
    const request = async (path, opts) => { if (!path.endsWith('/complete')) return base(path, opts); sent = JSON.parse(opts.body); return { success: true, serviceRecordId: 'rec-typed' }; };
    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByRole('button', { name: 'Taurus SC — How much?' });
    fireEvent.click(within(productLine('Taurus SC')).getByRole('button', { name: 'Change amount' }));
    fireEvent.change(within(productLine('Taurus SC')).getByLabelText('How much?'), { target: { value: '0.45' } });
    fireEvent.click(screen.getByRole('button', { name: 'Perimeter spray' }));
    fireEvent.click(screen.getByRole('button', { name: 'Ants' }));
    fireEvent.click(screen.getByRole('button', { name: 'Outside' }));
    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send and finish' }));
    await vi.waitFor(() => expect(sent).toBeTruthy());
    expect(sent.products.map((p) => [p.productId, p.totalAmount, p.amountUnit])).toEqual([['tau', 0.45, 'fl_oz']]);
    expect(sent.products[0]).not.toHaveProperty('sprayedGallons');
    expect(sent.products[0].rate ?? null).toBeNull();
  });

  test('General Pest perimeter_spray preserves fl_oz/gal rate unit on Taurus SC through warning check and submission', async () => {
    const svc = {
      id: 'svc-gp6-perim', customerName: 'Pat Jones', serviceType: 'Pest Re-Service', serviceKey: 'pest_re_service',
      reportFlow: false, laneFlow: false, typedFlow: false, status: 'confirmed', isCallback: true,
    };
    let submittedPayload = null;
    const baseReq = mockSheetRequest({
      service: svc,
      dosageHints: { homeSqft: 3200, homeSqftSource: 'lookup' },
      taurusYearly: { count: 3, high: 0, low: 3, eligible: true, eligibleHigh: false, year: 2026 },
    });
    const request = vi.fn(async (path, opts) => {
      if (path.endsWith('/complete')) {
        submittedPayload = JSON.parse(opts.body);
        return { success: true, serviceRecordId: 'rec-perim-6' };
      }
      return baseReq(path, opts);
    });

    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);

    // A re-service opens blank, whatever home size is on file.
    await screen.findByRole('button', { name: 'Taurus SC — How much?' });
    expect(screen.queryByLabelText(/Feet around home/)).toBeNull();
    sprayBothTanks();
    fireEvent.click(screen.getByRole('button', { name: 'Perimeter spray' }));
    // Even under perimeter_spray (where catalog prefill falls back to bare 'oz'), 0.4 fl_oz/gal MUST hold (no false over-limit warning).
    expect(screen.queryByText(/Over the label's yearly Taurus limit/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Ants' }));
    fireEvent.click(screen.getByRole('button', { name: 'Outside' }));
    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send and finish' }));
    await screen.findByText(/Saved|Completed|re-service saved/i).catch(() => null);
    expect(submittedPayload).toBeTruthy();
    const taurusLine = submittedPayload.products.find((p) => p.productId === 'tau');
    expect(taurusLine).toMatchObject({
      applicationMethod: 'perimeter_spray',
      totalAmount: 0.3,
      amountUnit: 'fl_oz',
      rate: 0.4,
      rateUnit: 'fl_oz/gal',
    });
    const ccLine = submittedPayload.products.find((p) => p.productId === 'cc');
    expect(ccLine).toMatchObject({
      applicationMethod: 'perimeter_spray',
      totalAmount: 1.25,
      amountUnit: 'fl_oz',
      rate: 0.625,
      rateUnit: 'fl_oz/gal',
    });
  });

  test('General Pest with unknown home size asks no feet, opens on the usual amounts and respects Taurus 4x/yr cap', async () => {
    const svc = {
      id: 'svc-gp-unk', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', serviceKey: 'quarterly_pest',
      reportFlow: true, laneFlow: false, typedFlow: false, status: 'confirmed',
    };
    const request = mockSheetRequest({
      service: svc,
      dosageHints: { homeSqft: null },
      taurusYearly: { count: 4, high: 0, low: 4, eligible: false, eligibleHigh: false, year: 2026 },
    });

    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);

    expect(await screen.findByText(/Skip Taurus: yearly label limit reached/)).toBeTruthy();
    expect(screen.queryByText('Linear feet missing')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Feet around the home' })).toBeNull();

    // Its Crosscheck and surfactant stay; the capped Taurus is not on the sheet.
    expect(screen.queryByRole('group', { name: 'Taurus SC' })).toBeNull();
    expect(screen.getByRole('button', { name: 'LESCO Crosscheck Plus — 2 gal · 1.25 fl oz' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'LESCO 90/10 Nonionic Surfactant — 2 gal · 0.13 fl oz' })).toBeTruthy();
  });

  test('Mosquito auto-fills editable Polyzone + Tekko Pro from treatable area; unknown area stays blank with clear label', async () => {
    const svc = {
      id: 'svc-m-auto', customerName: 'Pat Jones', serviceType: 'Monthly Mosquito Control Service', serviceKey: 'mosquito_monthly',
      reportFlow: true, laneFlow: true, laneKey: 'mosquito', typedFlow: false, status: 'confirmed',
    };
    const request = mockSheetRequest({
      service: svc,
      lane: 'mosquito',
      eligible: false,
      defaultProducts: {
        programKey: 'mosquito',
        matchedVisit: { visit: 1, reason: 'matched' },
        source: 'protocol_visit',
        products: [
          { id: 'poly', name: 'Suspend Polyzone', completionApplicationMethod: 'spot_treatment' },
          { id: 'tekko', name: 'Tekko Pro IGR', completionApplicationMethod: 'spot_treatment' },
        ],
      },
      dosageHints: { mosquitoAreaSqft: 3000, mosquitoAreaEstimated: true },
    });

    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);

    expect((await screen.findByRole('group', { name: 'Suspend Polyzone' }).then(() => amountBox('Suspend Polyzone'))).value).toBe('2.2');
    expect(amountBox('Tekko Pro IGR').value).toBe('2');
    expect(screen.getByTestId('product-sizing-badge').textContent).toContain('Auto · ~2 gal · 3,000 sq ft');

    // Editable in 1 tap: editing switches Auto badge to Custom, clearing removes Auto badge.
    fireEvent.change(amountBox('Suspend Polyzone'), { target: { value: '3' } });
    expect(amountBox('Suspend Polyzone').value).toBe('3');
    expect(screen.getByTestId('product-sizing-badge').textContent).toContain('Custom · ~2 gal · 3,000 sq ft');
    fireEvent.change(amountBox('Suspend Polyzone'), { target: { value: '' } });
    fireEvent.change(amountBox('Tekko Pro IGR'), { target: { value: '' } });
    expect(screen.queryByTestId('product-sizing-badge')).toBeNull();
    cleanup();

    // At 1,680 sq ft, displayed carrier volume (~1.1 gal) and product amounts (1.2 / 1.1 fl oz) stay strictly <= card rates.
    render(
      <FastCompleteSheet
        service={svc}
        request={mockSheetRequest({
          service: svc,
          lane: 'mosquito',
          eligible: false,
          defaultProducts: {
            programKey: 'mosquito',
            matchedVisit: { visit: 1, reason: 'matched' },
            source: 'protocol_visit',
            products: [
              { id: 'poly', name: 'Suspend Polyzone', completionApplicationMethod: 'spot_treatment' },
              { id: 'tekko', name: 'Tekko Pro IGR', completionApplicationMethod: 'spot_treatment' },
            ],
          },
          dosageHints: { mosquitoAreaSqft: 1680, mosquitoAreaEstimated: false },
        })}
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );
    expect((await screen.findByRole('group', { name: 'Suspend Polyzone' }).then(() => amountBox('Suspend Polyzone'))).value).toBe('1.2');
    expect(amountBox('Tekko Pro IGR').value).toBe('1.1');
    expect(screen.getByTestId('product-sizing-badge').textContent).toContain('Auto · ~1.1 gal · 1,680 sq ft');
  });

  test('Fire Ant TopChoice auto-fills ONLY when trailing 12-month EPA 432-1217 check is eligible, and fails closed when capped or unknown', async () => {
    const svc = {
      id: 'svc-fa-auto', customerName: 'Pat Jones', serviceType: 'Fire Ant Yard Treatment', serviceKey: 'fire_ant',
      reportFlow: true, laneFlow: true, laneKey: 'fire_ant', typedFlow: false, status: 'confirmed',
    };
    const defaultProducts = {
      programKey: 'pest',
      matchedVisit: { visit: 5, reason: 'fire_ant_service' },
      source: 'protocol_visit',
      products: [{ id: 'topchoice', name: 'Topchoice Granular Insecticide', completionApplicationMethod: 'granular_broadcast' }],
    };

    // Eligible (0 in last 12 months) -> auto-fills 10 lb for 5,000 sq ft.
    render(
      <FastCompleteSheet
        service={svc}
        request={mockSheetRequest({
          service: svc,
          lane: 'fire_ant',
          eligible: false,
          defaultProducts,
          dosageHints: { lawnSqft: 5000, lawnSqftEstimated: false },
          topchoiceYearly: { count: 0, eligible: true, lastAppliedDate: null },
        })}
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );
    expect((await screen.findByRole('group', { name: 'Topchoice Granular Insecticide' }).then(() => amountBox('Topchoice Granular Insecticide'))).value).toBe('10');
    expect(screen.queryByTestId('topchoice-limit-notice')).toBeNull();
    cleanup();

    // Capped (applied within last 12 months) -> leaves TopChoice BLANK and warns!
    render(
      <FastCompleteSheet
        service={svc}
        request={mockSheetRequest({
          service: svc,
          lane: 'fire_ant',
          eligible: false,
          defaultProducts,
          dosageHints: { lawnSqft: 5000, lawnSqftEstimated: false },
          topchoiceYearly: { count: 1, eligible: false, lastAppliedDate: '2026-06-15' },
        })}
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );
    expect((await screen.findByRole('group', { name: 'Topchoice Granular Insecticide' }).then(() => amountBox('Topchoice Granular Insecticide'))).value).toBe('');
    expect(screen.getByTestId('topchoice-limit-notice').textContent).toContain('2026-06-15');
    expect(screen.getByTestId('topchoice-limit-notice').textContent).toContain('EPA 101563-36');
    expect(screen.queryByRole('button', { name: /Use 10 lb/i })).toBeNull();
    cleanup();

    // Unknown history (topchoiceYearly omitted/null) -> fails closed (leaves blank + warns + hides 1-tap dose chip)!
    render(
      <FastCompleteSheet
        service={svc}
        request={mockSheetRequest({
          service: svc,
          lane: 'fire_ant',
          eligible: false,
          defaultProducts,
          dosageHints: { lawnSqft: 5000, lawnSqftEstimated: false },
          topchoiceYearly: null,
        })}
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );
    expect((await screen.findByRole('group', { name: 'Topchoice Granular Insecticide' }).then(() => amountBox('Topchoice Granular Insecticide'))).value).toBe('');
    expect(screen.getByTestId('topchoice-limit-notice').textContent).toContain('12-month history is unavailable');
    expect(screen.queryByRole('button', { name: /Use 10 lb/i })).toBeNull();
    cleanup();

    // Small treatment area (100 sq ft) -> auto-fills 0.2 lb (never 0.5 lb exceeding 2 lb / 1,000 sq ft).
    render(
      <FastCompleteSheet
        service={svc}
        request={mockSheetRequest({
          service: svc,
          lane: 'fire_ant',
          eligible: false,
          defaultProducts,
          dosageHints: { lawnSqft: 100, lawnSqftEstimated: true },
          topchoiceYearly: { count: 0, eligible: true, lastAppliedDate: null },
        })}
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );
    expect((await screen.findByRole('group', { name: 'Topchoice Granular Insecticide' }).then(() => amountBox('Topchoice Granular Insecticide'))).value).toBe('0.2');
    cleanup();

    // Tick autofill on small/intermediate lawns MUST floor from treated area (never exceed 0.5 fl oz / 1,000 sq ft).
    const tickSvc = {
      id: 'svc-tick-small', customerName: 'Pat Jones', serviceType: 'Tick Yard Treatment', serviceKey: 'tick_control',
      reportFlow: true, laneFlow: true, laneKey: 'tick', typedFlow: false, status: 'confirmed',
    };
    const tickDefaults = {
      programKey: 'pest',
      matchedVisit: { visit: 4, reason: 'tick_service' },
      source: 'protocol_visit',
      products: [{ id: 'cc', name: 'LESCO Crosscheck Plus', completionApplicationMethod: 'broadcast_spray' }],
    };
    render(
      <FastCompleteSheet
        service={tickSvc}
        request={mockSheetRequest({
          service: tickSvc,
          lane: 'tick',
          eligible: false,
          defaultProducts: tickDefaults,
          dosageHints: { lawnSqft: 100, lawnSqftEstimated: false },
        })}
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );
    expect((await screen.findByRole('group', { name: 'LESCO Crosscheck Plus' }).then(() => amountBox('LESCO Crosscheck Plus'))).value).toBe('0.05');
    cleanup();

    render(
      <FastCompleteSheet
        service={tickSvc}
        request={mockSheetRequest({
          service: tickSvc,
          lane: 'tick',
          eligible: false,
          defaultProducts: tickDefaults,
          dosageHints: { lawnSqft: 750, lawnSqftEstimated: false },
        })}
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );
    expect((await screen.findByRole('group', { name: 'LESCO Crosscheck Plus' }).then(() => amountBox('LESCO Crosscheck Plus'))).value).toBe('0.35');
  });

  test('Termite bait station cartridges NEVER auto-fill even when propertySizedAutofill is ON', async () => {
    const TERMITE_SCHEMA = {
      type: 'termite_bait_station',
      label: 'Termite Bait Station Inspection',
      fields: [
        { key: 'stations_checked', label: 'Stations checked', type: 'count', required: true },
        { key: 'termite_activity', label: 'Termite activity', type: 'select', required: true, options: ['None observed', 'Active termites present'] },
        { key: 'bait_consumption', label: 'Bait consumption', type: 'select', required: true, options: ['None — bait intact', 'Moderate feeding'] },
      ],
    };
    const svc = {
      id: 'svc-tb-noauto', customerName: 'Pat Jones', serviceType: 'Termite Monitoring', serviceKey: 'termite_monitoring',
      reportFlow: true, typedFlow: true, typedType: 'termite_bait_station', typedSchema: TERMITE_SCHEMA,
      stationsFlow: true, status: 'confirmed',
    };
    const station = (n) => ({ id: `st-${n}`, number: n, program: 'termite', label: null, geometryImage: { type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 }, staleMark: false });

    render(
      <FastCompleteSheet
        service={svc}
        request={mockSheetRequest({
          service: svc,
          typedType: 'termite_bait_station',
          typedValues: { termite_activity: 'None observed', bait_consumption: 'None — bait intact' },
          eligible: false,
          dosageHints: {
            homeSqft: 3200,
            stationBait: { productId: 'trelona', name: 'Trelona Compressed Termite Bait Cartridges', perStation: 2, unit: 'each', label: '2 cartridges / serviced station' },
          },
          registry: { available: true, stationsLoaded: true, stations: [station(1), station(2)] },
        })}
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );

    await screen.findByRole('button', { name: 'Generate AI report' });
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Checked stations.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    await screen.findByText('Report the customer will see');
    fireEvent.click(screen.getByRole('button', { name: 'Flag a station' }));
    fireEvent.click(screen.getByRole('button', { name: 'Station 1' }));

    const baitRegion = await screen.findByRole('region', { name: 'Bait used' });
    // Explicitly stays blank (manual entry or 1-tap chip only — never auto-filled).
    expect(within(baitRegion).getByLabelText('Trelona Compressed Termite Bait Cartridges').value).toBe('');
  });
});
