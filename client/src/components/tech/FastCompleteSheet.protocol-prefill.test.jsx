// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { amountBox, openLine, unitBox } from './productLinesTestKit';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => <div role="dialog" aria-label="Tracer" /> }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => <div role="dialog" aria-label="Photo manager" /> }));

import FastCompleteSheet from './FastCompleteSheet';
import { keepVisitRates } from '../../lib/visit-rates';
import { forgetProductPhotos } from '../../lib/productPhotos';

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const PRODUCTS = [
  { id: 'tau', name: 'Taurus SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
  { id: 'cc', name: 'LESCO Crosscheck Plus', category: 'Insecticide', default_rate: '0.25-1', default_unit: 'fl_oz/gal' },
  { id: 'surf', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' },
  { id: 'poly', name: 'Suspend Polyzone', category: 'Insecticide', default_rate: '0.75-1.5', default_unit: 'fl_oz/gal' },
  { id: 'tekko', name: 'Tekko Pro IGR', category: 'IGR', default_rate: '1', default_unit: 'fl_oz/gal' },
  { id: 'topchoice', name: 'Topchoice Granular Insecticide', category: 'Insecticide', formulation: 'granular', default_rate_per_1000: '2', rate_unit: 'lb/1000sf' },
  { id: 'delta', name: 'Delta Dust', category: 'Insecticide', formulation: 'dust' },
  { id: 'antapex', name: 'Atticus Antapex WSG', category: 'Insecticide', default_rate: '10-30', default_unit: 'g/gal' },
  { id: 'trelona', name: 'Trelona Compressed Termite Bait Cartridges', category: 'Termiticide', formulation: 'bait' },
];

function mockSheetRequest({
  service, defaultProducts = { source: 'none', products: [] }, dosageHints = null,
  lane = null, typedType = null, typedValues = {}, registry = null, eligible = true, onComplete = null,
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
        taurusYearly: { count: 0, high: 0, low: 0, eligible: true, year: 2026 },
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
    if (clean.endsWith('/complete') && onComplete) return onComplete();
    return {};
  });
}

describe('FastCompleteSheet protocol prefill & 1-tap dosage helpers', () => {
  test('Mosquito seeds Polyzone + Tekko Pro with blank amounts and 1-tap estimated dosage chips', async () => {
    const svc = {
      id: 'svc-m1', customerName: 'Pat Jones', serviceType: 'Monthly Mosquito Control Service', serviceKey: 'mosquito_monthly',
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

    const polyInput = await screen.findByRole('group', { name: 'Suspend Polyzone' }).then(() => amountBox('Suspend Polyzone'));
    expect(polyInput.value).toBe('');
    expect(amountBox('Tekko Pro IGR').value).toBe('');

    openLine('Suspend Polyzone');
    const polyChip = screen.getByRole('button', { name: 'Use 2.2 fl oz · ~2 gal · 3,000 sq ft (estimate)' });
    fireEvent.click(polyChip);
    expect(amountBox('Suspend Polyzone').value).toBe('2.2');
    expect(unitBox('Suspend Polyzone').value).toBe('fl_oz');

    openLine('Tekko Pro IGR');
    fireEvent.click(screen.getByRole('button', { name: 'Use 2 fl oz · ~2 gal · 3,000 sq ft (estimate)' }));
    expect(amountBox('Tekko Pro IGR').value).toBe('2');
  });

  test.each([
    ['opens on that card', true, ['Suspend Polyzone'], ['LESCO Crosscheck Plus', 'Taurus SC']],
    ['keeps the house mix when no pest was named', false, ['LESCO Crosscheck Plus', 'Taurus SC'], ['Suspend Polyzone']],
  ])('a re-service booked for a named pest: %s', async (_name, named, shown, absent) => {
    const svc = { id: `svc-rs-${shown.length}`, customerName: 'Pat Jones', serviceType: 'Pest Control Re-Service', serviceKey: 'pest_re_service', isCallback: true, reportFlow: true, status: 'confirmed' };
    const request = mockSheetRequest({ service: svc, defaultProducts: named
      ? { programKey: 'pest', matchedVisit: { visit: 7, reason: 'reservice_spiders' }, source: 'protocol_visit', products: [{ id: 'poly', name: 'Suspend Polyzone', completionApplicationMethod: 'spot_treatment' }] }
      : { programKey: 'pest', matchedVisit: { visit: 1, reason: 'general_pest' }, source: 'none', products: [] } });
    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);
    for (const name of shown) expect((await screen.findAllByText(new RegExp(name))).length).toBeGreaterThan(0);
    for (const name of absent) expect(screen.queryByText(new RegExp(name))).toBeNull();
  });

  test('Fire Ant (pest v5) seeds Topchoice Granular with blank amount and 1-tap lawn dosage chip', async () => {
    const svc = {
      id: 'svc-fa', customerName: 'Pat Jones', serviceType: 'Fire Ant Yard Treatment', serviceKey: 'fire_ant',
      reportFlow: true, laneFlow: true, laneKey: 'fire_ant', typedFlow: false, status: 'confirmed',
    };
    const request = mockSheetRequest({
      service: svc,
      lane: 'fire_ant',
      eligible: false,
      defaultProducts: {
        programKey: 'pest',
        matchedVisit: { visit: 5, reason: 'fire_ant_service' },
        source: 'protocol_visit',
        products: [{ id: 'topchoice', name: 'Topchoice Granular Insecticide', completionApplicationMethod: 'granular_broadcast' }],
      },
      dosageHints: { lawnSqft: 5000, lawnSqftEstimated: false },
    });

    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);

    const topInput = await screen.findByRole('group', { name: 'Topchoice Granular Insecticide' }).then(() => amountBox('Topchoice Granular Insecticide'));
    expect(topInput.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Use 10 lb · 2 lb/1k · 5,000 sq ft' }));
    expect(amountBox('Topchoice Granular Insecticide').value).toBe('10');
    expect(within(screen.getByRole('group', { name: 'Topchoice Granular Insecticide' })).getByText('lb')).toBeTruthy();
  });

  test('Bee/Wasp lists the products on its card, off until they are tapped', async () => {
    const svc = {
      id: 'svc-bw', customerName: 'Pat Jones', serviceType: 'Bee / Wasp Nest Removal', serviceKey: 'bee_wasp_removal',
      reportFlow: true, laneFlow: true, laneKey: 'bee_wasp', typedFlow: false, status: 'confirmed',
    };
    const request = mockSheetRequest({
      service: svc,
      lane: 'bee_wasp',
      eligible: false,
      defaultProducts: {
        programKey: 'bee_wasp',
        matchedVisit: { visit: 1, reason: 'bee_wasp' },
        source: 'none',
        products: [],
        pickerProducts: [
          { id: 'antapex', name: 'Atticus Antapex WSG', completionApplicationMethod: 'spot_treatment', cardStartRate: 30 },
        ],
      },
    });

    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Atticus Antapex WSG — not used' }));
    expect(screen.queryByRole('button', { name: 'Atticus Antapex WSG — not used' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^\+ Atticus/ })).toBeNull();
  });

  test('a spider re-service opens with nothing recorded, and a tapped product is recorded alone at the strength mixed', async () => {
    const svc = {
      id: 'svc-spider', customerName: 'Pat Jones', serviceType: 'Pest Control Re-Service', serviceKey: 'pest_re_service', status: 'confirmed',
    };
    const pick = (id, name, cardStartRate) => ({ id, name, cardStartRate, completionApplicationMethod: 'spot_treatment' });
    const request = mockSheetRequest({
      service: svc,
      defaultProducts: {
        programKey: 'pest', matchedVisit: { visit: 7, reason: 'reservice_spiders' }, source: 'none', products: [],
        pickerProducts: [pick('poly', 'Suspend Polyzone', 0.75), pick('cc', 'LESCO Crosscheck Plus', 0.33)],
      },
    });
    keepVisitRates('svc-spider', { poly: { label: 'High', amount: 1.5, unit: 'fl_oz', per: 'gallon' } }, true);
    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);

    const pill = await screen.findByRole('button', { name: '+ Suspend Polyzone' });
    expect(screen.queryByRole('group', { name: 'Suspend Polyzone' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'LESCO Crosscheck Plus' })).toBeNull();
    fireEvent.click(pill);
    expect(screen.getByRole('group', { name: 'Suspend Polyzone' })).toBeTruthy();
    const line = screen.getByRole('group', { name: 'Suspend Polyzone' });
    expect(line.textContent).toContain('1.5 fl oz per gallon');
    fireEvent.click(within(line).getByRole('button', { name: /^1( gal)?$/ }));
    expect(screen.getByRole('group', { name: 'Suspend Polyzone' }).textContent).toContain('1 gal · 1.5 fl oz');
    expect(screen.queryByRole('group', { name: 'LESCO Crosscheck Plus' })).toBeNull();
    expect(screen.getByRole('button', { name: '+ LESCO Crosscheck Plus' })).toBeTruthy();
  });

  test('a re-service\'s + buttons show each product\'s picture', async () => {
    forgetProductPhotos();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ photos: { cc: 'https://signed.example/cc' } }) })));
    try {
      const svc = { id: 'svc-pics', customerName: 'Pat Jones', serviceType: 'Pest Control Re-Service', serviceKey: 'pest_re_service', status: 'confirmed' };
      const pick = { id: 'cc', name: 'LESCO Crosscheck Plus', cardStartRate: '', completionApplicationMethod: 'spot_treatment' };
      const request = mockSheetRequest({
        service: svc,
        defaultProducts: { programKey: 'pest', matchedVisit: { visit: 8, reason: 'reservice_ants' }, source: 'none', products: [], cardRates: [pick], pickerProducts: [pick] },
      });
      render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);
      const button = await screen.findByRole('button', { name: '+ LESCO Crosscheck Plus' });
      await waitFor(() => expect(button.querySelector('img')?.getAttribute('src')).toBe('https://signed.example/cc'));
    } finally {
      vi.unstubAllGlobals();
      forgetProductPhotos();
    }
  });

  test('on a phone a re-service\'s own product is the first card, once, and a tap brings its card strength', async () => {
    const width = window.innerWidth;
    window.innerWidth = 390;
    try {
      const svc = { id: 'svc-cards', customerName: 'Pat Jones', serviceType: 'Pest Control Re-Service', serviceKey: 'pest_re_service', status: 'confirmed' };
      const pick = { id: 'cc', name: 'LESCO Crosscheck Plus', cardStartRate: 0.33, completionApplicationMethod: 'spot_treatment' };
      const request = mockSheetRequest({
        service: svc,
        defaultProducts: { programKey: 'pest', matchedVisit: { visit: 8, reason: 'reservice_ants' }, source: 'none', products: [], cardRates: [pick], pickerProducts: [pick] },
      });
      render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);
      const card = await screen.findByRole('group', { name: 'LESCO Crosscheck Plus' });
      expect(screen.queryByRole('button', { name: '+ LESCO Crosscheck Plus' })).toBeNull();
      expect(document.querySelector('.tech-product-line')).toBe(card);
      fireEvent.click(within(card).getByRole('button', { name: /not used/ }));
      expect((await screen.findByRole('group', { name: 'LESCO Crosscheck Plus' })).textContent).toContain('0.33 fl oz per gallon');
    } finally {
      window.innerWidth = width;
    }
  });

  test('a mound drench is never recorded at the mix for around the home: blank until the mix sheet says which mound', async () => {
    const drench = { id: 'cc', name: 'LESCO Crosscheck Plus', cardStartRate: '', completionApplicationMethod: 'spot_treatment' };
    const openAnts = async (id) => {
      const svc = { id, customerName: 'Pat Jones', serviceType: 'Pest Control Re-Service', serviceKey: 'pest_re_service', status: 'confirmed' };
      const request = mockSheetRequest({
        service: svc,
        defaultProducts: { programKey: 'pest', matchedVisit: { visit: 8, reason: 'reservice_ants' }, source: 'none', products: [], cardRates: [drench], pickerProducts: [drench] },
      });
      render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);
      fireEvent.click(await screen.findByRole('button', { name: '+ LESCO Crosscheck Plus' }));
      return screen.getByRole('group', { name: 'LESCO Crosscheck Plus' });
    };
    const blank = await openAnts('svc-mound-1');
    expect(within(blank).queryByText(/per gallon/)).toBeNull();
    expect(within(blank).getByLabelText('How much?').value).toBe('');
    cleanup();

    keepVisitRates('svc-mound-2', { cc: { label: 'Over 12 in', amount: 0.5, unit: 'fl_oz', per: 'gallon' } }, true);
    const big = await openAnts('svc-mound-2');
    fireEvent.click(within(big).getByRole('button', { name: /^2( gal)?$/ }));
    expect(screen.getByRole('group', { name: 'LESCO Crosscheck Plus' }).textContent).toContain('2 gal · 1 fl oz');
  });

  test('explicitly blank cardStartRate leaves seeded and picker tank rate blank instead of catalog band floor', async () => {
    const svc = {
      id: 'svc-bb', customerName: 'Pat Jones', serviceType: 'Bed Bug Treatment', serviceKey: 'bed_bug_treatment',
      reportFlow: true, laneFlow: true, laneKey: 'bed_bug', typedFlow: false, status: 'confirmed',
    };
    const request = mockSheetRequest({
      service: svc,
      lane: 'bed_bug',
      eligible: false,
      defaultProducts: {
        programKey: 'bed_bug',
        matchedVisit: { visit: 1, reason: 'bed_bug' },
        source: 'protocol_visit',
        products: [{ id: 'antapex', name: 'Atticus Antapex WSG', completionApplicationMethod: 'spot_treatment' }],
        cardRates: [{ id: 'antapex', cardStartRate: '', completionApplicationMethod: 'spot_treatment' }],
        pickerProducts: [{ id: 'delta', name: 'Delta Dust', cardStartRate: '' }],
      },
    });

    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);

    const line = await screen.findByRole('group', { name: 'Atticus Antapex WSG' });
    expect(within(line).queryByText(/per gallon/)).toBeNull();
    expect(within(line).getByLabelText('How much?').value).toBe('');
  });

  test('Bait station auto-adds stationBait once on serviced/activity and respects manual removal', async () => {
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
      id: 'svc-tb', customerName: 'Pat Jones', serviceType: 'Termite Monitoring', serviceKey: 'termite_monitoring',
      reportFlow: true, typedFlow: true, typedType: 'termite_bait_station', typedSchema: TERMITE_SCHEMA,
      stationsFlow: true, status: 'confirmed',
    };
    const station = (n) => ({ id: `st-${n}`, number: n, program: 'termite', label: null, geometryImage: { type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 }, staleMark: false });
    let rejectComplete;
    const request = mockSheetRequest({
      service: svc,
      typedType: 'termite_bait_station',
      typedValues: { termite_activity: 'None observed', bait_consumption: 'None — bait intact' },
      eligible: false,
      dosageHints: {
        stationBait: { productId: 'trelona', name: 'Trelona Compressed Termite Bait Cartridges', perStation: 2, unit: 'each', label: '2 cartridges / serviced station' },
      },
      registry: { available: true, stationsLoaded: true, stations: [station(1), station(2)] },
      onComplete: () => new Promise((_, reject) => { rejectComplete = reject; }),
    });

    render(<FastCompleteSheet service={svc} request={request} onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByRole('button', { name: 'Generate AI report' });

    // No bait row seeded while both stations start clean.
    expect(screen.queryByLabelText('Trelona Compressed Termite Bait Cartridges')).toBeNull();

    // Generate the report so the Bait stations card is shown, then flag Station 1 -> bait auto-adds.
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Checked stations.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    await screen.findByText('Report the customer will see');

    fireEvent.click(screen.getByRole('button', { name: 'Flag a station' }));
    fireEvent.click(screen.getByRole('button', { name: 'Station 1' }));

    const baitRegion = await screen.findByRole('region', { name: 'Bait used' });
    const baitInput = within(baitRegion).getByLabelText('Trelona Compressed Termite Bait Cartridges');
    expect(baitInput.value).toBe('');
    fireEvent.click(within(baitRegion).getByRole('button', { name: 'Use 2 each · 1 serviced/active × 2' }));
    expect(within(baitRegion).getByLabelText('Trelona Compressed Termite Bait Cartridges').value).toBe('2');

    // Locking the submission disables Bait used amount/unit/chip/Remove controls.
    fireEvent.click(screen.getByRole('button', { name: 'Rewrite' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send and finish' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Send and finish' }));
    await waitFor(() => expect(within(baitRegion).getByRole('button', { name: 'Remove' }).disabled).toBe(true));
    expect(within(baitRegion).getByLabelText('Trelona Compressed Termite Bait Cartridges').disabled).toBe(true);
    expect(within(baitRegion).getByLabelText('Unit for Trelona Compressed Termite Bait Cartridges').disabled).toBe(true);
    expect(within(baitRegion).getByRole('button', { name: 'Use 2 each · 1 serviced/active × 2' }).disabled).toBe(true);

    rejectComplete(Object.assign(new Error('Validation error'), { status: 422 }));
    await waitFor(() => expect(within(baitRegion).getByRole('button', { name: 'Remove' }).disabled).toBe(false));

    // Removing the bait row keeps it removed even if Station 2 is also flagged.
    fireEvent.click(within(baitRegion).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Bait used' })).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Flag a station' }));
    fireEvent.click(screen.getByRole('button', { name: 'Station 2' }));
    expect(screen.queryByRole('region', { name: 'Bait used' })).toBeNull();
  });
});
