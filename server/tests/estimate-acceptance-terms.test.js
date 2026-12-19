/**
 * Estimate acceptance terms (GATE_ESTIMATE_ACCEPTANCE_TERMS) — the copy
 * contract and the gate contract.
 *
 * - The version is PINNED: editing any line without bumping the version
 *   would let a new text be recorded under an old version string.
 * - The snapshot recorded on estimate_acceptances is the line + every
 *   drawer line, in order — what the customer could read above Accept.
 * - The gate is OFF by default in every env (fail closed).
 */

const crypto = require('crypto');
const serverText = require('../services/acceptance-terms-text');

// The EXACT text pinned together with its version (GH Codex r3 P1): a
// copy-only edit that forgets the version bump would let an already-open tab
// attest 'v2026-10' for text the customer never saw. Bump BOTH when editing.
// One version, two SCOPES (codex #5434 r1 P0): 'plan' carries the annual
// rate review sentence on its Services line; 'base' is byte-identical to
// the v2026-09 snapshot (its hash is v2026-09's pin) — rodent, one-time-only
// and one-time-toggle accepts never read, or get recorded under, the rate
// term.
const PINNED_VERSION = 'v2026-12';
const PINNED_SNAPSHOT_SHA256 = {
  plan: '1176de7d061637b0f5a30308103f158c55156f850d0777e4d2cb927921ee3e0a',
  base: '56a6a40c2780bb90a87717d83832501beb5db1109bc4c789ad423b46a3b8b59e',
};
const RATE_REVIEW_SENTENCE = 'Rates are reviewed once a year after your first 12 months, with at least 30 days’ written notice before any change.';
const SERVICE_DOCUMENTATION_TEXT = 'your technician may take photos, record short silent exterior video clips of the work, and dictate solo closeout notes (never recording customer conversations) for your visit recap and service record.';

describe('acceptance terms text', () => {
  test('version AND text are pinned together, per scope — edit the copy ⇒ bump the version and these hashes', () => {
    expect(serverText.ACCEPTANCE_TERMS_VERSION).toBe(PINNED_VERSION);
    expect(serverText.ACCEPTANCE_TERMS_SCOPES).toEqual(['plan', 'base']);
    for (const scope of serverText.ACCEPTANCE_TERMS_SCOPES) {
      const hash = crypto.createHash('sha256').update(serverText.acceptanceTermsSnapshot(scope), 'utf8').digest('hex');
      expect(hash).toBe(PINNED_SNAPSHOT_SHA256[scope]);
    }
  });

  test("the rate review sentence is the 'plan' Services line's and nothing else's", () => {
    expect(serverText.RATE_REVIEW_SENTENCE).toBe(RATE_REVIEW_SENTENCE);
    const plan = serverText.acceptanceTermsLines('plan');
    const base = serverText.acceptanceTermsLines('base');
    expect(plan[0].label).toBe('Services');
    expect(plan[0].text).toBe(`${base[0].text} ${RATE_REVIEW_SENTENCE}`);
    expect(plan.slice(1)).toEqual(base.slice(1));
    expect(serverText.acceptanceTermsSnapshot('plan')).toContain(RATE_REVIEW_SENTENCE);
    expect(serverText.acceptanceTermsSnapshot('base')).not.toContain(RATE_REVIEW_SENTENCE);
    // The one-liner above Accept is scope-free (owner ruling 2026-08-28: same steps, least words).
    expect(serverText.ACCEPTANCE_LINE).not.toContain('Rates are reviewed');
  });

  test('an unknown or absent scope is never served or snapshotted (fail closed)', () => {
    expect(serverText.normalizeAcceptanceTermsScope('plan')).toBe('plan');
    expect(serverText.normalizeAcceptanceTermsScope('base')).toBe('base');
    for (const bad of [undefined, null, '', 'PLAN', 'all', 'recurring', 0, {}]) {
      expect(serverText.normalizeAcceptanceTermsScope(bad)).toBeNull();
    }
    expect(() => serverText.acceptanceTermsSnapshot()).toThrow(/unknown scope/);
    expect(() => serverText.acceptanceTermsPayload('all')).toThrow(/unknown scope/);
  });

  test('copy is short: one line above Accept, six drawer lines including Service documentation', () => {
    expect(serverText.ACCEPTANCE_LINE.split(/\s+/).length).toBeLessThanOrEqual(20);
    expect(serverText.ACCEPTANCE_TERMS).toHaveLength(6);
    for (const t of serverText.ACCEPTANCE_TERMS) {
      expect(typeof t.label).toBe('string');
      expect(typeof t.text).toBe('string');
    }
    for (const scope of serverText.ACCEPTANCE_TERMS_SCOPES) {
      const lines = serverText.acceptanceTermsLines(scope);
      expect(lines).toHaveLength(6);
      expect(lines.find((l) => l.label === 'Service documentation')).toEqual({
        label: 'Service documentation',
        text: SERVICE_DOCUMENTATION_TEXT,
      });
    }
  });

  test.each(['plan', 'base'])('%s never carries a fee, interest or collection-cost clause (prospective-only rule)', (scope) => {
    const all = serverText.acceptanceTermsSnapshot(scope).toLowerCase();
    for (const banned of ['late fee', 'interest', 'collection cost', 'attorney', 'lien', 'credit bureau']) {
      expect(all).not.toContain(banned);
    }
  });

  test.each(['plan', 'base'])('%s snapshot = line + every drawer line, in order', (scope) => {
    const snap = serverText.acceptanceTermsSnapshot(scope);
    const lines = snap.split('\n');
    expect(lines[0]).toBe(serverText.ACCEPTANCE_LINE);
    const drawer = serverText.acceptanceTermsLines(scope);
    expect(lines).toHaveLength(1 + drawer.length);
    drawer.forEach((t, i) => {
      expect(lines[i + 1]).toBe(`${t.label} — ${t.text}`);
    });
  });

  test('payload shape served to the estimate page: the scope, its lines, and the one-time lines a plan can swap in', () => {
    expect(serverText.acceptanceTermsPayload('base')).toEqual({
      version: serverText.ACCEPTANCE_TERMS_VERSION,
      scope: 'base',
      line: serverText.ACCEPTANCE_LINE,
      terms: serverText.acceptanceTermsLines('base'),
    });
    expect(serverText.acceptanceTermsPayload('plan')).toEqual({
      version: serverText.ACCEPTANCE_TERMS_VERSION,
      scope: 'plan',
      line: serverText.ACCEPTANCE_LINE,
      terms: serverText.acceptanceTermsLines('plan'),
      oneTimeTerms: serverText.acceptanceTermsLines('base'),
    });
  });
});

describe('acceptance record customer-facing shape', () => {
  test('IP is masked to two octets, including IPv4-mapped IPv6', () => {
    expect(serverText.maskIpForCustomer('203.0.113.9')).toBe('203.0.x.x');
    expect(serverText.maskIpForCustomer('::ffff:203.0.113.9')).toBe('203.0.x.x');
    expect(serverText.maskIpForCustomer('2001:db8:85a3::8a2e:370:7334')).toBe('2001:db8:…');
    expect(serverText.maskIpForCustomer('::1')).toBeNull();
    expect(serverText.maskIpForCustomer('')).toBeNull();
    expect(serverText.maskIpForCustomer('not-an-ip')).toBeNull();
  });

  test('user agent reduces to a device · browser family', () => {
    expect(serverText.deviceLabelFromUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1')).toBe('iPhone · Safari');
    expect(serverText.deviceLabelFromUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0')).toBe('Windows · Edge');
    expect(serverText.deviceLabelFromUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0 Mobile/15E148 Safari/604.1')).toBe('iPhone · Chrome');
    expect(serverText.deviceLabelFromUserAgent('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/120.0 Mobile/15E148 Safari/605.1.15')).toBe('iPad · Firefox');
    expect(serverText.deviceLabelFromUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/120.0 Mobile/15E148 Safari/604.1')).toBe('iPhone · Edge');
    expect(serverText.deviceLabelFromUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36 EdgA/120.0')).toBe('Android · Edge');
    expect(serverText.deviceLabelFromUserAgent(null)).toBeNull();
  });
});

describe('GATE_ESTIMATE_ACCEPTANCE_TERMS', () => {
  const ORIGINAL = process.env.GATE_ESTIMATE_ACCEPTANCE_TERMS;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.GATE_ESTIMATE_ACCEPTANCE_TERMS;
    else process.env.GATE_ESTIMATE_ACCEPTANCE_TERMS = ORIGINAL;
    jest.resetModules();
  });

  test('off unless exactly "true"', () => {
    delete process.env.GATE_ESTIMATE_ACCEPTANCE_TERMS;
    jest.resetModules();
    expect(require('../config/feature-gates').isEnabled('estimateAcceptanceTerms')).toBe(false);
    process.env.GATE_ESTIMATE_ACCEPTANCE_TERMS = '1';
    jest.resetModules();
    expect(require('../config/feature-gates').isEnabled('estimateAcceptanceTerms')).toBe(false);
    process.env.GATE_ESTIMATE_ACCEPTANCE_TERMS = 'true';
    jest.resetModules();
    expect(require('../config/feature-gates').isEnabled('estimateAcceptanceTerms')).toBe(true);
    expect(require('../config/feature-gates').isEnabled('estimateAcceptanceTermsRequired')).toBe(false);
  });

  test('`required` = on + attestation required', () => {
    process.env.GATE_ESTIMATE_ACCEPTANCE_TERMS = 'required';
    jest.resetModules();
    expect(require('../config/feature-gates').isEnabled('estimateAcceptanceTerms')).toBe(true);
    expect(require('../config/feature-gates').isEnabled('estimateAcceptanceTermsRequired')).toBe(true);
  });
});

describe('accepted-onboarding email recipient', () => {
  test('a customer-less accept emails the estimate contact with the acceptance note', async () => {
    jest.resetModules();
    const sendTemplate = jest.fn(async () => ({ ok: true }));
    jest.doMock('../services/email-template-library', () => ({ sendTemplate, redactEmailAddresses: (s) => s }));
    jest.doMock('../models/db', () => (table) => {
      const b = {};
      b.where = () => b;
      b.whereNull = () => b;
      b.orderBy = () => b;
      b.update = async () => 1;
      b.first = async () => {
        if (table === 'customers') return undefined;
        if (table === 'estimates') return { token: 'tok-cl', customer_name: 'Pat Q. Tester', customer_email: 'pat@example.com' };
        if (table === 'estimate_acceptances') return { terms_version: 'v2026-09', terms_text: 'Line.\nMore.', accepted_at: '2026-08-28T19:04:00Z' };
        return undefined;
      };
      return b;
    });
    const { sendEstimateAcceptedOnboarding } = require('../services/estimate-accepted-email');
    await sendEstimateAcceptedOnboarding({ customerId: null, estimateId: 'est-cl', acceptanceId: 'acc-9', serviceLabel: 'Pest Control', appointment: null });
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    const call = sendTemplate.mock.calls[0][0];
    expect(call.to).toBe('pat@example.com');
    expect(call.recipientId).toBeNull();
    // One copy per acceptance EVENT: keyed on the record, not just the estimate.
    expect(call.idempotencyKey).toBe('estimate.accepted_onboarding:est-cl:acc:acc-9');
    expect(call.payload.first_name).toBe('Pat');
    expect(call.payload.acceptance_note).toContain('“Line.”');
  });
});

describe('accepted-onboarding email — fulfilment only when the rendered email carries the copy', () => {
  function rig(sendResult) {
    jest.resetModules();
    const updates = [];
    jest.doMock('../services/email-template-library', () => ({ sendTemplate: jest.fn(async () => sendResult), redactEmailAddresses: (s) => s }));
    jest.doMock('../models/db', () => (table) => {
      const b = {};
      b.where = () => b; b.whereNull = () => b; b.orderBy = () => b;
      b.update = async (patch) => { updates.push({ table, patch }); return 1; };
      b.first = async () => {
        if (table === 'customers') return { id: 'c1', first_name: 'Pat', email: 'pat@example.com' };
        if (table === 'estimate_acceptances') return { id: 'a1', terms_version: 'v2026-09', terms_text: 'Line.\nMore.', accepted_at: '2026-08-28T19:04:00Z' };
        return undefined;
      };
      return b;
    });
    return { updates };
  }

  test('rendered text contains the note → copy_emailed_at stamped', async () => {
    const { updates } = rig({ sent: true, rendered: { text: 'Hi Pat. You accepted electronically on Friday …', html: '<p>…</p>' } });
    const { sendEstimateAcceptedOnboarding } = require('../services/estimate-accepted-email');
    const res = await sendEstimateAcceptedOnboarding({ customerId: 'c1', estimateId: 'e1', acceptanceId: 'a1', serviceLabel: 'x' });
    expect(res.copyMissing).toBeUndefined();
    expect(updates).toEqual([{ table: 'estimate_acceptances', patch: expect.objectContaining({ copy_emailed_at: expect.any(Date) }) }]);
  });

  test('rendered email lacks the note (template version without the block) → NOT stamped, copyMissing', async () => {
    const { updates } = rig({ sent: true, rendered: { text: 'Hi Pat, your plan is confirmed.', html: '<p>no note</p>' }, message: { text_snapshot: 'Hi Pat, your plan is confirmed.' } });
    const { sendEstimateAcceptedOnboarding } = require('../services/estimate-accepted-email');
    const res = await sendEstimateAcceptedOnboarding({ customerId: 'c1', estimateId: 'e1', acceptanceId: 'a1', serviceLabel: 'x' });
    expect(res).toMatchObject({ sent: true, copyMissing: true });
    expect(updates).toEqual([]);
  });
});

describe('accepted-onboarding email recipient — linked customer without a usable email', () => {
  test('falls back to the estimate contact', async () => {
    jest.resetModules();
    const sendTemplate = jest.fn(async () => ({ ok: true }));
    jest.doMock('../services/email-template-library', () => ({ sendTemplate, redactEmailAddresses: (s) => s }));
    jest.doMock('../models/db', () => (table) => {
      const b = {};
      b.where = () => b;
      b.whereNull = () => b;
      b.orderBy = () => b;
      b.update = async () => 1;
      b.first = async () => {
        // `name@host` looks like an address but is not deliverable — fall back.
        if (table === 'customers') return { id: 'cust-1', first_name: 'Pat', email: 'pat@localhost' };
        if (table === 'estimates') return { token: 'tok-cl', customer_name: 'Pat Tester', customer_email: 'pat@example.com' };
        return undefined;
      };
      return b;
    });
    const { sendEstimateAcceptedOnboarding } = require('../services/estimate-accepted-email');
    await sendEstimateAcceptedOnboarding({ customerId: 'cust-1', estimateId: 'est-cl', serviceLabel: 'Pest Control', appointment: null });
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(sendTemplate.mock.calls[0][0].to).toBe('pat@example.com');
    expect(sendTemplate.mock.calls[0][0].recipientId).toBe('cust-1');
  });

  test('outcomes: no address anywhere → no_address; a thrown send → failed (never null)', async () => {
    jest.resetModules();
    const sendTemplate = jest.fn(async () => { throw new Error('SendGrid 503'); });
    jest.doMock('../services/email-template-library', () => ({ sendTemplate, redactEmailAddresses: (s) => s }));
    let contactEmail = '';
    jest.doMock('../models/db', () => (table) => {
      const b = {};
      b.where = () => b; b.whereNull = () => b; b.orderBy = () => b; b.update = async () => 1;
      b.first = async () => {
        if (table === 'customers') return undefined;
        if (table === 'estimates') return { token: 't', customer_name: 'Pat', customer_email: contactEmail };
        return undefined;
      };
      return b;
    });
    const { sendEstimateAcceptedOnboarding } = require('../services/estimate-accepted-email');
    expect(await sendEstimateAcceptedOnboarding({ customerId: null, estimateId: 'e', serviceLabel: 'x' })).toEqual({ sent: false, outcome: 'no_address' });
    contactEmail = 'pat@example.com';
    expect(await sendEstimateAcceptedOnboarding({ customerId: null, estimateId: 'e', serviceLabel: 'x' })).toMatchObject({ sent: false, outcome: 'failed' });
  });
});

describe('accepted-onboarding email acceptance_note', () => {
  // The terms promise "email you a copy" — the note is that copy: verbatim
  // recorded line (never the live constant), the instant, the estimate URL.
  const rows = { acceptance: null, estimate: { token: 'tok-note-1' } };
  let gateOn = true;
  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../config/feature-gates', () => ({ isEnabled: () => gateOn }));
    jest.doMock('../models/db', () => {
      const builder = (table) => {
        const b = {};
        b.where = () => b;
        b.orderBy = () => b;
        b.first = async () => (table === 'estimate_acceptances' ? rows.acceptance : rows.estimate);
        return b;
      };
      return builder;
    });
  });
  afterEach(() => { gateOn = true; });

  test('records → verbatim recorded text + ET instant, self-contained', async () => {
    rows.acceptance = {
      terms_version: 'v2000-01',
      terms_text: 'OLD LINE the customer actually saw.\nServices — old.',
      accepted_at: '2026-08-28T19:04:00Z',
    };
    const { _private } = require('../services/estimate-accepted-email');
    const note = await _private.acceptanceNoteFor('est-1');
    expect(note).toContain('“OLD LINE the customer actually saw.”');
    expect(note).toContain('(terms v2000-01)');
    expect(note).toContain('Friday, August 28, 2026 at 3:04 PM ET');
    // The email is the complete copy: every recorded line, and no link that
    // can 404 once staff archives the estimate.
    expect(note).toContain('Services — old.');
    expect(note).not.toContain('/estimate/');
  });

  test('no record → empty string (block dropped, email unchanged)', async () => {
    rows.acceptance = null;
    const { _private } = require('../services/estimate-accepted-email');
    expect(await _private.acceptanceNoteFor('est-1')).toBe('');
  });

  test('a recorded acceptance is still emailed with the gate OFF (kill switch never hides evidence)', async () => {
    gateOn = false;
    rows.acceptance = { terms_version: 'v2026-09', terms_text: 'Line.\nMore.', accepted_at: '2026-08-28T19:04:00Z' };
    const { _private } = require('../services/estimate-accepted-email');
    expect(await _private.acceptanceNoteFor('est-1')).toContain('“Line.”');
  });
});

describe('attachAcceptanceOwnership (customer-less accept, later /book owner)', () => {
  // The claim is the guarded UPDATE … RETURNING on estimates: `claimRows`
  // is what that UPDATE returns (a row = this request won; [] = someone
  // else owns it, or it is not an accepted+recorded estimate).
  function fakeDb(claimRows) {
    const updates = [];
    let txCount = 0;
    const dbh = (table) => {
      const b = {};
      b.where = () => b;
      b.whereNull = () => b;
      b.whereNotNull = () => b;
      b.orWhere = () => b;
      b.update = (patch) => {
        updates.push({ table, patch });
        const res = { returning: async () => (table === 'estimates' ? claimRows : []) };
        res.then = (resolve, reject) => Promise.resolve(1).then(resolve, reject);
        return res;
      };
      return b;
    };
    dbh.transaction = async (fn) => { txCount += 1; return fn(dbh); };
    return { dbh, updates, tx: () => txCount };
  }

  test('winning the claim fans out in ONE transaction: acceptance rows + max-guarded customer stamp', async () => {
    jest.resetModules();
    jest.doMock('../models/db', () => jest.fn());
    const { attachAcceptanceOwnership } = require('../services/estimate-acceptance-record');
    const { dbh, updates, tx } = fakeDb([{ id: 'e1', terms_version: 'v2026-09' }]);
    expect(await attachAcceptanceOwnership(dbh, { estimateId: 'e1', customerId: 'c1' })).toEqual({ attached: true });
    expect(tx()).toBe(1);
    expect(updates.map((u) => u.table)).toEqual(['estimates', 'estimate_acceptances', 'customers']);
    expect(updates[0].patch).toEqual({ customer_id: 'c1' });
    expect(updates[2].patch).toEqual({ accepted_terms_version: 'v2026-09' });
  });

  test('losing the claim (already owned / not accepted / unrecorded) touches nothing else', async () => {
    jest.resetModules();
    jest.doMock('../models/db', () => jest.fn());
    const { attachAcceptanceOwnership } = require('../services/estimate-acceptance-record');
    const { dbh, updates } = fakeDb([]);
    expect(await attachAcceptanceOwnership(dbh, { estimateId: 'e1', customerId: 'c1' })).toEqual({ attached: false, outcome: 'not_claimable' });
    expect(updates.map((u) => u.table)).toEqual(['estimates']);
    // A thrown query is an 'error' outcome (the daily sweep reconciles), never a lost claim.
    const boom = () => { throw new Error('db down'); };
    boom.transaction = async () => { throw new Error('db down'); };
    expect(await attachAcceptanceOwnership(boom, { estimateId: 'e1', customerId: 'c1' })).toEqual({ attached: false, outcome: 'error' });
  });
});
