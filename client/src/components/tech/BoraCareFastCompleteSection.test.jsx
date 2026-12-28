// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));

import FastCompleteSheet from './FastCompleteSheet';
import {
  applyBoraCareHintsAutofill,
  buildBoraCareSubmissionPayload,
  createInitialBoraCareState,
  normalizeBoraCareRows,
  plannedMixGallons,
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
            mixGalPerAtticSqFt: 13.6 / 1554,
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

const line = (name) => screen.getByRole('group', { name });
const tapMix = (strength) => fireEvent.click(within(line('Bora-Care')).getByRole('button', { name: strength }));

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

  it('plans the gallons of mix from the attic floor, follows a corrected size, and uses the estimate when no attic is on file', () => {
    const hints = { mixGalPerAtticSqFt: 13.6 / 1554, estimatedFinishedGal: 13.6 };
    expect(plannedMixGallons({ atticFloorSqFt: '1554' }, hints)).toBe(13.6);
    expect(plannedMixGallons({ atticFloorSqFt: '3108' }, hints)).toBe(27.2);
    expect(plannedMixGallons({ atticFloorSqFt: '' }, hints)).toBe(13.6);
    // Sold by its wood: the estimate's gallons, whatever attic size is on file.
    expect(plannedMixGallons({ atticFloorSqFt: '1400' }, { mixGalPerAtticSqFt: null, estimatedFinishedGal: 8 })).toBe(8);
    expect(plannedMixGallons({ atticFloorSqFt: '' }, { mixGalPerAtticSqFt: 0.00875 })).toBeNull();
  });

  it('opens with Bora-Care on at the planned gallons, asks for no pest, place or method, and sends the mix to the report writer and the application rows with ZERO AI voice-fill calls', async () => {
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

    const atticInput = await screen.findByLabelText('Attic floor, sq ft (estimate)');
    await waitFor(() => expect(atticInput).toHaveValue(1554));

    expect(within(line('Bora-Care')).getByText('13.6 gal mixed')).toBeInTheDocument();
    expect(screen.getByText('6.8 gal Bora-Care + 6.8 gal water')).toBeInTheDocument();
    for (const gone of ['Drywood termites', 'Attic trusses & rafters', 'Wood injection', 'Painted or sealed wood']) expect(screen.queryByRole('button', { name: gone })).toBeNull();
    expect(screen.queryByRole('button', { name: '12' })).toBeNull();
    // Every strength is offered, with the estimate's picked.
    const strengths = within(line('Water to Bora-Care')).getAllByRole('button');
    expect(strengths.map((chip) => [chip.textContent, chip.getAttribute('aria-pressed')])).toEqual([['1:1', 'true'], ['2:1', 'false'], ['3:1', 'false'], ['5:1', 'false']]);
    tapMix('2:1');
    // The gallons of mix stay and the Bora-Care in them follows the strength.
    expect(screen.getByText('4.53 gal Bora-Care + 9.07 gal water')).toBeInTheDocument();
    fireEvent.click(within(line('Notice posted')).getByRole('button', { name: 'Attic access hatch' }));
    fireEvent.change(screen.getByLabelText(/Tell me about the visit/i), {
      target: { value: 'Treated accessible attic framing with 2:1 Bora-Care.' },
    });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    const sendBtn = await screen.findByRole('button', { name: 'Send and finish' });
    await waitFor(() => expect(sendBtn.disabled).toBe(false));

    // Verify writer received Bora-Care method, dilution rate, target, areas, and boraCare object
    const genCall = calls.find((c) => c.path === '/admin/schedule/generate-report');
    expect(genCall.body.boraCare).toMatchObject({
      atticFloorSqFt: 1554,
      concentrateAppliedGal: 4.53,
      finishedSolutionGal: 13.6,
      dilutionLabel: '2:1 mix',
      applicationMethod: 'wood_spray',
    });
    expect(genCall.body.products[0]).toMatchObject({
      productId: 'bc-1',
      applicationMethod: 'wood_spray',
      rate: 0.5,
      rateUnit: 'gal/gal',
    });

    fireEvent.click(sendBtn);
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/complete'))).toBe(true));

    // ZERO paid AI voice-fill endpoints called ($0/mo guard)
    expect(calls.filter((c) => /voice-facts|voice-fill|lane-voice|product-voice|one-breath/i.test(c.path))).toEqual([]);

    const completeCall = calls.find((c) => c.path.endsWith('/complete'));
    expect(completeCall.body.boraCare).toMatchObject({
      atticFloorSqFt: 1554,
      concentrateAppliedGal: 4.53,
      finishedSolutionGal: 13.6,
      dilutionLabel: '2:1 mix',
      applicationMethod: 'wood_spray',
      noticeLocation: 'Attic access hatch',
    });
    expect(completeCall.body.products).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          productId: 'bc-1',
          totalAmount: 4.533,
          amountUnit: 'gal',
          applicationMethod: 'wood_spray',
          rate: 0.5,
          rateUnit: 'gal/gal',
        }),
      ]),
    );
  });

  it('with no product on the card Bora-Care is still on, once; its amount opens for typing, and a tap on it takes it off', async () => {
    const { request } = makeBoraCareRequest({ defaultProducts: [] });
    render(<FastCompleteSheet service={BORA_SERVICE} request={request} voiceFillEnabled={false} onClose={() => {}} onCompleted={() => {}} />);

    await screen.findByLabelText('Attic floor, sq ft (estimate)');
    // Its own line is the only place it is asked for.
    expect(screen.queryByRole('button', { name: '+ Bora-Care' })).toBeNull();
    expect(screen.getAllByRole('group', { name: 'Bora-Care' })).toHaveLength(1);
    fireEvent.click(within(line('Bora-Care')).getByRole('button', { name: 'Change amount' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Gallons of mix sprayed' }), { target: { value: '11' } });
    expect(screen.getByText('5.5 gal Bora-Care + 5.5 gal water')).toBeInTheDocument();
    fireEvent.click(within(line('Bora-Care')).getAllByRole('button')[0]);
    expect(within(line('Bora-Care')).getByText('Not used')).toBeInTheDocument();
    fireEvent.click(within(line('Bora-Care')).getAllByRole('button')[0]);
    expect(within(line('Bora-Care')).getByText('11 gal mixed')).toBeInTheDocument();
  });

  it('an attic size nobody confirmed says it is an estimate until the technician types one', async () => {
    const { request } = makeBoraCareRequest({ hintsOverride: { mixGalPerAtticSqFt: 0.00875, atticFloorSqFt: null, atticSource: null, unacceptedEstimateAtticSqFt: 1600 } });
    render(<FastCompleteSheet service={BORA_SERVICE} request={request} voiceFillEnabled={false} onClose={() => {}} onCompleted={() => {}} />);
    const attic = await screen.findByLabelText('Attic floor, sq ft (estimate)');
    expect(attic).toHaveValue(1600);
    fireEvent.change(attic, { target: { value: '2000' } });
    expect(screen.getByLabelText('Attic floor, sq ft')).toHaveValue(2000);
    // The gallons follow the size, at any strength, until the technician types their own.
    tapMix('5:1');
    expect(screen.getByText('2.92 gal Bora-Care + 14.58 gal water')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Attic floor, sq ft'), { target: { value: '1600' } });
    expect(screen.getByText('2.33 gal Bora-Care + 11.67 gal water')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Attic floor, sq ft'), { target: { value: '2000' } });
    expect(within(line('Bora-Care')).getByText('17½ gal mixed')).toBeInTheDocument();
    fireEvent.click(within(line('Bora-Care')).getByRole('button', { name: 'Change amount' }));
    fireEvent.change(screen.getByLabelText('Gallons of mix sprayed'), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText('Attic floor, sq ft'), { target: { value: '2400' } });
    expect(within(line('Bora-Care')).getByText('12 gal mixed')).toBeInTheDocument();
  });

  it('on a phone the open editor has the button to the gallons', async () => {
    const width = window.innerWidth;
    window.innerWidth = 390;
    try {
      const { request } = makeBoraCareRequest();
      render(<FastCompleteSheet service={BORA_SERVICE} request={request} voiceFillEnabled={false} onClose={() => {}} onCompleted={() => {}} />);
      await screen.findByLabelText('Attic floor, sq ft');
      if (!screen.queryByRole('group', { name: 'Bora-Care' })) fireEvent.click(screen.getByRole('button', { name: /^Bora-Care/ }));
      const editor = await screen.findByRole('group', { name: 'Bora-Care' });
      expect(within(editor).queryByLabelText('Gallons of mix sprayed')).toBeNull();
      fireEvent.click(within(editor).getByRole('button', { name: 'Change amount' }));
      fireEvent.change(within(editor).getByLabelText('Gallons of mix sprayed'), { target: { value: '12' } });
      expect(within(editor).getByText('6 gal Bora-Care + 6 gal water')).toBeInTheDocument();
    } finally { window.innerWidth = width; }
  });

  it('with no attic size on file Complete waits for the gallons, typed in the open box', async () => {
    const { request } = makeBoraCareRequest({ hintsOverride: { atticFloorSqFt: null, estimatedFinishedGal: null } });
    render(<FastCompleteSheet service={BORA_SERVICE} request={request} voiceFillEnabled={false} onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByLabelText('Attic floor, sq ft');
    expect(within(line('Bora-Care')).getByText('How much?')).toBeInTheDocument();
    expect(screen.getByText('Enter the amount for Bora-Care.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Gallons of mix sprayed'), { target: { value: '10' } });
    expect(screen.getByText('5 gal Bora-Care + 5 gal water')).toBeInTheDocument();
  });
});
