// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  QUOTE_DRAFT_KEY_PREFIX,
  QUOTE_DRAFT_TTL_MS,
  clearAllQuoteDrafts,
  clearQuoteDraft,
  loadQuoteDraft,
  quoteDraftStaffScope,
  saveQuoteDraft,
  pickQuoteDraftFields,
} from './quoteDraftAutosave';
import { clearStaffDeviceData } from './adminAuth';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe('quoteDraftAutosave', () => {
  it('scopes drafts per staff account, preserves customer/lead IDs and top-4 plan options, and excludes lookup measurements, specialty toggles, and safety flags', () => {
    localStorage.setItem('waves_admin_token', 'token-a');
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'staff-1', email: 'a@waves.test' }));
    const scopeA = quoteDraftStaffScope();
    expect(scopeA).toBe('staff-1');

    const saved = saveQuoteDraft(scopeA, {
      customerId: 'cust-99',
      leadId: 'lead-12',
      propertyId: 'prop-7',
      address: '100 Palm Way, Bradenton, FL 34203',
      customerName: 'Pat Sample',
      homeSqFt: '4500',
      lotSqFt: '18000',
      stories: '1',
      propertyType: 'Single Family',
      svcPest: true,
      svcOnetimeLawn: true,
      otLawnType: 'FUNGICIDE',
      lawnFreq: '12',
      bermudaSuppression: true,
      waiveWaveGuardSetupFee: true,
      _footprintUnknownLookup: true,
      _offerTiersDeclined: true,
    }, 1000, {
      linkedLead: { id: 'lead-12', name: 'Pat Sample' },
      pickedContact: { customerPhone: '941-555-0100', customerEmail: 'pat@example.invalid' },
    });
    expect(saved).toBe(true);

    const restored = loadQuoteDraft(scopeA, 2000);
    expect(restored).toEqual({
      savedAt: 1000,
      form: {
        customerId: 'cust-99',
        leadId: 'lead-12',
        propertyId: 'prop-7',
        address: '100 Palm Way, Bradenton, FL 34203',
        customerName: 'Pat Sample',
        lawnFreq: '12',
        svcPest: true,
      },
      meta: {
        linkedLead: { id: 'lead-12', name: 'Pat Sample' },
        pickedContact: { customerPhone: '941-555-0100', customerEmail: 'pat@example.invalid' },
      },
    });
    expect(restored.form).not.toHaveProperty('homeSqFt');
    expect(restored.form).not.toHaveProperty('lotSqFt');
    expect(restored.form).not.toHaveProperty('stories');
    expect(restored.form).not.toHaveProperty('propertyType');
    expect(restored.form).not.toHaveProperty('svcOnetimeLawn');
    expect(restored.form).not.toHaveProperty('bermudaSuppression');
    expect(restored.form).not.toHaveProperty('waiveWaveGuardSetupFee');
    expect(loadQuoteDraft('staff-2', 2000)).toBeNull();
  });

  it('keeps a customer note marked for the customer, and leaves an old unmarked note unmarked', () => {
    expect(pickQuoteDraftFields({ notes: 'See you soon', clientNoteShown: true })).toEqual({ notes: 'See you soon', clientNoteShown: true });
    expect(pickQuoteDraftFields({ notes: 'Office only' })).toEqual({ notes: 'Office only' });
  });

  it('expires drafts older than 24 hours and ignores blank forms', () => {
    expect(saveQuoteDraft('staff-1', { address: '   ', svcPest: false }, 1000)).toBe(false);
    expect(localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}staff-1`)).toBeNull();

    saveQuoteDraft('staff-1', { address: '200 Oak St', svcLawn: true }, 1000);
    expect(loadQuoteDraft('staff-1', 1000 + QUOTE_DRAFT_TTL_MS + 1)).toBeNull();
    expect(localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}staff-1`)).toBeNull();
  });

  it('clears saved drafts on explicit clear and on staff logout via clearStaffDeviceData', () => {
    saveQuoteDraft('staff-1', { address: '300 Bay Dr', svcMosquito: true }, 1000);
    saveQuoteDraft('staff-2', { address: '400 Gulf Dr', svcTermiteBait: true }, 1000);

    clearQuoteDraft('staff-1');
    expect(loadQuoteDraft('staff-1', 2000)).toBeNull();
    expect(loadQuoteDraft('staff-2', 2000)).not.toBeNull();

    clearStaffDeviceData();
    expect(loadQuoteDraft('staff-2', 2000)).toBeNull();

    saveQuoteDraft('staff-3', { customerName: 'Alex Test', svcPest: true }, 1000);
    clearAllQuoteDrafts();
    expect(loadQuoteDraft('staff-3', 2000)).toBeNull();
  });

  it('returns null scope when logged out', () => {
    expect(quoteDraftStaffScope()).toBeNull();
  });
});
