// Public-safe grounding: what the reply drafter is allowed to know about a
// review's customer. The privacy boundary is what this module DOES NOT read
// (no call_log, sms_log, review_requests feedback, technician notes) — the
// db mock below throws on any table outside the allowlist to pin that.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/locations', () => ({
  WAVES_LOCATIONS: [
    { id: 'bradenton', name: 'Lakewood Ranch', area: 'Lakewood Ranch / Bradenton' },
    { id: 'sarasota', name: 'Sarasota', area: 'Sarasota' },
  ],
}));

const mockAllowedTables = new Set(['technicians', 'customers', 'scheduled_services']);
const mockState = { customers: [], scheduled_services: [], technicians: [] };

jest.mock('../models/db', () => {
  const dbFn = (table) => {
    if (!mockAllowedTables.has(table)) throw new Error(`grounding must not read ${table}`);
    dbFn.raw = (sql) => ({ sql });
    const filters = [];
    const api = {
      where(obj) { filters.push((r) => Object.entries(obj).every(([k, v]) => r[k] === v)); return api; },
      async first() { return mockState[table].filter((r) => filters.every((f) => f(r)))[0] || null; },
      async select() { return mockState[table].filter((r) => filters.every((f) => f(r))); },
    };
    return api;
  };
  return dbFn;
});

const G = require('../services/review-reply/grounding');
const { etDateString, addETDays } = require('../utils/datetime-et');

const NOW = new Date('2026-08-27T12:00:00Z');

beforeEach(() => {
  mockState.technicians = [
    { name: 'Marcus Reyes', active: true, field_dispatchable: true },
    { name: 'Bob Ortiz', active: true, field_dispatchable: true },
    { name: 'Al', active: true, field_dispatchable: true },
    { name: 'Test Tech', active: true, field_dispatchable: false },
  ];
  mockState.customers = [];
  mockState.scheduled_services = [];
});

describe('review-derived facts', () => {
  test('reviewer first name: real names pass, handles and initials do not', () => {
    expect(G.reviewerFirstName('Dana Whitfield')).toBe('Dana');
    expect(G.reviewerFirstName('dana w.')).toBe('Dana');
    expect(G.reviewerFirstName('José Alvarez')).toBe('José');
    expect(G.reviewerFirstName('Zoë')).toBe('Zoë');
    expect(G.reviewerFirstName('A Google User')).toBeNull();
    expect(G.reviewerFirstName('Anonymous')).toBeNull();
    expect(G.reviewerFirstName('J.')).toBeNull();
    expect(G.reviewerFirstName('XXBLAZE99')).toBeNull();
    expect(G.reviewerFirstName('')).toBeNull();
  });
  test('technician names only when the reviewer wrote them; 2-letter names never match', () => {
    expect(G.mentionedTechNames('Marcus was great, so was Al', ['Marcus', 'Bob', 'Al'])).toEqual(['Marcus']);
    expect(G.mentionedTechNames('marcus was great', ['Marcus'])).toEqual(['Marcus']);
    expect(G.mentionedTechNames('', ['Marcus'])).toEqual([]);
    // codex r35: common-word names need name-like usage (capitalized, not sentence-initial).
    expect(G.mentionedTechNames('We will definitely use Waves again.', ['Will'])).toEqual([]);
    expect(G.mentionedTechNames('Will was thorough and kind.', ['Will'])).toEqual([]);
    expect(G.mentionedTechNames('Our tech Will was thorough and kind.', ['Will'])).toEqual(['Will']);
    expect(G.mentionedTechNames('I hope Hope comes back next time.', ['Hope'])).toEqual(['Hope']);
    // codex r38: date-like usage of a month-name technician is not a mention.
    expect(G.mentionedTechNames('They came in May and fixed it.', ['May'])).toEqual([]);
    expect(G.mentionedTechNames('Treated since June 3rd, no bugs.', ['June'])).toEqual([]);
    expect(G.mentionedTechNames('Great job, August, our tech was thorough.', ['August'])).toEqual(['August']);
    expect(G.mentionedTechNames('Our tech May was wonderful.', ['May'])).toEqual(['May']);
    expect(G.mentionedTechNames('marcus was great', ['Marcus'])).toEqual(['Marcus']);
  });
  test('topics come from the reviewer text', () => {
    expect(G.detectTopics('Came out fast, the ants are gone, highly recommend')).toEqual(
      expect.arrayContaining(['responsiveness', 'results', 'recommend', 'pest']),
    );
    expect(G.detectTopics('')).toEqual([]);
  });
});

describe('account-derived facts', () => {
  test('service types map to public category labels only', () => {
    expect(G.serviceCategoriesFrom(['pest_control_quarterly', 'lawn_care', 'mosquito_monthly', 'termite_bait'])).toEqual(
      ['pest control', 'lawn care', 'mosquito control', 'termite protection'],
    );
  });
  test('tenure buckets count ET calendar days (DATE strings never shift; instants read on the ET clock)', () => {
    expect(G.tenureBucket('2026-08-01', NOW)).toBe('new');
    expect(G.tenureBucket('2026-01-01', NOW)).toBe('established');
    expect(G.tenureBucket('2025-06-01', NOW)).toBe('long_term');
    expect(G.tenureBucket('2024-06-01', NOW)).toBe('multi_year');
    // Two FULL calendar years, leap day included: a day short is still long_term.
    expect(G.tenureBucket('2023-08-29', new Date('2025-08-28T16:00:00Z'))).toBe('long_term');
    expect(G.tenureBucket('2023-08-28', new Date('2025-08-28T16:00:00Z'))).toBe('multi_year');
    expect(G.tenureBucket('2024-02-29', new Date('2026-02-28T17:00:00Z'))).toBe('long_term');
    expect(G.tenureBucket(null, NOW)).toBeNull();
    // Anniversary boundary: 2026-08-28 03:00Z is still 08-27 in ET → 364 days.
    expect(G.tenureBucket('2025-08-28', new Date('2026-08-28T03:00:00Z'))).toBe('established');
    expect(G.tenureBucket('2025-08-28', new Date('2026-08-28T05:00:00Z'))).toBe('long_term');
    // A UTC-midnight Date (pg DATE deserialized) is the calendar date, not the prior ET evening.
    expect(G.tenureBucket(new Date('2025-08-28T00:00:00Z'), new Date('2026-08-28T05:00:00Z'))).toBe('long_term');
  });
  test('only served cities surface', () => {
    expect(G.servedCity('sarasota')).toBe('Sarasota');
    expect(G.servedCity('Tampa')).toBeNull();
    expect(G.servedCity('')).toBeNull();
  });
});

describe('buildReplyGrounding', () => {
  const review = {
    id: 'rev-1', location_id: 'sarasota', reviewer_name: 'Dana W.', star_rating: 5,
    review_text: 'Marcus came out within 2 days and the ants are gone.', customer_id: 'cust-1',
  };

  test('linked review: derived account facts + provenance + allowlists', async () => {
    mockState.customers = [{ id: 'cust-1', city: 'Venice', member_since: etDateString(addETDays(new Date(), -500)), created_at: '2025-01-15' }];
    mockState.scheduled_services = [
      // Space-separated, recognized labels (2026-09-25 round-4 allowlist
      // fix): a raw snake_case value like the old 'pest_control' fixture
      // does not match SERVICE_TYPE_MAP's `\s*`-joined patterns and is no
      // longer admitted at all — this exercises the real recognized path.
      { customer_id: 'cust-1', status: 'completed', service_type: 'Pest Control', scheduled_date: '2026-05-01' },
      { customer_id: 'cust-1', status: 'completed', service_type: 'Lawn Care', scheduled_date: '2026-07-01' },
      { customer_id: 'cust-1', status: 'cancelled', service_type: 'mosquito', scheduled_date: '2026-08-01' },
    ];
    const g = await G.buildReplyGrounding(review);
    expect(g.review.firstName).toBe('Dana');
    expect(g.review.mentionedTechNames).toEqual(['Marcus']);
    expect(g.account).toEqual({ relationship: 'recurring', tenure: 'long_term', serviceCategories: ['pest control', 'lawn care'], servicesPerformed: ['Lawn Care', 'Pest Control'], city: 'Venice' });
    expect(g.provenance.relationship).toBe('account');
    expect(g.provenance.servicesPerformed).toBe('account');
    expect(g.provenance.mentionedTechNames).toBe('review');
    // Verifier allowlists: reviewer + mentioned tech; every other tech forbidden.
    expect(g.allow.names).toEqual(['Dana', 'Marcus']);
    expect(g.allow.forbiddenNames).toEqual(['Bob']);
    expect(g.allow.cities).toEqual(expect.arrayContaining(['Sarasota', 'Venice', 'Florida']));
    expect(g.allow.digits).toEqual(['2']);
    // Normalized, lowercased WHOLE-PHRASE names of servicesPerformed — the
    // verifier's service/experience-claim allowlist (2026-09-25: phrases,
    // not bare words, so an account service cannot lend an unrelated pest
    // word its provenance).
    expect(g.allow.servicePhrases).toEqual(['lawn care', 'pest control']);
    // Nothing private is present anywhere in the pack.
    const json = JSON.stringify(g);
    for (const k of ['transcript', 'sms', 'call_summary', 'feedback', 'notes', 'phone', 'address', 'invoice']) {
      expect(json.toLowerCase()).not.toContain(k);
    }
  });

  test('recurrence counts distinct visit dates, not completed rows', async () => {
    mockState.customers = [{ id: 'cust-1', city: 'Sarasota', member_since: '2026-08-01', created_at: '2026-08-01' }];
    mockState.scheduled_services = [
      { customer_id: 'cust-1', status: 'completed', service_type: 'pest_control', scheduled_date: '2026-08-10' },
      { customer_id: 'cust-1', status: 'completed', service_type: 'mosquito', scheduled_date: '2026-08-10' },
    ];
    let g = await G.buildReplyGrounding(review);
    expect(g.account.relationship).toBe('first_visit');
    mockState.scheduled_services.push({ customer_id: 'cust-1', status: 'completed', service_type: 'pest_control', scheduled_date: '2026-08-24' });
    g = await G.buildReplyGrounding(review);
    expect(g.account.relationship).toBe('recurring');
  });

  test('tenure never falls back to customers.created_at (lead intake): member_since, else first completed visit, else null', async () => {
    // An old lead who converted this month and just had a first visit. buildReplyGrounding reads the real
    // clock, so the visit is dated from it (10 ET days ago): a fixed date aged past the 90-day 'new' bucket.
    const firstVisit = etDateString(addETDays(new Date(), -10));
    mockState.customers = [{ id: 'cust-1', city: 'Sarasota', member_since: null, created_at: '2023-01-15' }];
    mockState.scheduled_services = [
      { customer_id: 'cust-1', status: 'completed', service_type: 'pest_control', scheduled_date: firstVisit },
    ];
    let g = await G.buildReplyGrounding(review);
    expect(g.account.relationship).toBe('first_visit');
    expect(g.account.tenure).toBe('new');
    // No conversion date and no completed visit: tenure unknown, never "long_term".
    mockState.scheduled_services = [];
    g = await G.buildReplyGrounding(review);
    expect(g.account.tenure).toBeNull();
    // member_since wins over visit history when present.
    mockState.customers = [{ id: 'cust-1', city: 'Sarasota', member_since: '2024-06-01', created_at: '2023-01-15' }];
    mockState.scheduled_services = [{ customer_id: 'cust-1', status: 'completed', service_type: 'pest_control', scheduled_date: '2026-08-10' }];
    g = await G.buildReplyGrounding(review);
    expect(g.account.tenure).toBe('multi_year');
  });

  test('a click auto-link (unconfirmed) grounds as review-only: no account facts from a probabilistic match', async () => {
    mockState.customers = [{ id: 'cust-1', city: 'Venice', member_since: '2024-01-15' }];
    mockState.scheduled_services = [
      { customer_id: 'cust-1', status: 'completed', service_type: 'pest_control', scheduled_date: '2026-05-01' },
      { customer_id: 'cust-1', status: 'completed', service_type: 'pest_control', scheduled_date: '2026-07-01' },
    ];
    expect(G.groundingCustomerId({ customer_id: 'cust-1', link_source: 'click_auto' })).toBeNull();
    expect(G.groundingCustomerId({ customer_id: 'cust-1', link_source: 'manual' })).toBe('cust-1');
    expect(G.groundingCustomerId({ customer_id: 'cust-1', link_source: null })).toBe('cust-1');
    const g = await G.buildReplyGrounding({ ...review, link_source: 'click_auto' });
    expect(g.account).toBeNull();
    expect(JSON.stringify(g)).not.toContain('Venice');
    const confirmed = await G.buildReplyGrounding({ ...review, link_source: 'manual' });
    expect(confirmed.account).toMatchObject({ relationship: 'recurring', city: 'Venice' });
  });

  test('unlinked review: review-only pack, account null', async () => {
    const g = await G.buildReplyGrounding({ ...review, customer_id: null });
    expect(g.account).toBeNull();
    expect(g.provenance.relationship).toBeUndefined();
    expect(g.review.topics).toEqual(expect.arrayContaining(['results', 'pest']));
  });

  test('a failed account read degrades to review-only instead of throwing', async () => {
    mockState.customers = null; // forces the mock to throw inside loadAccountFacts
    const g = await G.buildReplyGrounding(review);
    expect(g.account).toBeNull();
  });

  test('rating-only review', async () => {
    const g = await G.buildReplyGrounding({ ...review, review_text: null, customer_id: null });
    expect(g.review.hasText).toBe(false);
    expect(g.review.wordCount).toBe(0);
    expect(g.review.mentionedTechNames).toEqual([]);
  });
});

describe('servicesPerformedFrom — public-safe service names (2026-09-24/25 fixes)', () => {
  test('strips generic suffixes and parenthetical qualifiers, drops product/brand names, dedupes case-insensitively, most-recent first, capped at 4', () => {
    const visits = [
      { service_type: 'Cockroach Treatment', scheduled_date: '2026-08-01' },
      { service_type: 'Quarterly Pest Control Service', scheduled_date: '2026-07-01' },
      { service_type: 'Monthly Pest Control', scheduled_date: '2026-06-01' },
      { service_type: 'Rodent Trapping Service', scheduled_date: '2026-05-01' },
      { service_type: 'WDO Inspection Service', scheduled_date: '2026-04-01' },
      { service_type: 'Pre-Slab Termidor', scheduled_date: '2026-03-01' },
      { service_type: 'General Pest Control (Quarterly)', scheduled_date: '2026-02-01' },
      { service_type: 'cockroach treatment', scheduled_date: '2026-01-01' },
    ];
    // "Quarterly Pest Control Service" and "Monthly Pest Control" both
    // collapse to mappedServiceLabel's fixed family label "Pest Control" and
    // so dedupe together — "Monthly Pest Control" never gets its own slot.
    // "Rodent Trapping Service" matches no SERVICE_TYPE_MAP family
    // (2026-09-25 round-5 P1 fix: mappedServiceLabel is map-only now, no
    // catalog branch) and is skipped entirely — so the cap-at-4 selection
    // reaches one row further down than before, to "Pre-Slab Termidor",
    // which the family table names "Termite Control" (the brand
    // name itself never survives, whether via the map or the backstop).
    expect(G.servicesPerformedFrom(visits)).toEqual(['Cockroach Treatment', 'Pest Control', 'Inspection', 'Termite Control']);
  });
  test('a legacy label with price/duration never leaks a digit or a dollar sign (2026-09-25 P1 fix)', () => {
    const visits = [{ service_type: 'Pest Control Service - 1 hour - $117', scheduled_date: '2026-01-01' }];
    const out = G.servicesPerformedFrom(visits);
    expect(out).toEqual(['Pest Control']);
    for (const name of out) {
      expect(name).not.toMatch(/\d/);
      expect(name).not.toContain('$');
      expect(name.toLowerCase()).not.toContain('hour');
    }
  });
  test('a product/brand name mappedServiceLabel cannot rescue, or only short/blank entries, yields nothing', () => {
    const visits = [
      // Unlike "Pre-Slab Termidor" (below), nothing in service-normalizer's
      // SERVICE_TYPE_MAP recognizes "Taurus" — it falls through unmapped and
      // the product-word backstop drops it.
      { service_type: 'Taurus SC Treatment', scheduled_date: '2026-01-01' },
      { service_type: 'Talstar Application', scheduled_date: '2026-01-02' },
      { service_type: 'AC', scheduled_date: '2026-01-03' },
      { service_type: '', scheduled_date: '2026-01-04' },
      { service_type: null, scheduled_date: '2026-01-05' },
    ];
    expect(G.servicesPerformedFrom(visits)).toEqual([]);
  });
  test('two rows scheduled the same date sort deterministically by normalized name, regardless of input order', () => {
    // "Rodent Trapping Service" matches no SERVICE_TYPE_MAP family and is
    // dropped (see the cap-at-4 test above), so this fixture uses two labels
    // mappedServiceLabel does recognize to keep testing the sort itself.
    const a = { service_type: 'Bed Bug Treatment', scheduled_date: '2026-01-01' };
    const b = { service_type: 'WDO Inspection Service', scheduled_date: '2026-01-01' };
    expect(G.servicesPerformedFrom([a, b])).toEqual(G.servicesPerformedFrom([b, a]));
    expect(G.servicesPerformedFrom([a, b])).toEqual(['Bed Bug Treatment', 'Inspection']);
  });
  test('normalizeServiceName: mappedServiceLabel first, then suffix/parenthetical strip and the product backstop', () => {
    // mappedServiceLabel's fixed family-label mapping wins over the local
    // cadence-preserving strip that used to run alone (2026-09-25 P1 fix):
    // "Quarterly Pest Control Service" collapses through its own
    // "pest control.*service" mapping to "Pest Control Service", then the
    // trailing " Service" is stripped as before.
    expect(G.normalizeServiceName('Quarterly Pest Control Service')).toBe('Pest Control');
    // "Rodent Trapping Service" matches no SERVICE_TYPE_MAP family
    // (2026-09-25 round-5 P1 fix: mappedServiceLabel is map-only now, no
    // catalog branch) and is dropped entirely — acceptable, since the
    // alternative is trusting an unmapped raw label.
    expect(G.normalizeServiceName('Rodent Trapping Service')).toBeNull();
    expect(G.normalizeServiceName('WDO Inspection Service')).toBe('Inspection');
    // "pest control … quarterly" (in that order) is its own, earlier
    // SERVICE_TYPE_MAP entry, so this one keeps its cadence.
    expect(G.normalizeServiceName('General Pest Control (Quarterly)')).toBe('Pest Control');
    expect(G.normalizeServiceName('Cockroach Treatment')).toBe('Cockroach Treatment');
    expect(G.normalizeServiceName('Pest Control Service - 1 hour - $117')).toBe('Pest Control');
    // "Pre-Slab Termidor" now genericizes through mappedServiceLabel's
    // own termidor→"Termite Treatment" mapping rather than being dropped —
    // the brand name itself never survives either way.
    expect(G.normalizeServiceName('Pre-Slab Termidor')).toBe('Termite Control');
    // A brand word the normalizer does not recognize at all is still dropped
    // by the product-word backstop.
    expect(G.normalizeServiceName('Taurus SC Treatment')).toBeNull();
    expect(G.normalizeServiceName('')).toBeNull();
  });
  test('brand names mappedServiceLabel itself emits never reach public copy (2026-09-25 P1 fix)', () => {
    // SERVICE_TYPE_MAP maps these raw labels to types that carry a brand
    // name — Bora-Care, Arborjet. The public family table (Codex #4713 r11)
    // names only the family, so the brand never survives.
    expect(G.normalizeServiceName('Bora-Care Wood Treatment Service')).toBe('Termite Control');
    expect(G.normalizeServiceName('Arborjet Treatment')).toBe('Tree & Shrub Care');
  });
  test('public copy names only the service family, never a variant (Codex #4713 r11)', () => {
    expect(G.normalizeServiceName('Termite Bait System Installation (Trelona)')).toBe('Termite Control');
    expect(G.normalizeServiceName('Termite Bait Monitoring')).toBe('Termite Control');
    expect(G.normalizeServiceName('Tree & Shrub Fertilization')).toBe('Tree & Shrub Care');
    expect(G.normalizeServiceName('Bee / Yellowjacket Inspection')).toBe('Inspection');
    expect(G.normalizeServiceName('Lawn Fertilization')).toBe('Lawn Care');
  });
  test('fails closed on anything mappedServiceLabel leaves unmatched: digits, "$", duration words, or a " - " separator (2026-09-25 round-3 P1 fix)', () => {
    // normalizeServiceType returns unrecognized free text VERBATIM, and its
    // own suffix stripper only strips INTEGER durations/prices — the decimal
    // in "1.5 hours" survives, so "Custom Lawn Service - 1.5 hours - $117"
    // would otherwise reach servicesPerformed as raw, unrecognized text.
    expect(G.normalizeServiceName('Custom Lawn Service - 1.5 hours - $117')).toBeNull();
    expect(G.servicesPerformedFrom([
      { service_type: 'Custom Lawn Service - 1.5 hours - $117', scheduled_date: '2026-01-01' },
    ])).toEqual([]);
    // A recognized label still yields its clean public name.
    expect(G.normalizeServiceName('Cockroach Treatment')).toBe('Cockroach Treatment');
  });
  test('admits only catalog-backed labels: free internal scheduling text is never a public service name (2026-09-25 round-4 P1 fix)', () => {
    // Not products, not brands, not priced/duration-suffixed — the earlier
    // backstops never caught these. Only a label the normalizer actually
    // RECOGNIZED (a real catalog identity or a mapped family) is eligible.
    expect(G.normalizeServiceName('Owner Custom Booking Label')).toBeNull();
    expect(G.normalizeServiceName('Customer Complained Reservice')).toBeNull();
    expect(G.normalizeServiceName('Dog In Home Call Before Arrival')).toBeNull();
    expect(G.servicesPerformedFrom([
      { service_type: 'Owner Custom Booking Label', scheduled_date: '2026-01-01' },
      { service_type: 'Customer Complained Reservice', scheduled_date: '2026-01-02' },
      { service_type: 'Dog In Home Call Before Arrival', scheduled_date: '2026-01-03' },
    ])).toEqual([]);
    // Recognized labels are unaffected.
    expect(G.normalizeServiceName('Cockroach Treatment')).toBe('Cockroach Treatment');
    expect(G.normalizeServiceName('Quarterly Pest Control Service')).toBe('Pest Control');
    expect(G.normalizeServiceName('Monthly Pest Control')).toBe('Pest Control');
    expect(G.normalizeServiceName('WDO Inspection Service')).toBe('Inspection');
  });
});

describe('appointment placeholders are not services (2026-09-24 round-10 P1)', () => {
  test.each(['Waves Pest Control Appointment', 'Waves Pest Control Appointment Service'])('%s yields nothing', (label) => {
    expect(G.servicesPerformedFrom([{ service_type: label, scheduled_date: '2026-08-01' }])).toEqual([]);
  });
});

describe('accountFingerprint — servicesPerformed', () => {
  test('changes when servicesPerformed changes, and is order-independent', () => {
    const base = { relationship: 'recurring', tenure: 'long_term', serviceCategories: ['pest control'], servicesPerformed: ['Cockroach Treatment'], city: 'Venice' };
    const changed = { ...base, servicesPerformed: ['Cockroach Treatment', 'Quarterly Pest Control'] };
    expect(G.accountFingerprint(base)).not.toBe(G.accountFingerprint(changed));
    const reordered = { ...changed, servicesPerformed: ['Quarterly Pest Control', 'Cockroach Treatment'] };
    expect(G.accountFingerprint(changed)).toBe(G.accountFingerprint(reordered));
  });
  test('the two-year bucket does not change the hash, so a draft stored before it existed is not "moved"', () => {
    const base = { relationship: 'recurring', tenure: 'long_term', serviceCategories: ['pest control'], servicesPerformed: ['Pest Control'], city: 'Venice' };
    expect(G.accountFingerprint({ ...base, tenure: 'multi_year' })).toBe(G.accountFingerprint(base));
    expect(G.accountFingerprint({ ...base, tenure: 'established' })).not.toBe(G.accountFingerprint(base));
  });
});
