// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));

import FastCompleteSheet from './FastCompleteSheet';
import BoraCareFastCompleteSection, {
  applyBoraCareAtticAutofill,
  buildBoraCareSubmissionPayload,
  createInitialBoraCareState,
  formatMixedSolutionReadout,
  normalizeBoraCareRows,
} from './BoraCareFastCompleteSection';
import { isBoraCareFastCompleteEligible, reportFlowFields } from '../../lib/pest-fast-complete';
import { shouldOpenSpecialtyFastComplete } from '../../lib/dispatchCompletionRouting';
import { applyPropertySizedSpecialtyRows } from '../../lib/fast-complete-dosage';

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

    // Refuses project-backed or companion profiles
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

  it('auto-fills editable attic sq ft once without overwriting tech edits and offers a 1-tap concentrate chip only for accepted estimates', () => {
    const initial = createInitialBoraCareState();
    const hints = {
      atticFloorSqFt: 1554,
      atticSource: 'accepted_estimate',
      estimatedConcentrateGal: 6.8,
      estimatedFinishedGal: 13.6,
      estimatedPurchaseGallons: 7,
      dilutionLabel: '1:1 mix',
      linkedEstimateStatus: 'accepted',
    };
    const filled = applyBoraCareAtticAutofill(initial, hints);
    expect(filled.atticFloorSqFt).toBe('1554');
    expect(filled.concentrateGal).toBe(''); // never silent auto-fill of gallons

    // Tech edit is never overwritten on subsequent hint updates
    const edited = { ...filled, atticFloorSqFt: '1600', atticTouched: true };
    expect(applyBoraCareAtticAutofill(edited, { ...hints, atticFloorSqFt: 1400 }).atticFloorSqFt).toBe('1600');

    const onChange = vi.fn();
    const onConcentrateChange = vi.fn();
    render(
      <BoraCareFastCompleteSection
        state={filled}
        hints={hints}
        onChange={onChange}
        onConcentrateChange={onConcentrateChange}
      />,
    );

    const chip = screen.getByRole('button', { name: 'Use 6.8 gal estimate' });
    fireEvent.click(chip);
    expect(onConcentrateChange).toHaveBeenCalledWith('6.8');
    expect(screen.getByLabelText('Attic floor area (sq ft)')).toHaveValue(1554);
    expect(screen.getByText(/Auto-filled from accepted estimate/)).toBeInTheDocument();
  });

  it('hides the 1-tap concentrate chip when estimate is unaccepted and shows live 1:1 mixed-solution readout once tech enters concentrate', () => {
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
    expect(formatMixedSolutionReadout('6.8', '1:1 mix')).toBe('6.8 gal concentrate + 6.8 gal water = 13.6 gal mixed (1:1)');

    const payload = buildBoraCareSubmissionPayload({
      ...state,
      targetOrganism: 'Drywood termites',
      treatedAreas: ['Attic trusses & rafters'],
      exclusions: ['Painted or sealed wood'],
      noticeLocation: 'Attic access hatch',
    });
    expect(payload).toEqual({
      atticFloorSqFt: 1521,
      concentrateAppliedGal: 6.66,
      dilutionLabel: '1:1 mix',
      applicationMethod: 'wood_spray',
      targetOrganism: 'Drywood termites',
      treatedAreas: ['Attic trusses & rafters'],
      exclusions: ['Painted or sealed wood'],
      noticeLocation: 'Attic access hatch',
    });
  });

  it('end-to-end FastCompleteSheet Bora-Care flow makes ZERO AI voice-fill calls and submits concentrate gallons (gal) + structured boraCare facts', async () => {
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
            },
          },
        };
      }
      if (path.endsWith('/default-products')) {
        return {
          matchedVisit: { reason: 'bora_care', completionDefaultProducts: ['Bora-Care'] },
          products: [{ name: 'Bora-Care' }],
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

    render(
      <FastCompleteSheet
        service={{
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
        }}
        request={request}
        voiceFillEnabled
        onClose={() => {}}
        onCompleted={() => {}}
      />,
    );

    const atticInput = await screen.findByLabelText('Attic floor area (sq ft)');
    expect(atticInput).toHaveValue(1554);

    // Tap 1-tap concentrate chip, select treated area & FL notice location, add note
    fireEvent.click(screen.getByRole('button', { name: 'Use 6.8 gal estimate' }));
    fireEvent.click(screen.getByRole('button', { name: 'Attic trusses & rafters' }));
    fireEvent.click(screen.getByRole('button', { name: 'Attic access hatch' }));
    const noteBox = screen.getByLabelText(/Tell me about the visit/i);
    fireEvent.change(noteBox, { target: { value: 'Sprayed accessible attic trusses and rafters with 1:1 Bora-Care.' } });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    const sendBtn = await screen.findByRole('button', { name: 'Complete & send' });
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(calls.some((c) => c.path.endsWith('/complete'))).toBe(true);
    });

    // ZERO paid AI voice-fill endpoints called ($0/mo guard)
    const aiVoiceCalls = calls.filter((c) => /voice-facts|voice-fill|lane-voice|product-voice|one-breath/i.test(c.path));
    expect(aiVoiceCalls).toEqual([]);

    const completeCall = calls.find((c) => c.path.endsWith('/complete'));
    expect(completeCall.body.boraCare).toMatchObject({
      atticFloorSqFt: 1554,
      concentrateAppliedGal: 6.8,
      dilutionLabel: '1:1 mix',
      applicationMethod: 'wood_spray',
      treatedAreas: ['Attic trusses & rafters'],
      noticeLocation: 'Attic access hatch',
    });
    expect(completeCall.body.products).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ productId: 'bc-1', totalAmount: 6.8, amountUnit: 'gal' }),
      ]),
    );
  });
});
