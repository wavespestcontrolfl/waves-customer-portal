// @vitest-environment jsdom
// PR 2A (GATE_FAST_COMPLETE_ONE_TAP_SEND): 1-tap Screen 1 Send and finish,
// subtle Preview report secondary action, immediate sheet close into quiet
// 60s Undo pill, server activeStagedHold hydration, and Matt 30-day preview guard.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, renderHook, act, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';

vi.mock('./TechTreatmentZoneModal', () => ({
  default: ({ onClose }) => <div role="dialog" aria-label="Tracer"><button type="button" onClick={onClose}>Close</button></div>,
}));
vi.mock('./TechServicePhotosModal', () => ({
  default: ({ onClose }) => <div role="dialog" aria-label="Photo manager"><button type="button" onClick={onClose}>Done</button></div>,
}));

import FastCompleteSheet from './FastCompleteSheet';
import { sizedForMethod } from '../../lib/fast-complete-dosage';
import { shownStrength } from '../../lib/pest-sheet-rows';
import { buildVisitFooterConfig, hydrateProductRowsFromUndo, oneTapVisitCompletionBody, shouldShowRecoveredCompletion } from './fastCompleteOneTap';
import { rowAmountText } from './FastCompleteProductSizing';
import { putFastCompletionAttempt, getFastCompletionAttempt } from '../../lib/completion-resume-store';
import { useDrivewaySheetBridge } from '../../pages/tech/sameDrivewayFlow';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const CATALOG = [
  { id: 'taurus', name: 'Navigator SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
  { id: 'talstar', name: 'LESCO Crosscheck Plus', category: 'Insecticide' },
  { id: 'surfactant', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' },
  { id: 'alpine', name: 'Alpine WSG', category: 'Insecticide', default_rate: '10-30', default_unit: 'g/gal' },
];
const REGULAR = {
  id: 'svc-1',
  customerName: 'Pat Jones',
  customerId: 'cust-1',
  propertyId: 'prop-1',
  catalogServiceId: 'cat-1',
  serviceType: 'Quarterly Pest Control',
  scheduledDate: '2026-12-08',
  address: { line1: '123 Main St' },
  serviceKey: 'pest_general_quarterly',
  status: 'on_site',
};
const REPORT = [
  'WHAT WE FOUND',
  'We saw ants along the back patio slider.',
  '',
  'WHAT WE DID AND WHY',
  'We applied a perimeter barrier around the outside of the home.',
  '',
  'WHAT TO EXPECT',
  'Activity eases over the next few days.',
  '',
  "WHAT'S NEXT",
  'If ants return along the patio, text or call us.',
].join('\n');

function mockRequest({ undoSend, lane = null, stagedResponse = null, wrapUp = false } = {}) {
  const calls = [];
  const fn = vi.fn(async (path, opts = {}) => {
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
    calls.push({ path, method: opts.method || 'GET', body });
    const cleanPath = path.split('?')[0];
    if (cleanPath.endsWith('/pest-recap/context')) {
      return {
        ok: true,
        eligible: true,
        reportFlow: true,
        taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 },
        ...(lane ? { lane } : {}),
        service: lane ? { ...REGULAR, serviceType: 'Monthly Mosquito Control Service', serviceKey: 'mosquito_control' } : REGULAR,
        products: CATALOG,
        commonProducts: [],
        pestRatingAllowed: false,
        fastCompletePhase1: true,
        oneTapReport: true,
        ...(wrapUp ? { wrapUp: true } : {}),
        undoSend,
      };
    }
    if (cleanPath.endsWith('/tech-tips') || cleanPath.endsWith('/tips')) return { available: false, tips: [] };
    if (cleanPath.endsWith('/photos')) return { photos: [] };
    if (cleanPath.endsWith('/treatment-zone')) return { enabled: true, treatmentZone: null };
    if (cleanPath.endsWith('/reentry-defaults')) return { exteriorMinutes: 30, interiorMinutes: 60 };
    if (cleanPath.endsWith('/blog-posts')) return { available: false, posts: [] };
    if (cleanPath.endsWith('/stage-complete')) {
      return {
        ok: true,
        staged: stagedResponse || {
          id: 'stg-1',
          scheduledServiceId: 'svc-1',
          serviceLine: 'pest',
          status: 'pending',
          idempotencyKey: body?.idempotencyKey || 'k1',
          sendAfter: new Date(Date.now() + 60000).toISOString(),
        },
      };
    }
    if (cleanPath.endsWith('/voice-facts')) {
      return { available: true, status: 'read', areas: ['Exterior'], pests: ['Ants'], spray: 'perimeter' };
    }
    if (cleanPath.endsWith('/pest-recap/report-note')) {
      const err = new Error('off');
      err.status = 404;
      err.details = { enabled: false };
      throw err;
    }
    if (cleanPath === '/admin/schedule/generate-report') {
      return { report: REPORT };
    }
    return {};
  });
  return { request: fn, calls };
}

describe('PR 2A: 1-tap Screen 1 Send and finish + quiet 60s Undo pill', () => {
  test('oneTapSend=true shows Send and finish + Preview report on Screen 1, stages with autoGenerateReport, and closes sheet immediately', async () => {
    const onOneTapStaged = vi.fn();
    const { request, calls } = mockRequest({
      undoSend: { enabled: true, acceptNew: true, holdSeconds: 60, directAllowed: true, oneTapSend: true, serviceLine: 'pest', pending: null },
    });

    render(
      <FastCompleteSheet
        service={{
          id: 'svc-1',
          customerName: 'Pat Jones',
          serviceType: 'Quarterly Pest Control',
          reportFlow: true,
          driveway: { onStaged: vi.fn(), onOneTapStaged, onUndoCancelled: vi.fn() },
        }}
        request={request}
        operatorId="tech-adam"
        onClose={vi.fn()}
        onCompleted={vi.fn()}
      />,
    );

    const completeBtn = await screen.findByRole('button', { name: 'Send and finish' });
    const previewBtn = screen.getByRole('button', { name: 'Preview report' });
    expect(screen.queryByRole('button', { name: 'Generate AI report' })).toBeNull();
    await waitFor(() => expect(completeBtn.disabled).toBe(false));
    expect(previewBtn.disabled).toBe(false);

    fireEvent.change(screen.getByPlaceholderText('What did you do?'), {
      target: { value: 'Sprayed exterior perimeter around home and swept spider webs off eaves.' },
    });
    fireEvent.click(completeBtn);

    await waitFor(() => expect(onOneTapStaged).toHaveBeenCalledTimes(1));
    const stageCall = calls.find((c) => c.path.endsWith('/stage-complete'));
    expect(stageCall).toBeTruthy();
    expect(stageCall.body.autoGenerateReport).toBe(true);
    expect(stageCall.body.autoReportContext.rawNote).toContain('Sprayed exterior perimeter');
    expect(calls.some((c) => c.path.endsWith('/voice-facts'))).toBe(false);
    expect(calls.some((c) => c.path === '/admin/schedule/generate-report')).toBe(false);
  });

  test('with the saved card not charged, the report is previewed and the visit completes at once, with no hold', async () => {
    const { request, calls } = mockRequest({
      wrapUp: true,
      undoSend: { enabled: true, acceptNew: true, holdSeconds: 60, directAllowed: true, oneTapSend: true, serviceLine: 'pest', pending: null },
    });
    render(
      <FastCompleteSheet
        service={{ id: 'svc-1', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', reportFlow: true, createInvoiceOnComplete: true, estimatedPrice: 117, billingLane: { canSkipCardCharge: true } }}
        request={request}
        operatorId="tech-adam"
        onClose={vi.fn()}
        onCompleted={vi.fn()}
      />,
    );
    await screen.findByRole('button', { name: 'Send and finish' });
    fireEvent.change(screen.getByPlaceholderText('What did you do?'), { target: { value: 'Sprayed the outside and swept the eaves.' } });
    fireEvent.click(screen.getByRole('switch', { name: "Don't charge saved card" }));
    fireEvent.click(await screen.findByRole('button', { name: 'Generate AI report' }));
    const send = await screen.findByRole('button', { name: 'Send and finish' });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(calls.find((c) => c.path.endsWith('/complete'))?.body).toMatchObject({ skipCardCharge: 'other', includePayLink: false }));
    expect(calls.some((c) => c.path.endsWith('/stage-complete'))).toBe(false);
  });

  test('Preview report link on Screen 1 still opens Screen 2 AI report preview when requested', async () => {
    const { request, calls } = mockRequest({
      undoSend: { enabled: true, acceptNew: true, holdSeconds: 60, directAllowed: true, oneTapSend: true, serviceLine: 'pest', pending: null },
    });

    render(
      <FastCompleteSheet
        service={{ id: 'svc-1', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', reportFlow: true }}
        request={request}
        operatorId="tech-adam"
        onClose={vi.fn()}
        onCompleted={vi.fn()}
      />,
    );

    const previewBtn = await screen.findByRole('button', { name: 'Preview report' });
    fireEvent.change(screen.getByPlaceholderText('What did you do?'), {
      target: { value: 'Treated outside perimeter for ants along the patio.' },
    });
    fireEvent.click(previewBtn);

    await screen.findByText(/We applied a perimeter barrier/i);
    expect(calls.some((c) => c.path === '/admin/schedule/generate-report')).toBe(true);
  });

  test('Matt 30-day preview guard (directAllowed=false) keeps mandatory Generate AI report on Screen 1', async () => {
    const { request } = mockRequest({
      undoSend: { enabled: true, acceptNew: true, holdSeconds: 60, directAllowed: false, serviceLine: 'pest', pending: null },
    });

    render(
      <FastCompleteSheet
        service={{ id: 'svc-1', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', reportFlow: true }}
        request={request}
        operatorId="tech-matt"
        onClose={vi.fn()}
        onCompleted={vi.fn()}
      />,
    );

    await screen.findByRole('button', { name: 'Generate AI report' });
    expect(screen.queryByRole('button', { name: 'Send and finish' })).toBeNull();
    expect(screen.getByText(/New technician preview guard \(first 30 days\)/i)).toBeTruthy();
  });

  test('reopening a held closeout does NOT auto-close the sheet, keeping Undo / Edit and Send now accessible', async () => {
    const onOneTapStaged = vi.fn();
    const { request } = mockRequest({
      undoSend: {
        enabled: true,
        acceptNew: true,
        holdSeconds: 60,
        directAllowed: true,
        oneTapSend: true,
        serviceLine: 'pest',
        pending: {
          id: 'stg-existing',
          scheduledServiceId: 'svc-1',
          serviceLine: 'pest',
          status: 'pending',
          sendAfter: new Date(Date.now() + 45000).toISOString(),
        },
      },
    });

    render(
      <FastCompleteSheet
        service={{
          id: 'svc-1',
          customerName: 'Pat Jones',
          serviceType: 'Quarterly Pest Control',
          reportFlow: true,
          driveway: { onStaged: vi.fn(), onOneTapStaged, onUndoCancelled: vi.fn() },
        }}
        request={request}
        operatorId="tech-adam"
        onClose={vi.fn()}
        onCompleted={vi.fn()}
      />,
    );

    await screen.findByRole('button', { name: 'Undo' });
    expect(screen.getByRole('button', { name: 'Send now' })).toBeTruthy();
    expect(onOneTapStaged).not.toHaveBeenCalled();
  });

  test('useDrivewaySheetBridge hydrates single-service server activeStagedHold, closes sheet on 1-tap stage, and cancels via 1-tap Undo', async () => {
    const clearActiveSheets = vi.fn();
    const openServiceReport = vi.fn();
    const fetchSchedule = vi.fn();
    const request = vi.fn(async () => ({ ok: true, cancelled: true }));
    const singleSvc = {
      id: 'svc-solo',
      status: 'on_site',
      serviceType: 'Quarterly Pest Control',
      activeStagedHold: {
        id: 'stg-solo',
        scheduledServiceId: 'svc-solo',
        serviceLine: 'pest',
        status: 'pending',
        sendAfter: new Date(Date.now() + 50000).toISOString(),
      },
    };
    const stops = [{ key: 'stop-1', primary: singleSvc, services: [singleSvc] }];

    const { result } = renderHook(() => useDrivewaySheetBridge({
      stops,
      operatorId: 'tech-adam',
      request,
      openServiceReport,
      clearActiveSheets,
      fetchSchedule,
    }));

    await waitFor(() => expect(result.current.holds).toHaveLength(1));
    expect(result.current.holds[0].stageId).toBe('stg-solo');

    // Single-service fieldsFor exposes onOneTapStaged which tracks hold & closes sheet cleanly.
    const fields = result.current.fieldsFor(singleSvc);
    expect(typeof fields.driveway?.onOneTapStaged).toBe('function');
    act(() => {
      fields.driveway.onOneTapStaged({ id: 'stg-new', status: 'pending', sendAfter: new Date(Date.now() + 60000).toISOString() });
    });
    expect(clearActiveSheets).toHaveBeenCalledTimes(1);

    // Direct 1-tap Undo posts /stage-complete/cancel, clears hold, and reopens sheet to edit.
    await act(async () => {
      await result.current.cancelHold(result.current.holds[0]);
    });
    expect(request).toHaveBeenCalledWith('/admin/dispatch/svc-solo/stage-complete/cancel', expect.objectContaining({ method: 'POST' }));
    expect(openServiceReport).toHaveBeenCalledWith(singleSvc);
    expect(result.current.holds).toHaveLength(0);
  });

  test('background Undo keeps durable IndexedDB draft until resubmit, restores picker products/methods/tips/wrapUp opt-outs, and keeps RecoveredCompletion for previewed reports', async () => {
    const svcId = 'svc-1';
    const cancelledBody = {
      visitOutcome: 'completed',
      customerInteraction: 'home',
      technicianNotes: 'Treated foundation and swept spider webs off back lanai.',
      autoGenerateReport: true,
      autoReportContext: { rawNote: 'Treated foundation and swept spider webs off back lanai.' },
      sendCompletionSms: false,
      requestReview: false,
      reentryExteriorMinutes: 45,
      reentryInteriorMinutes: 90,
      techTips: { ids: [], custom: 'Keep mulch pulled back from siding.' },
      products: [
        { productId: 'taurus', totalAmount: 2.4, amountUnit: 'fl_oz', applicationMethod: 'perimeter_spray' },
        { productId: 'alpine', totalAmount: 10, amountUnit: 'g', applicationMethod: 'spot_treatment' },
      ],
    };
    const seededOk = await putFastCompletionAttempt(svcId, 'tech-adam', {
      body: { ...cancelledBody, idempotencyKey: 'idem-undo-1' },
      summary: 'Navigator SC, Alpine WSG',
    });
    expect(seededOk).toBe(true);
    const beforeRender = await getFastCompletionAttempt(svcId, 'tech-adam');
    expect(beforeRender.attempt?.body?.idempotencyKey).toBe('idem-undo-1');

    const { request, calls } = mockRequest({
      wrapUp: true,
      undoSend: { enabled: true, acceptNew: true, holdSeconds: 60, oneTapSend: true, directAllowed: true, serviceLine: 'pest', pending: null },
    });
    const onOneTapStaged = vi.fn();
    render(
      <FastCompleteSheet
        service={{
          id: svcId,
          customerName: 'Pat Jones',
          serviceType: 'Quarterly Pest Control',
          reportFlow: true,
          restoredFromUndo: cancelledBody,
          driveway: { onStaged: vi.fn(), onOneTapStaged, onUndoCancelled: vi.fn() },
        }}
        request={request}
        operatorId="tech-adam"
        onClose={vi.fn()}
        onCompleted={vi.fn()}
      />,
    );

    const noteInput = await screen.findByLabelText(/Tell me about the visit/i);
    expect(noteInput.value).toBe('Treated foundation and swept spider webs off back lanai.');
    expect(noteInput.disabled).toBe(false);
    // Durable draft MUST remain in IndexedDB while editing (never deleted on mount).
    const duringEdit = await getFastCompletionAttempt(svcId, 'tech-adam');
    expect(duringEdit.attempt?.body?.idempotencyKey).toBe('idem-undo-1');

    // Edit note and resubmit: replaces IndexedDB atomically with fresh idempotencyKey while preserving picker product, method, tip, and wrap-up opt-outs.
    fireEvent.change(noteInput, { target: { value: 'Treated foundation, swept webs, and spot-treated kitchen entry.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send and finish' }));
    await waitFor(() => expect(onOneTapStaged).toHaveBeenCalledTimes(1));
    const stageCall = calls.find((c) => c.path.endsWith('/stage-complete'));
    expect(stageCall.body.idempotencyKey).not.toBe('idem-undo-1');
    expect(stageCall.body.autoReportContext.rawNote).toBe('Treated foundation, swept webs, and spot-treated kitchen entry.');
    // The completion text always goes (owner 2026-12-24), whatever an older draft says.
    expect(stageCall.body.sendCompletionSms).toBe(true);
    expect(stageCall.body.requestReview).toBe(false);
    expect(stageCall.body.reentryExteriorMinutes).toBe(45);
    expect(stageCall.body.reentryInteriorMinutes).toBe(90);
    expect(stageCall.body.products.find((p) => p.productId === 'taurus')?.applicationMethod).toBe('perimeter_spray');
    expect(stageCall.body.products.find((p) => p.productId === 'alpine')).toMatchObject({ totalAmount: 10, applicationMethod: 'spot_treatment' });

    // Cancelled Screen 2 previewed completion (autoGenerateReport !== true) keeps RecoveredCompletion.
    expect(shouldShowRecoveredCompletion({ restored: true }, { reportFlow: true, restoredFromUndo: null })).toBe(true);
    expect(shouldShowRecoveredCompletion({ restored: true }, { reportFlow: true, restoredFromUndo: { technicianNotes: 'WHAT WE FOUND\nFinal report.', reportDraftBase: 'WHAT WE FOUND\nDraft.' } })).toBe(true);
    expect(shouldShowRecoveredCompletion({ restored: true }, { reportFlow: true, restoredFromUndo: cancelledBody })).toBe(false);

    // Inferred Taurus house rate (rateInput: null in productMeta) MUST NOT become a manual rateInput override after Undo.
    const inferredRows = hydrateProductRowsFromUndo(
      [{ productId: 'taurus', name: 'Navigator SC', active: true, totalAmount: '1.6', amountUnit: 'fl_oz', rateInput: null }],
      {
        autoGenerateReport: true,
        products: [{ productId: 'taurus', totalAmount: 1.6, amountUnit: 'fl_oz', rate: 0.4, applicationMethod: 'spot_treatment' }],
        autoReportContext: { productMeta: [{ productId: 'taurus', methodInput: null, rateInput: null }] },
      },
    );
    expect(inferredRows[0].rateInput).toBeNull();
    expect(inferredRows[0].methodInput).toBeUndefined();
  });

  test('Undo brings back the gallons sent, and none where none were sent', () => {
    const restored = (sent) => hydrateProductRowsFromUndo(
      [{ productId: 'taurus', active: true, totalAmount: '0.3', amountUnit: 'fl_oz', sprayedGallons: 0.75 }],
      { autoGenerateReport: true, products: [{ productId: 'taurus', totalAmount: 1, amountUnit: 'fl_oz', ...sent }],
        autoReportContext: { productMeta: [{ productId: 'taurus', methodInput: null, rateInput: '0.8' }] } },
    )[0];
    expect(restored({ sprayedGallons: 3 })).toMatchObject({ sprayedGallons: 3, gallonsOther: false, mixRate: '0.8' });
    expect(restored({ sprayedGallons: 1.25 })).toMatchObject({ sprayedGallons: 1.25, gallonsOther: true });
    expect(restored({})).toMatchObject({ sprayedGallons: '', gallonsOther: false });
  });

  test('Undo brings back an amount a note gave with the strength its line shows', () => {
    const product = { name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal' };
    const row = { productId: 'antapex', name: product.name, product, dimension: 'weight', active: true, totalAmount: '15', amountUnit: 'g', mixRate: '10', rateInput: null, saidOnLine: true, amountFilled: '15|g' };
    const body = oneTapVisitCompletionBody({
      form: { note: '' }, rows: [row], trace: { loaded: true }, visitPhotos: { photos: [] }, customerText: {},
      recordedApplication: () => ({ applicationMethod: 'spot_treatment' }), followsVisitMethod: () => true,
    });
    const [back] = hydrateProductRowsFromUndo([{ ...row, amountFilled: '', saidOnLine: false }], { ...body, autoGenerateReport: true });
    expect(back.totalAmount).toBe('15');
    expect(shownStrength(back, 'spot_treatment')).toEqual({ rate: '10', rateUnit: 'g/gal' });
  });

  test('Undo brings back the strength picked before the amount was typed', () => {
    const product = { name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal' };
    const fresh = { productId: 'antapex', name: product.name, product, dimension: 'weight', active: true, totalAmount: '', amountUnit: 'g', mixRate: '10', rateInput: null };
    const body = oneTapVisitCompletionBody({
      form: { note: '' }, rows: [{ ...fresh, totalAmount: '45', mixRate: '30', rateInput: '', amountTyped: true }], trace: { loaded: true }, visitPhotos: { photos: [] }, customerText: {},
      recordedApplication: () => ({ applicationMethod: 'spot_treatment' }), followsVisitMethod: () => true,
    });
    const [back] = hydrateProductRowsFromUndo([fresh], { ...body, autoGenerateReport: true });
    expect(back).toMatchObject({ totalAmount: '45', amountTyped: true });
    expect(shownStrength(back, 'spot_treatment')).toEqual({ rate: '30', rateUnit: 'g/gal' });
  });

  test('Undo brings back a different mix as entered, and its usual strength', () => {
    const product = { name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal' };
    const fresh = { productId: 'antapex', name: product.name, product, dimension: 'weight', active: true, totalAmount: '', amountUnit: 'g', mixRate: '10', rateInput: null };
    const body = oneTapVisitCompletionBody({
      form: { note: '' }, rows: [{ ...fresh, ownMix: true, totalAmount: '45', rateInput: '', amountTyped: true, typedLast: true, sprayedGallons: 2 }], trace: { loaded: true }, visitPhotos: { photos: [] }, customerText: {},
      recordedApplication: () => ({ applicationMethod: 'spot_treatment' }), followsVisitMethod: () => true,
    });
    const [back] = hydrateProductRowsFromUndo([fresh], { ...body, autoGenerateReport: true });
    expect(back).toMatchObject({ ownMix: true, totalAmount: '45', amountTyped: true, typedLast: true, sprayedGallons: 2, mixRate: '10' });
    expect(shownStrength(back, 'spot_treatment')).toEqual({ rate: '22.5', rateUnit: 'g/gal' });
  });

  // A product whose usual strength differs by where it is sprayed.
  const SUSPEND = { productId: 'suspend', name: 'Suspend SC', dimension: 'volume', active: true, totalAmount: '1', amountUnit: 'fl_oz', amountTyped: true, rateInput: '' };
  const strengthOf = (method) => ({ rate: method === 'perimeter_spray' ? '0.5' : '0.25', rateUnit: 'fl_oz/gal' });
  const sentBody = (row, shown = { rate: 0.25, rateUnit: 'fl_oz/gal' }) => oneTapVisitCompletionBody({
    form: { note: '' }, rows: [row], trace: { loaded: true }, visitPhotos: { photos: [] }, customerText: {}, followsVisitMethod: () => true,
    recordedApplication: () => ({ applicationMethod: 'spot_treatment', ...shown }), rowRate: (_row, method) => strengthOf(method),
  });
  const metaOf = (row, shown) => sentBody(row, shown).autoReportContext.productMeta[0];

  test('an entered amount keeps the strength its line showed, wherever the note says it was sprayed', () => {
    const shown = { rate: 0.25, rateUnit: 'fl_oz/gal' };
    expect(metaOf(SUSPEND)).toMatchObject({ spotRate: shown, perimeterRate: shown });
    expect(metaOf(SUSPEND, {})).toMatchObject({ spotRate: null, perimeterRate: null });
    // An amount worked out for the home still goes at each method's own strength.
    expect(metaOf({ ...SUSPEND, amountTyped: false, rateInput: null })).toMatchObject({ spotRate: shown, perimeterRate: { rate: 0.5, rateUnit: 'fl_oz/gal' } });
  });

  test('Undo keeps an amount typed before How was changed', () => {
    const row = { ...SUSPEND, rateInput: null };
    const [back] = hydrateProductRowsFromUndo([{ ...row, amountTyped: false, totalAmount: '' }], { ...sentBody(row), autoGenerateReport: true });
    expect(back).toMatchObject({ amountTyped: true, totalAmount: '1' });
  });

  test('Undo brings back a typed spray amount as typed, so the house rate is not sent beside it', () => {
    const restored = (rateInput) => hydrateProductRowsFromUndo(
      [{ productId: 'taurus', name: 'Navigator SC', active: true, totalAmount: '0.3', amountUnit: 'fl_oz', plannedGallons: 0.75, rateAutoSized: true, takesFeet: true }],
      { autoGenerateReport: true, products: [{ productId: 'taurus', totalAmount: 0.45, amountUnit: 'fl_oz' }],
        autoReportContext: { productMeta: [{ productId: 'taurus', methodInput: null, rateInput }] } },
    )[0];
    expect(restored('')).toMatchObject({ amountTyped: true, rateInput: '', totalAmount: '0.45', plannedGallons: null, rateAutoSized: false, tapGallons: true });
    // A change of How keeps it.
    expect(sizedForMethod(restored(''), {}, 'spot_treatment').totalAmount).toBe('0.45');
    expect(restored('0.4')).toMatchObject({ amountTyped: false, plannedGallons: 0.75 });
    expect(restored(null).amountTyped).toBe(false);
  });

  test('Undo brings back bait saved in pounds as pounds, and bait saved in blocks as blocks', () => {
    const restored = (sent) => hydrateProductRowsFromUndo(
      [{ productId: 'tomcat', name: 'Tomcat', active: true, dimension: 'block', amountUnit: 'each', totalAmount: '' }],
      { autoGenerateReport: true, products: [{ productId: 'tomcat', ...sent }] },
    )[0];
    expect(rowAmountText(restored({ totalAmount: 1, amountUnit: 'lb' }))).toBe('1 lb');
    expect(restored({ totalAmount: 1, amountUnit: 'lb' })).toMatchObject({ dimension: 'weight', amountUnit: 'lb' });
    expect(rowAmountText(restored({ totalAmount: 8, amountUnit: 'each' }))).toBe('8 blocks');
  });

  test('buildVisitFooterConfig blocks one-tap Send and finish when voiceHolds has pending checks', () => {
    const baseCfg = {
      ctx: { undoSend: { oneTapSend: true, directAllowed: true }, houseMix: true, traceOnReport: true },
      mode: null,
      lane: null,
      draft: null,
      submission: { submitting: false, stageBusy: false, prompt: null, error: '', hasPendingBody: () => false, submit: vi.fn() },
      holdInputs: { active: [{ productId: 'taurus', totalAmount: '1.6' }] },
      generateMissing: { reason: '', stockRow: null },
      asks: { field: () => ({}), holdReason: (r) => r },
      addonCheck: { holdReason: (r) => r, notDoneField: () => ({}) },
      formWithAddons: { note: 'Sprayed exterior.', customerHome: 'not_home' },
      rows: [],
      oneTap: true,
      trace: { loaded: true, failed: false, zone: null },
      typedFeetValue: null,
      perimeterFeet: null,
      tipsAvailable: false,
      wrapUp: { fields: () => ({}), needsCheck: () => false, check: async () => true },
      isReservice: false,
      visitPhotos: { loaded: true, failed: false, photos: [] },
      summary: () => 'Navigator SC',
      action: { label: 'Preview report', fresh: false },
      write: vi.fn(),
      writing: false,
      preReading: false,
      photoHold: '',
      traceHold: '',
      setStep: vi.fn(),
      reportFlowMissing: () => ({ reason: '', stockRow: null }),
      reportCustomerText: () => ({}),
      recordedApplication: () => ({ applicationMethod: 'spot_treatment' }),
      followsVisitMethod: () => true,
      rowRate: () => ({}),
    };
    const checkHeld = buildVisitFooterConfig({ ...baseCfg, voiceHolds: { checks: 1 } });
    expect(checkHeld.footer.reason).toBe('Check what I couldn\'t fill.');
    const clean = buildVisitFooterConfig({ ...baseCfg, voiceHolds: { checks: 0 } });
    expect(clean.footer.reason).toBe('');
    expect(clean.footer.label).toBe('Send and finish');

    // Storage persistence failure MUST display storageWarning and switch the action label to "Send anyway".
    const storageBypass = buildVisitFooterConfig({
      ...baseCfg,
      submission: { ...baseCfg.submission, storageWarning: 'Could not save a local copy on this device.', storageBypassPending: true },
      voiceHolds: { checks: 0 },
    });
    expect(storageBypass.footer.error).toBe('Could not save a local copy on this device.');
    expect(storageBypass.footer.label).toBe('Send anyway');
  });
});
