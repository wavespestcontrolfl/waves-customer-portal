const {
  isEstimateCustomerViewable,
  isEstimateAcceptActive,
  adminDraftPreviewEligible,
  isEstimateExtensionRequestEligible,
  estimateOffCustomerSurface,
  estimateClosedOnline,
} = require('../routes/estimate-public');

const FUTURE = new Date(Date.now() + 86400000).toISOString();
const PAST = new Date(Date.now() - 86400000).toISOString();

describe('estimateOffCustomerSurface (the one verdict every public predicate shares)', () => {
  const held = JSON.stringify({ estimatorEngine: { reprice_pending_at: '2026-09-03T12:00:00Z' } });
  const invalidated = JSON.stringify({ estimatorEngine: { linkage_invalidated_at: '2026-09-03T12:00:00Z' } });
  const pending = JSON.stringify({ estimatorEngine: { invalidation_pending_at: '2026-09-03T12:00:00Z' } });
  it('is true for a linkage marker OR a clarify re-price hold, false otherwise', () => {
    expect(estimateOffCustomerSurface({ estimate_data: held })).toBe(true);
    expect(estimateOffCustomerSurface({ estimate_data: invalidated })).toBe(true);
    expect(estimateOffCustomerSurface({ estimate_data: pending })).toBe(true);
    expect(estimateOffCustomerSurface({ estimate_data: JSON.stringify({ estimatorEngine: {} }) })).toBe(false);
    expect(estimateOffCustomerSurface({ estimate_data: null })).toBe(false);
    // The quote intake's county-roll verdict is off-surface too (view,
    // SSR, accept, asks — and after a generic unarchive).
    expect(estimateOffCustomerSurface({ estimate_data: { addressUnverified: true } })).toBe(true);
    expect(estimateOffCustomerSurface({ estimate_data: JSON.stringify({ addressUnverified: true }) })).toBe(true);
    expect(estimateOffCustomerSurface({ estimate_data: { addressUnverified: false } })).toBe(false);
    expect(isEstimateCustomerViewable({ status: 'sent', expires_at: FUTURE, estimate_data: { addressUnverified: true } })).toBe(false);
    expect(estimateOffCustomerSurface({})).toBe(false);
  });
  it('is the util verdict (estimate-claim-sql), shared with the add-service request that judges a LOCKED row (codex r10 P0)', () => {
    const { estimateOffCustomerSurface: util } = require('../utils/estimate-claim-sql');
    expect(estimateOffCustomerSurface).toBe(util);
    const { isEstimateAddServiceRequestable } = require('../services/estimate-add-service-request');
    expect(isEstimateAddServiceRequestable({ status: 'sending', expires_at: FUTURE, estimate_data: held })).toBe(false);
    expect(isEstimateAddServiceRequestable({ status: 'accepted', estimate_data: held })).toBe(false);
    expect(isEstimateAddServiceRequestable({ status: 'sent', expires_at: FUTURE, estimate_data: invalidated })).toBe(false);
    expect(isEstimateAddServiceRequestable({ status: 'sent', expires_at: FUTURE, estimate_data: JSON.stringify({ estimatorEngine: {} }) })).toBe(true);
    expect(isEstimateAddServiceRequestable({ status: 'accepted' })).toBe(true);
  });

  it('is the ONLY hold read on the public predicates — a surface that reads the linkage markers alone is the r7 regression shape', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../routes/estimate-public.js'), 'utf8');
    const predicates = ['function isEstimateAskAnswerable', 'function isEstimateAcceptActive', 'function isEstimateCustomerViewable', 'function isEstimateExtensionRequestEligible'];
    for (const name of predicates) {
      const start = src.indexOf(name);
      expect(start).toBeGreaterThan(-1);
      const body = src.slice(start, src.indexOf('\n}\n', start));
      expect(body).toContain('estimateOffCustomerSurface(estimate)');
      expect(body).not.toContain('estimateLinkageInvalidated(');
      expect(body).not.toContain('repricePendingActive(');
    }
    // The decline guard is the one split read: linkage → 404, hold → the documented 409.
    const decline = src.slice(src.indexOf('function resolveEstimateDeclineGuard'), src.indexOf('function buildAcceptSuccessPayload'));
    expect(decline).toContain('estimateLinkageInvalidated(estimate)');
    expect(decline).toContain('repricePendingActive(');
    // The pinned document render and the legacy SSR gate share the verdict too.
    expect(src).toContain('&& !estimateOffCustomerSurface(estimate);');
    expect(src).toContain('|| estimateOffCustomerSurface(estimate)');
  });
});

describe('isEstimateCustomerViewable (React /:token/data security gate)', () => {
  it('serves a published, unexpired estimate', () => {
    expect(isEstimateCustomerViewable({ status: 'sent', expires_at: FUTURE })).toBe(true);
    expect(isEstimateCustomerViewable({ status: 'viewed', expires_at: FUTURE })).toBe(true);
    expect(isEstimateCustomerViewable({ status: 'sending', expires_at: FUTURE })).toBe(true);
  });

  it('serves a mid-send row whose expiry is not written yet (sending, null expiry)', () => {
    // sendEstimateNow texts the link before the final expires_at write, so a
    // freshly claimed 'sending' row can momentarily have a null expiry.
    expect(isEstimateCustomerViewable({ status: 'sending', expires_at: null })).toBe(true);
  });

  it('withholds unpublished estimates: drafts and scheduled sends', () => {
    expect(isEstimateCustomerViewable({ status: 'draft', expires_at: FUTURE })).toBe(false);
    expect(isEstimateCustomerViewable({ status: 'draft', expires_at: null })).toBe(false);
    // Scheduled sends carry a FUTURE expiry but haven't gone out yet.
    expect(isEstimateCustomerViewable({ status: 'scheduled', expires_at: FUTURE })).toBe(false);
  });

  it('withholds a published estimate whose expiry has passed', () => {
    expect(isEstimateCustomerViewable({ status: 'sent', expires_at: PAST })).toBe(false);
  });

  it('withholds expired / send_failed / archived estimates', () => {
    expect(isEstimateCustomerViewable({ status: 'expired', expires_at: FUTURE })).toBe(false);
    expect(isEstimateCustomerViewable({ status: 'send_failed', expires_at: FUTURE })).toBe(false);
    // A clarify re-price HOLD renders nothing, whatever the status (pre-push codex P0 on #3804).
    const held = JSON.stringify({ estimatorEngine: { reprice_pending_at: '2026-09-03T12:00:00Z', reprice_attempt: 'att-1' } });
    expect(isEstimateCustomerViewable({ status: 'sending', expires_at: FUTURE, estimate_data: held })).toBe(false);
    expect(isEstimateCustomerViewable({ status: 'sent', expires_at: FUTURE, estimate_data: held })).toBe(false);
    // …including a held row staff flipped to a terminal (codex r5 P0 on #3804).
    expect(isEstimateCustomerViewable({ status: 'declined', expires_at: FUTURE, estimate_data: held })).toBe(false);
    expect(isEstimateCustomerViewable({ status: 'accepted', expires_at: FUTURE, estimate_data: held })).toBe(false);
    expect(isEstimateCustomerViewable({ status: 'sent', expires_at: FUTURE, estimate_data: JSON.stringify({ estimatorEngine: {} }) })).toBe(true);
    expect(isEstimateCustomerViewable({ status: 'sent', expires_at: FUTURE, archived_at: PAST })).toBe(false);
  });

  it('still serves accepted/declined terminal views (legacy parity), even past expiry', () => {
    expect(isEstimateCustomerViewable({ status: 'accepted', expires_at: PAST })).toBe(true);
    expect(isEstimateCustomerViewable({ status: 'declined', expires_at: PAST })).toBe(true);
  });

  it('withholds linkage-invalidated rows — full AND pending markers, even accepted (PR #3304 r23)', () => {
    const invalidated = JSON.stringify({ estimatorEngine: { linkage_invalidated_at: FUTURE } });
    const pending = JSON.stringify({ estimatorEngine: { invalidation_pending_at: FUTURE } });
    // The PENDING marker precedes the archive (the reconciler defers behind
    // a live delivery claim) — the token must die on the marker alone.
    expect(isEstimateCustomerViewable({ status: 'sent', expires_at: FUTURE, estimate_data: invalidated })).toBe(false);
    expect(isEstimateCustomerViewable({ status: 'sent', expires_at: FUTURE, estimate_data: pending })).toBe(false);
    // Acceptance doesn't change whose data the row was composed from.
    expect(isEstimateCustomerViewable({ status: 'accepted', expires_at: FUTURE, estimate_data: pending })).toBe(false);
  });
});

describe('isEstimateAcceptActive — unpublished/expiry hardening', () => {
  it('rejects unpublished estimates (draft and scheduled)', () => {
    expect(isEstimateAcceptActive({ status: 'draft', expires_at: FUTURE })).toBe(false);
    expect(isEstimateAcceptActive({ status: 'scheduled', expires_at: FUTURE })).toBe(false);
  });

  it('rejects expired and already-terminal estimates', () => {
    expect(isEstimateAcceptActive({ status: 'sent', expires_at: PAST })).toBe(false);
    expect(isEstimateAcceptActive({ status: 'accepted', expires_at: FUTURE })).toBe(false);
    expect(isEstimateAcceptActive({ status: 'declined', expires_at: FUTURE })).toBe(false);
  });

  it('rejects a row under a clarify re-price hold — no public mutation may run on (or overwrite the marker off) a held row (pre-push codex P0 on #3804)', () => {
    const held = JSON.stringify({ estimatorEngine: { reprice_pending_at: '2026-09-03T12:00:00Z', reprice_attempt: 'att-1' } });
    expect(isEstimateAcceptActive({ status: 'sent', expires_at: FUTURE, estimate_data: held })).toBe(false);
    expect(isEstimateAcceptActive({ status: 'sending', expires_at: null, estimate_data: held })).toBe(false);
    expect(isEstimateAcceptActive({ status: 'sent', expires_at: FUTURE, estimate_data: JSON.stringify({ estimatorEngine: {} }) })).toBe(true);
  });

  it('rejects linkage-invalidated rows — pending marker alone blocks acceptance (PR #3304 r23)', () => {
    const pending = JSON.stringify({ estimatorEngine: { invalidation_pending_at: FUTURE } });
    expect(isEstimateAcceptActive({ status: 'sent', expires_at: FUTURE, estimate_data: pending })).toBe(false);
  });
});

describe('resolveEstimateDeclineGuard — linkage-invalidation fail-closed (PR #3304 GH r5)', () => {
  const { resolveEstimateDeclineGuard } = require('../routes/estimate-public');

  it('a pending marker 404s the decline — a stale token must not mint a terminal the release then preserves', () => {
    const pending = JSON.stringify({ estimatorEngine: { invalidation_pending_at: FUTURE } });
    expect(resolveEstimateDeclineGuard({ status: 'sending', expires_at: FUTURE, estimate_data: pending }))
      .toEqual({ ok: false, status: 404, error: 'Estimate not found' });
    const invalidated = JSON.stringify({ estimatorEngine: { linkage_invalidated_at: FUTURE } });
    expect(resolveEstimateDeclineGuard({ status: 'sent', expires_at: FUTURE, estimate_data: invalidated }))
      .toEqual({ ok: false, status: 404, error: 'Estimate not found' });
  });

  it('the county-roll address block 404s the decline like every other off-surface token route — never the hold\'s 409 (codex #4667 r25 P0)', () => {
    const blocked = JSON.stringify({ addressUnverified: true, addressUnverifiedFlag: { source: 'county_roll', reason: 'r' } });
    for (const status of ['sending', 'sent', 'viewed', 'declined']) {
      expect(resolveEstimateDeclineGuard({ status, expires_at: FUTURE, estimate_data: blocked }))
        .toEqual({ ok: false, status: 404, error: 'Estimate not found' });
    }
    // A lifted block (clean verdict) declines again.
    expect(resolveEstimateDeclineGuard({ status: 'sent', expires_at: FUTURE, estimate_data: JSON.stringify({ addressUnverified: false }) }))
      .toEqual({ ok: true });
  });

  it('an unmarked sendable row still declines', () => {
    expect(resolveEstimateDeclineGuard({ status: 'sent', expires_at: FUTURE, estimate_data: null }))
      .toEqual({ ok: true });
  });

  it('a clarify re-price hold refuses the decline with the accept path\'s 409 — a held row must not become a full-rendering stale terminal (codex r4 P1 on #3804)', () => {
    const held = JSON.stringify({ estimatorEngine: { reprice_pending_at: '2026-09-03T12:00:00Z', reprice_attempt: 'att-1' } });
    for (const status of ['sending', 'sent', 'viewed']) {
      expect(resolveEstimateDeclineGuard({ status, expires_at: FUTURE, estimate_data: held }))
        .toEqual({ ok: false, status: 409, error: 'This estimate is being re-priced — please try again in a few minutes' });
    }
    // The pre-read path without estimate_data keeps its answer (the UPDATE carries the predicate).
    expect(resolveEstimateDeclineGuard({ status: 'sent', expires_at: FUTURE })).toEqual({ ok: true });
  });

  it('accepts published estimates, incl. a mid-send row with no expiry yet', () => {
    expect(isEstimateAcceptActive({ status: 'sent', expires_at: FUTURE })).toBe(true);
    expect(isEstimateAcceptActive({ status: 'viewed', expires_at: FUTURE })).toBe(true);
    // Preserves the existing onetime-breakdown expectation (viewed + null expiry).
    expect(isEstimateAcceptActive({ status: 'viewed', expires_at: null })).toBe(true);
  });
});

describe('adminDraftPreviewEligible (staff draft preview — cheap half of the /data bypass)', () => {
  it('is eligible only for unpublished rows with the explicit param', () => {
    expect(adminDraftPreviewEligible({ status: 'draft' }, '1')).toBe(true);
    expect(adminDraftPreviewEligible({ status: 'scheduled' }, '1')).toBe(true);
  });

  it('requires ?adminPreview=1 exactly', () => {
    expect(adminDraftPreviewEligible({ status: 'draft' }, undefined)).toBe(false);
    expect(adminDraftPreviewEligible({ status: 'draft' }, '')).toBe(false);
    expect(adminDraftPreviewEligible({ status: 'draft' }, 'true')).toBe(false);
  });

  it('never applies to published/terminal/archived rows — they keep the normal gate', () => {
    expect(adminDraftPreviewEligible({ status: 'sent' }, '1')).toBe(false);
    expect(adminDraftPreviewEligible({ status: 'viewed' }, '1')).toBe(false);
    expect(adminDraftPreviewEligible({ status: 'expired' }, '1')).toBe(false);
    expect(adminDraftPreviewEligible({ status: 'send_failed' }, '1')).toBe(false);
    expect(adminDraftPreviewEligible({ status: 'accepted' }, '1')).toBe(false);
    expect(adminDraftPreviewEligible({ status: 'draft', archived_at: PAST }, '1')).toBe(false);
    expect(adminDraftPreviewEligible(null, '1')).toBe(false);
  });
});

describe('isEstimateExtensionRequestEligible (expired-page "Request an extension")', () => {
  it.each(['expired', 'sent', 'viewed', 'send_failed'])('withholds the extension offer for a published fixed-validity %s bid', (status) => {
    const row = { status, sent_at: PAST, expires_at: PAST };
    const data = { proposal: { validThrough: '2020-01-01' } };
    expect(isEstimateExtensionRequestEligible({ ...row, estimate_data: data })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ ...row, estimate_data: JSON.stringify(data) })).toBe(false);
  });

  it('never extends a plan_restart quote — the Restart button re-prices; the expired token stays dead (codex GH #3671 r9 P1)', () => {
    expect(isEstimateExtensionRequestEligible({ status: 'sent', sent_at: PAST, expires_at: PAST, source: 'plan_restart' })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ status: 'expired', sent_at: PAST, source: 'plan_restart' })).toBe(false);
  });

  it('never extends a plan offer quote: the offer has its own end date and the customer\'s way back is the office (owner 2026-11-19)', () => {
    const offer = { jobId: 'job-1', endsAt: '2026-12-22T17:38:16.650Z', firstVisitFrom: '2027-02-15' };
    const estimate_data = { planStart: { serviceKey: 'pest_control', offer } };
    for (const status of ['sent', 'viewed', 'expired']) {
      const row = { status, sent_at: PAST, viewed_at: PAST, expires_at: PAST, source: 'plan_start' };
      expect(isEstimateExtensionRequestEligible({ ...row, estimate_data })).toBe(false);
      expect(isEstimateExtensionRequestEligible({ ...row, estimate_data: JSON.stringify(estimate_data) })).toBe(false);
      // The same expired plan_start quote with no offer stamp extends as before.
      expect(isEstimateExtensionRequestEligible({ ...row, estimate_data: { planStart: { serviceKey: 'pest_control' } } })).toBe(true);
    }
  });

  it.each(['top_dressing', 'dethatching'])('never extends a quote that priced %s: Waves does not do it (owner 2026-12-26)', (service) => {
    const quote = (key) => ({ result: { oneTime: { items: [{ service: key, name: key, price: 250 }] } } });
    const row = { status: 'expired', sent_at: PAST, expires_at: PAST };
    expect(isEstimateExtensionRequestEligible({ ...row, estimate_data: quote(service) })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ ...row, estimate_data: JSON.stringify(quote(service)) })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ ...row, estimate_data: quote('plugging') })).toBe(true);
  });

  it('qualifies published (sent_at/viewed_at) estimates that died of expiry — by date or by the sweep', () => {
    expect(isEstimateExtensionRequestEligible({ status: 'sent', sent_at: PAST, expires_at: PAST })).toBe(true);
    expect(isEstimateExtensionRequestEligible({ status: 'viewed', sent_at: PAST, viewed_at: PAST, expires_at: PAST })).toBe(true);
    // viewed_at alone is publication evidence too (a viewed row whose sent_at
    // write was lost is still plainly in the customer's hands).
    expect(isEstimateExtensionRequestEligible({ status: 'viewed', viewed_at: PAST, expires_at: PAST })).toBe(true);
    // The daily sweep flips status to 'expired'; a SENT one stays eligible
    // even if expires_at were somehow missing.
    expect(isEstimateExtensionRequestEligible({ status: 'expired', sent_at: PAST, expires_at: PAST })).toBe(true);
    expect(isEstimateExtensionRequestEligible({ status: 'expired', sent_at: PAST, expires_at: null })).toBe(true);
    // A date-expired send_failed row qualifies only when some channel actually
    // delivered enough to stamp sent_at — then the customer really has the link.
    expect(isEstimateExtensionRequestEligible({ status: 'send_failed', sent_at: PAST, expires_at: PAST })).toBe(true);
  });

  it('refuses a row under a clarify re-price hold, whatever its status — the renderer refuses it, so an auto-grant would re-send a dead link (codex r7 P0 on #3804)', () => {
    const held = JSON.stringify({ estimatorEngine: { reprice_pending_at: '2026-09-03T12:00:00Z', reprice_attempt: 'att-1' } });
    // The r7 shape: a held row parked send_failed that once had a view, past its expiry.
    expect(isEstimateExtensionRequestEligible({ status: 'send_failed', viewed_at: PAST, expires_at: PAST, estimate_data: held })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ status: 'expired', sent_at: PAST, expires_at: PAST, estimate_data: held })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ status: 'viewed', viewed_at: PAST, expires_at: PAST, estimate_data: held })).toBe(false);
    // Same row without the marker is the eligible baseline.
    expect(isEstimateExtensionRequestEligible({ status: 'send_failed', viewed_at: PAST, expires_at: PAST, estimate_data: JSON.stringify({ estimatorEngine: {} }) })).toBe(true);
  });

  it('rejects estimates that still render in full (nothing to extend from the expired screen)', () => {
    expect(isEstimateExtensionRequestEligible({ status: 'sent', sent_at: PAST, expires_at: FUTURE })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ status: 'accepted', sent_at: PAST, expires_at: PAST })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ status: 'declined', sent_at: PAST, expires_at: PAST })).toBe(false);
  });

  it('rejects rows without publication evidence — incl. the sweep-expired never-sent draft', () => {
    // The expiration sweep flips ANY past-due non-terminal row to 'expired',
    // including drafts that never went out. Status alone must not qualify.
    expect(isEstimateExtensionRequestEligible({ status: 'expired', expires_at: PAST })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ status: 'expired', sent_at: null, viewed_at: null, expires_at: null })).toBe(false);
    // A send_failed row that never delivered anything has no link to extend.
    expect(isEstimateExtensionRequestEligible({ status: 'send_failed', expires_at: PAST })).toBe(false);
  });

  it('rejects unpublished, archived, and missing rows', () => {
    expect(isEstimateExtensionRequestEligible({ status: 'draft', expires_at: PAST })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ status: 'scheduled', expires_at: PAST })).toBe(false);
    expect(isEstimateExtensionRequestEligible({ status: 'sent', sent_at: PAST, expires_at: PAST, archived_at: PAST })).toBe(false);
    expect(isEstimateExtensionRequestEligible(null)).toBe(false);
    expect(isEstimateExtensionRequestEligible(undefined)).toBe(false);
  });

  it('a mid-send row with no expiry yet is NOT eligible (nothing has expired)', () => {
    expect(isEstimateExtensionRequestEligible({ status: 'sending', sent_at: PAST, expires_at: null })).toBe(false);
  });
});

describe('estimateClosedOnline (the builder Readiness card)', () => {
  test.each([
    ['a draft', { status: 'draft', expires_at: null }, false],
    ['a scheduled send', { status: 'scheduled', expires_at: FUTURE }, false],
    ['an open sent proposal', { status: 'sent', expires_at: FUTURE }, false],
    ['a viewed proposal past its expiry', { status: 'viewed', expires_at: PAST }, true],
    ['a won proposal', { status: 'accepted', expires_at: FUTURE }, true],
    ['a declined proposal', { status: 'declined', expires_at: FUTURE }, true],
    ['an expired proposal', { status: 'expired', expires_at: PAST }, true],
    ['an archived proposal', { status: 'sent', expires_at: FUTURE, archived_at: PAST }, true],
  ])('%s: closed = %s', (_label, row, closed) => {
    expect(estimateClosedOnline(row)).toBe(closed);
  });
});

