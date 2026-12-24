import { describe, expect, test } from 'vitest';
import {
  adjustedTimeProblem,
  adoptSeed,
  customTimeProblem,
  exclusionQuoteHref,
  exteriorFloor,
  isRodentInspectionVisit,
  isVisit1RodentTrapping,
  previewRecheckWanted,
  reentrySeedsFrom,
  reviewTimeMissingProblem,
  sameDayExclusionPromptCopy,
  stepReentry,
  wrapUpBilling,
  wrapUpFields,
  wrapUpFooterStatus,
} from './fast-complete-wrap-up';

const base = { sendSms: true, includePayLink: true, willInvoice: false, willReview: true, reviewTiming: 'auto', reviewCustomAt: '', adjusted: '', ext: null, int: null, seeds: null };

describe('the Wrap-up body fragment', () => {
  test('untouched it is the four customer-text flags', () => {
    expect(wrapUpFields(base)).toEqual({ sendCompletionSms: true, requestReview: true, includePayLink: true, reviewTiming: 'auto' });
  });

  test('every other key appears only once changed', () => {
    const fields = wrapUpFields({ ...base, adjusted: '45', reviewTiming: 'customer_requested', ext: 35, int: 120, seeds: { exteriorMinutes: 30, interiorMinutes: 120 } });
    expect(fields).toMatchObject({ timeOnSite: 45, reviewTiming: 'customer_requested', reviewDelayMinutes: 0, reviewScheduledFor: null, reentryExteriorMinutes: 35 });
    expect(fields).not.toHaveProperty('reentryInteriorMinutes');
  });

  test('a sheet that posted no reviewTiming keeps the key absent while the timing is Automatic', () => {
    expect(wrapUpFields({ ...base, omitAutoTiming: true })).toEqual({ sendCompletionSms: true, requestReview: true, includePayLink: true });
    expect(wrapUpFields({ ...base, omitAutoTiming: true, reviewTiming: 'tomorrow_8' })).toMatchObject({ reviewTiming: 'tomorrow_8', reviewDelayMinutes: 0 });
  });

  test('the pay link posts its choice only while the visit invoices and the text is on', () => {
    expect(wrapUpFields({ ...base, includePayLink: false }).includePayLink).toBe(true);
    expect(wrapUpFields({ ...base, includePayLink: false, willInvoice: true }).includePayLink).toBe(false);
    expect(wrapUpFields({ ...base, includePayLink: false, willInvoice: true, sendSms: false }).includePayLink).toBe(true);
  });

  test('a re-service sheet marks its review ask (wrapUpReviewAsk) only beside requestReview true', () => {
    expect(wrapUpFields({ ...base, reviewMarker: true })).toMatchObject({ requestReview: true, wrapUpReviewAsk: true });
    expect(wrapUpFields({ ...base, reviewMarker: true, willReview: false })).not.toHaveProperty('wrapUpReviewAsk');
    expect(wrapUpFields({ ...base })).not.toHaveProperty('wrapUpReviewAsk');
  });

  test('a sheet whose text carries no pay link (a pest re-service) posts false whatever the choice', () => {
    expect(wrapUpFields({ ...base, noPayLink: true }).includePayLink).toBe(false);
    expect(wrapUpFields({ ...base, noPayLink: true, willInvoice: true, includePayLink: true }).includePayLink).toBe(false);
    expect(wrapUpFields({ ...base, noPayLink: true, sendSms: false }).includePayLink).toBe(false);
    expect(wrapUpFields({ ...base, noPayLink: false, sendSms: false }).includePayLink).toBe(true);
  });

  test('a typed next-visit note posts beside the id of the visit shown; blank or untouched posts neither', () => {
    expect(wrapUpFields({ ...base, nextVisitNote: '  Gate code changed ', nextVisit: { id: 'v2' } })).toMatchObject({ nextVisitAdjustmentNote: 'Gate code changed', nextVisitId: 'v2' });
    expect(wrapUpFields({ ...base, nextVisitNote: 'Gate code changed' })).not.toHaveProperty('nextVisitId');
    expect(wrapUpFields({ ...base, nextVisitNote: '   ', nextVisit: { id: 'v2' } })).toEqual(wrapUpFields(base));
  });
});

describe('the Wrap-up guards', () => {
  test('the override must be 1 to 720 minutes, and only an admin has one', () => {
    expect(adjustedTimeProblem({ isAdmin: true, adjusted: '800' })).toBe('Adjusted time on site must be 1–720 minutes.');
    expect(adjustedTimeProblem({ isAdmin: true, adjusted: 'x' })).toBeTruthy();
    expect(adjustedTimeProblem({ isAdmin: true, adjusted: '' })).toBeNull();
    expect(adjustedTimeProblem({ isAdmin: true, adjusted: '45' })).toBeNull();
    expect(adjustedTimeProblem({ isAdmin: false, adjusted: '800' })).toBeNull();
  });

  test('a custom timing needs a time, and only while the review is asked for', () => {
    expect(reviewTimeMissingProblem({ willReview: true, reviewTiming: 'custom', reviewCustomAt: '' })).toBe('Choose a review request time.');
    expect(reviewTimeMissingProblem({ willReview: false, reviewTiming: 'custom', reviewCustomAt: '' })).toBeNull();
    expect(customTimeProblem({ willReview: true, reviewTiming: 'custom', reviewCustomAt: '2020-01-01T10:00' })).toBe('Choose a future review request time.');
    expect(customTimeProblem({ willReview: true, reviewTiming: 'auto', reviewCustomAt: '' })).toBeNull();
  });

  test('the preview is read again for Automatic, and for any timing while the scheduler is unknown', () => {
    expect(previewRecheckWanted({ willReview: true, reviewTiming: 'auto', schedulerStateKnown: true })).toBe(true);
    expect(previewRecheckWanted({ willReview: true, reviewTiming: 'tomorrow_8', schedulerStateKnown: true })).toBe(false);
    expect(previewRecheckWanted({ willReview: true, reviewTiming: 'tomorrow_8', schedulerStateKnown: false })).toBe(true);
    expect(previewRecheckWanted({ willReview: false, reviewTiming: 'auto', schedulerStateKnown: false })).toBe(false);
  });
});

describe('re-entry seeds and billing facts', () => {
  test('seeds are whole positive minutes per side, else 0; a moved side is never clobbered', () => {
    expect(reentrySeedsFrom({ exteriorMinutes: '30.4', interiorMinutes: -5 })).toEqual({ exteriorMinutes: 30, interiorMinutes: 0 });
    expect(reentrySeedsFrom(null)).toEqual({ exteriorMinutes: 0, interiorMinutes: 0 });
    expect(adoptSeed(null, undefined, 30)).toBe(30);
    expect(adoptSeed(30, 30, 45)).toBe(45);
    expect(adoptSeed(35, 30, 45)).toBe(35);
    expect(adoptSeed(35, 30, 0)).toBe(0);
  });

  test('a label note makes the exterior seed the minimum', () => {
    const seeds = reentrySeedsFrom({ exteriorMinutes: 30, interiorMinutes: 0, labelNote: 'Label: keep off until dry.' });
    expect(seeds.labelNote).toBe('Label: keep off until dry.');
    expect(exteriorFloor(seeds)).toBe(30);
    expect(stepReentry(-5, exteriorFloor(seeds))(30)).toBe(30);
    expect(exteriorFloor(reentrySeedsFrom({ exteriorMinutes: 30 }))).toBe(0);
  });

  test('a step stays between 0 and 1440', () => {
    expect(stepReentry(-5)(3)).toBe(0);
    expect(stepReentry(15)(1435)).toBe(1440);
    expect(stepReentry(5)(null)).toBe(5);
  });

  test('a confirmed payer gets the banner; a visit that bills shows no banner without one', () => {
    expect(wrapUpBilling({ estimatedPrice: 90, createInvoiceOnComplete: true, billedToPayer: { name: 'Fixture Group' } }).payerBanner).toMatch(/^Billed to Fixture Group/);
    expect(wrapUpBilling({ estimatedPrice: 90, createInvoiceOnComplete: true, billedToPayer: { name: 'Fixture Group' } }, true)).toEqual({ willInvoice: false, reviewAwaitsPayment: false, payerBanner: null });
    expect(wrapUpBilling({ estimatedPrice: 90, createInvoiceOnComplete: true })).toEqual({ willInvoice: true, reviewAwaitsPayment: true, payerBanner: null });
    expect(wrapUpBilling(undefined).willInvoice).toBe(false);
  });

  test('only a completed visit offers to skip the saved card', () => {
    const service = { billingLane: { canSkipCardCharge: true } };
    expect(wrapUpBilling(service).canSkipCardCharge).toBe(true);
    for (const outcome of ['inspection_only', 'customer_declined']) {
      expect(wrapUpBilling(service, false, outcome)).not.toHaveProperty('canSkipCardCharge');
    }
  });
});

describe('Visit-1 trapping same-day exclusion helper', () => {
  test('matches Visit-1 trapping and ignores follow-ups, Visit 2+, and combined trapping+exclusion jobs', () => {
    expect(isVisit1RodentTrapping({ serviceKey: 'rodent_trapping', serviceType: 'Rodent Trapping Service' })).toBe(true);
    expect(isVisit1RodentTrapping({ service_key: 'rodent_trapping', visit_number: 1 })).toBe(true);
    expect(isVisit1RodentTrapping({ serviceKey: 'rodent_trap_check_additional', serviceType: 'Rodent Trap Check - Additional' })).toBe(false);
    expect(isVisit1RodentTrapping({ serviceKey: 'rodent_trapping_followup', serviceType: 'Rodent Trapping Follow-Up' })).toBe(false);
    expect(isVisit1RodentTrapping({ serviceKey: 'rodent_trapping', followupIncluded: true })).toBe(false);
    expect(isVisit1RodentTrapping({ serviceKey: 'rodent_trapping', visitNumber: 2 })).toBe(false);
    expect(isVisit1RodentTrapping({ serviceKey: 'rodent_trapping_exclusion', serviceType: 'Rodent Trapping & Exclusion' })).toBe(false);
    expect(isVisit1RodentTrapping({ serviceKey: 'lawn_care', serviceType: 'Lawn Care' })).toBe(false);
  });

  test('builds the admin pipeline new-estimate prefill URL with rodent_exclusion interest and customerId only (no PII in URL)', () => {
    const href = exclusionQuoteHref({
      customerId: 'cust-12',
      customerName: 'Alex Smith',
      address: '400 Pine Rd',
    });
    expect(href).toBe('/admin/pipeline?tab=new&serviceInterest=rodent_exclusion&customerId=cust-12');
    expect(href).not.toContain('Alex');
    expect(href).not.toContain('Pine');
  });

  test('extends same-day exclusion prompt to Rodent Inspection visits without matching trapping/exclusion combos', () => {
    expect(isRodentInspectionVisit({ serviceKey: 'rodent_inspection', serviceType: 'Rodent Inspection' })).toBe(true);
    expect(isRodentInspectionVisit({ serviceKey: 'rodent_trapping', serviceType: 'Rodent Trapping' })).toBe(false);
    expect(isRodentInspectionVisit({ serviceKey: 'rodent_exclusion', serviceType: 'Rodent Exclusion' })).toBe(false);
    expect(sameDayExclusionPromptCopy({ serviceKey: 'rodent_inspection' })).toMatch(/Rodent inspection complete/);
    expect(sameDayExclusionPromptCopy({ serviceKey: 'rodent_trapping', visitNumber: 1 })).toMatch(/Visit-1 trapping complete/);
    expect(sameDayExclusionPromptCopy({ serviceKey: 'lawn_care' })).toBeNull();
  });
});

describe('wrapUpFooterStatus', () => {
  const mk = (view = {}) => ({
    enabled: true,
    view: {
      choice: { sendSms: true, includePayLink: true, requestReview: true, spotFlag: null },
      willReview: true,
      suppression: null,
      willInvoice: false,
      payerBanner: null,
      spotFlagEnabled: true,
      composer: { reviewCustomNote: '', reviewDelayDays: '', reviewFollowupCount: '', followups: [] },
      ...view,
    },
  });

  test('returns empty arrays on untouched default wrap-up', () => {
    expect(wrapUpFooterStatus(mk())).toEqual({ warnings: [], notes: [] });
    expect(wrapUpFooterStatus({ enabled: false })).toEqual({ warnings: [], notes: [] });
  });

  test('flags manual OFF toggles as warnings without false-warning suppressed reviews', () => {
    expect(wrapUpFooterStatus(mk({
      choice: { sendSms: false, includePayLink: true, requestReview: false, spotFlag: null },
      willReview: false,
    })).warnings).toEqual(['Completion text is OFF', 'Review ask is OFF']);

    // Already-reviewed / suppressed customer should NOT trigger Review ask is OFF warning
    expect(wrapUpFooterStatus(mk({
      willReview: false,
      suppression: 'already_reviewed',
    })).warnings).toEqual([]);

    // Invoicing visit with pay link unchecked warns
    expect(wrapUpFooterStatus(mk({
      willInvoice: true,
      choice: { sendSms: true, includePayLink: false, requestReview: true, spotFlag: null },
    })).warnings).toEqual(['Pay link is OFF']);
  });

  test('surfaces selected estimate, queued follow-ups, and custom review notes', () => {
    expect(wrapUpFooterStatus(mk({
      choice: { sendSms: true, includePayLink: true, requestReview: true, spotFlag: { serviceKey: 'lawn_care' } },
      composer: { reviewCustomNote: 'Swept webs', reviewDelayDays: '', reviewChannel: '', reviewFollowupCount: '', followups: [{ id: 'f1', delayDays: '7', text: 'Checking in.' }] },
    })).notes).toEqual(['Estimate: Lawn Care', '1 follow-up text queued', 'Custom review text']);
  });
});
