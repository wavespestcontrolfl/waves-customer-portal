// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));

import FastCompleteSheet from './FastCompleteSheet';
import BoraCareFastCompleteSection, {
  applyBoraCareHintsAutofill,
  buildBoraCareSubmissionPayload,
  createInitialBoraCareState,
  formatMixedSolutionReadout,
  normalizeBoraCareRows,
  rowQuantityInGallons,
} from './BoraCareFastCompleteSection';
import { isBoraCareFastCompleteEligible, reportFlowFields } from '../../lib/pest-fast-complete';
import { shouldOpenSpecialtyFastComplete } from '../../lib/dispatchCompletionRouting';
import { applyPropertySizedSpecialtyRows } from '../../lib/fast-complete-dosage';

function makeBoraCareRequest({ defaultProducts = [{ name: 'Bora-Care' }], hintsOverride = {} } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    const body = options?.body ? JSON.parse(options.body) : null;
    calls.push({ path, body });
    if (path.split('?')[0].endsWith('/pest-recap/context')) {
      return {
        ok: true,
        eligible: false,
        boraCare: true,
        reportFlow: true,
        service: {
          id: 'svc-bc-1',
          customerName: 'Jordan Miller',
          customerId: 'cust-1',
          propertyId: 'prop-1',
          catalogServiceId: 'cat-bc',
          serviceType: 'Bora-Care Wood Treatment Service',
          scheduledDate: '2026-12-19',
          address: { line1: '4120 Palm View Dr' },
          serviceKey: 'bora_care',
          status: 'on_site',
        },
        products: [
          { id: 'bc-1', name: 'Bora-Care', epa_reg: '64405-1', category: 'termiticide', default_rate: '1', default_unit: 'gal/gal' },
        ],
        dosageHints: {
          boraCare: {
            atticFloorSqFt: 1554,
            atticSource: 'accepted_estimate',
            estimatedConcentrateGal: 6.8,
            estimatedFinishedGal: 13.6,
            estimatedPurchaseGallons: 7,
            dilutionLabel: '1:1 mix',
            linkedEstimateStatus: 'accepted',
            ...hintsOverride,
          },
        },
      };
    }
    if (path.endsWith('/default-products')) {
      return {
        matchedVisit: { reason: 'bora_care', completionDefaultProducts: defaultProducts.map((p) => p.name) },
        products: defaultProducts,
        pickerProducts: [{ name: 'Bora-Care', productId: 'bc-1' }],
      };
    }
    if (path.endsWith('/tech-rating-allowed')) return { allowed: false, firstVisit: false };
    if (path.endsWith('/tech-tips')) return { available: false };
    if (path.split('?')[0].endsWith('/promises')) return { available: false, promises: [] };
    if (path.split('?')[0].endsWith('/blog-posts')) return { available: false, posts: [] };
    if (path.endsWith('/photos')) return { photos: [] };
    if (path.split('?')[0].endsWith('/treatment-zone')) return { enabled: false, treatmentZone: null };
    if (path === '/admin/schedule/generate-report') return { report: 'Applied Bora-Care borate wood treatment to accessible attic framing.' };
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  return { request, calls };
}

const BORA_SERVICE = {
  id: 'svc-bc-1',
  customerName: 'Jordan Miller',
  serviceType: 'Bora-Care Wood Treatment Service',
  address: '4120 Palm View Dr',
  timeLabel: '9:00 AM',
  reportFlow: true,
  boraCareFlow: true,
  laneFlow: false,
  typedFlow: false,
  traceEligible: false,
};

describe('Bora-Care Fast Complete routing, 1-tap concentrate chip & guards (owner 2026-12-19)', () => {
  beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('routes Bora-Care into FastCompleteSheet with boraCareFlow=true, laneFlow=false, and traceEligible=false', () => {
    const svc = {
      id: 'svc-bc-1',
      status: 'on_site',
      propertyId: 'prop-1',
      fastCompleteReportEnabled: true,
      boraCareFastCompleteEnabled: true,
      laneVoiceFillEnabled: false,
      completionProfile: { category: 'termite', serviceKey: 'bora_care', findingsType: null, projectBacked: false, requiresProject: false, companions: [] },
    };

    expect(isBoraCareFastCompleteEligible(svc)).toBe(true);
    expect(shouldOpenSpecialtyFastComplete(svc)).toBe(true);
    expect(reportFlowFields(svc)).toMatchObject({
      reportFlow: true,
      boraCareFlow: true,
      laneFlow: false,
      typedFlow: false,
      traceEligible: false,
    });
    expect(isBoraCareFastCompleteEligible({ ...svc, completionProfile: { ...svc.completionProfile, projectBacked: true } })).toBe(false);
    expect(isBoraCareFastCompleteEligible({ ...svc, completionProfile: { ...svc.completionProfile, companions: [{ type: 'rodent_bait' }] } })).toBe(false);
  });

  it('normalizes Bora-Care product rows from gal/gal to gal and never auto-multiplies 1 gal/gal by attic sq ft', () => {
    const rawRows = [
      { productId: 'bc-1', name: 'Bora-Care', epaReg: '64405-1', totalAmount: '', amountUnit: 'gal/gal', rateInput: '1', rateUnit: 'gal/gal' },
    ];
    const normalized = normalizeBoraCareRows(rawRows);
    expect(normalized[0].amountUnit).toBe('gal');
    expect(normalized[0].totalAmount).toBe('');

    const afterSpecialtyAutofill = applyPropertySizedSpecialtyRows(normalized, {
      programKey: 'termite',
      visitReason: 'bora_care',
      dosageHints: { homeSqft: 1554, boraCare: { atticFloorSqFt: 1554, estimatedConcentrateGal: 6.8 } },
    });
    expect(afterSpecialtyAutofill[0].totalAmount).toBe('');
    expect(afterSpecialtyAutofill[0].amountUnit).toBe('gal');
  });

  it('auto-fills editable attic sq ft and preventative dilution once without overwriting tech edits, and converts active row units cleanly', () => {
    const initial = createInitialBoraCareState();
    const prevHints = {
      atticFloorSqFt: 1800,
      atticSource: 'accepted_estimate',
      estimatedConcentrateGal: 2,
      dilutionLabel: '5:1 mix',
      linkedEstimateStatus: 'accepted',
    };
    const filled = applyBoraCareHintsAutofill(initial, prevHints);
    expect(filled.atticFloorSqFt).toBe('1800');
    expect(filled.dilutionLabel).toBe('5:1 mix');
    expect(filled.concentrateGal).toBe('');

    const edited = { ...filled, atticFloorSqFt: '1850', atticTouched: true, dilutionLabel: '2:1 mix', dilutionTouched: true };
    const reapplied = applyBoraCareHintsAutofill(edited, { atticFloorSqFt: 1400, dilutionLabel: '1:1 mix' });
    expect(reapplied.atticFloorSqFt).toBe('1850');
    expect(reapplied.dilutionLabel).toBe('2:1 mix');

    // Active product row is authoritative and converts units explicitly; inactive rows yield null
    expect(rowQuantityInGallons({ active: true, totalAmount: 256, amountUnit: 'fl_oz' })).toBe(2);
    expect(rowQuantityInGallons({ active: false, totalAmount: 6, amountUnit: 'gal' })).toBeNull();
    const fromFlOz = buildBoraCareSubmissionPayload(
      { ...filled, concentrateGal: '99' },
      [{ productId: 'bc-1', name: 'Bora-Care', active: true, totalAmount: '256', amountUnit: 'fl_oz' }],
    );
    expect(fromFlOz.concentrateAppliedGal).toBe(2);
    const fromInactive = buildBoraCareSubmissionPayload(
      { ...filled, concentrateGal: '6.8' },
      [{ productId: 'bc-1', name: 'Bora-Care', active: false, totalAmount: '6.8', amountUnit: 'gal' }],
    );
    expect(fromInactive.concentrateAppliedGal).toBeUndefined();
    const fromRemoved = buildBoraCareSubmissionPayload(
      { ...filled, concentrateGal: '6.8' },
      [{ productId: 'other-1', name: 'Demand CS', active: true, totalAmount: '1.5', amountUnit: 'fl_oz' }],
    );
    expect(fromRemoved.concentrateAppliedGal).toBeUndefined();
  });

  it('hides the 1-tap concentrate chip when estimate is unaccepted and shows live mixed-solution readout', () => {
    const state = { ...createInitialBoraCareState(), atticFloorSqFt: '1521', concentrateGal: '6.66' };
    const unacceptedHints = {
      atticFloorSqFt: 1500,
      atticSource: 'property_lookup',
      estimatedConcentrateGal: null,
      linkedEstimateStatus: 'viewed',
      unacceptedEstimateAtticSqFt: 1521,
    };

    render(
      <BoraCareFastCompleteSection
        state={state}
        hints={unacceptedHints}
        onChange={() => {}}
        onConcentrateChange={() => {}}
      />,
    );

    expect(screen.queryByRole('button', { name: /gal estimate/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('boracare-mixed-readout')).toHaveTextContent('6.66 gal concentrate + 6.66 gal water = 13.32 gal mixed (1:1)');
    expect(formatMixedSolutionReadout('2', '5:1 mix')).toBe('2 gal concentrate + 10 gal water = 12 gal mixed (5:1)');
  });

  it('wires selected Bora-Care dilution, method, target, and areas into report writer, draft staleness, and application rows with ZERO AI voice-fill calls', async () => {
    const { request, calls } = makeBoraCareRequest();

    render(
      <FastCompleteSheet
        service={BORA_SERVICE}
        request={request}
        voiceFillEnabled
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );

    const atticInput = await screen.findByLabelText('Attic floor area (sq ft)');
    await waitFor(() => expect(atticInput).toHaveValue(1554));

    fireEvent.click(screen.getByRole('button', { name: 'Use 6.8 gal estimate' }));
    fireEvent.click(screen.getByRole('button', { name: '2:1 mix' }));
    fireEvent.click(screen.getByRole('button', { name: 'Wood injection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Drywood termites' }));
    fireEvent.click(screen.getByRole('button', { name: 'Attic trusses & rafters' }));
    fireEvent.click(screen.getByRole('button', { name: 'Attic access hatch' }));
    fireEvent.change(screen.getByLabelText(/Tell me about the visit/i), {
      target: { value: 'Treated accessible attic framing with 2:1 Bora-Care.' },
    });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    const sendBtn = await screen.findByRole('button', { name: 'Complete & send' });
    await waitFor(() => expect(sendBtn.disabled).toBe(false));

    // Verify writer received Bora-Care method, dilution rate, target, areas, and boraCare object
    const genCall = calls.find((c) => c.path === '/admin/schedule/generate-report');
    expect(genCall.body.boraCare).toMatchObject({
      atticFloorSqFt: 1554,
      concentrateAppliedGal: 6.8,
      dilutionLabel: '2:1 mix',
      applicationMethod: 'wood_injection',
      targetOrganism: 'Drywood termites',
    });
    expect(genCall.body.products[0]).toMatchObject({
      productId: 'bc-1',
      applicationMethod: 'wood_injection',
      rate: 0.5,
      rateUnit: 'gal/gal',
      targets: ['Drywood termites'],
      applicationArea: 'Attic trusses & rafters',
    });

    fireEvent.click(sendBtn);
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/complete'))).toBe(true));

    // ZERO paid AI voice-fill endpoints called ($0/mo guard)
    expect(calls.filter((c) => /voice-facts|voice-fill|lane-voice|product-voice|one-breath/i.test(c.path))).toEqual([]);

    const completeCall = calls.find((c) => c.path.endsWith('/complete'));
    expect(completeCall.body.boraCare).toMatchObject({
      atticFloorSqFt: 1554,
      concentrateAppliedGal: 6.8,
      dilutionLabel: '2:1 mix',
      applicationMethod: 'wood_injection',
      targetOrganism: 'Drywood termites',
      treatedAreas: ['Attic trusses & rafters'],
      noticeLocation: 'Attic access hatch',
    });
    expect(completeCall.body.products).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          productId: 'bc-1',
          totalAmount: 6.8,
          amountUnit: 'gal',
          applicationMethod: 'wood_injection',
          rate: 0.5,
          rateUnit: 'gal/gal',
          targets: ['Drywood termites'],
          applicationArea: 'Attic trusses & rafters',
        }),
      ]),
    );
  });

  it('fallback Bora-Care row creation (when protocol defaults are empty) opens Edit amounts without crashing and syncs edits back to concentrate', async () => {
    const { request } = makeBoraCareRequest({ defaultProducts: [] });

    render(
      <FastCompleteSheet
        service={BORA_SERVICE}
        request={request}
        voiceFillEnabled={false}
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );

    await screen.findByLabelText('Attic floor area (sq ft)');
    fireEvent.click(screen.getByRole('button', { name: 'Use 6.8 gal estimate' }));

    // Opening Edit amounts must NOT throw UNIT_CHOICES[row.dimension].map()
    const editBtn = await screen.findByRole('button', { name: /Edit amounts/i });
    fireEvent.click(editBtn);
    const amountInput = await screen.findByLabelText('Bora-Care');
    expect(amountInput).toHaveValue(6.8);
    // Changing the amount inside Edit amounts syncs back to the Concentrate field
    fireEvent.change(amountInput, { target: { value: '5.5' } });
    await waitFor(() => expect(screen.getByLabelText('Concentrate used (gal)')).toHaveValue(5.5));
  });
});
