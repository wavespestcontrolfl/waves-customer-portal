// cancelCallFollowUpsForParentCancel routes each child status flip through
// transitionJobStatus (the sole scheduled_services.status writer) — stub it
// so the helper's own behavior (narrow filter, tracking columns, per-child
// best-effort) is what's under test.
jest.mock('../services/job-status', () => ({
  transitionJobStatus: jest.fn().mockResolvedValue(undefined),
}));
const { transitionJobStatus } = require('../services/job-status');

const {
  loadBookableCallServices,
  loadCallReServiceRows,
  hasCallReServiceIntent,
  isReServiceCatalogRow,
  reServiceLaneForRow,
  reServiceLaneForPlanRow,
  resolveCallBookingCatalogService,
  resolveCallBookingPrice,
  callServiceBooksAtPrice,
  resolveCallFollowUpPlan,
  resolveTwoVisitSplitInstallment,
  callBookingInvoiceOnComplete,
  callFollowUpBillingShape,
  callBookingDateOnly,
  sanitizeQuotedCallPrice,
  shiftCallFollowUpsForParentMove,
  cancelCallFollowUpsForParentCancel,
} = require('../services/call-booking-catalog');
const { validateModelOutput } = require('../schemas/validate-extraction');
const { flatView } = require('../utils/extraction-compat');
const { normalizeCallExtraction } = require('../utils/intake-normalize');
const { buildExtractionPrompt } = require('../services/prompts/call-extraction-v1');

const CATALOG = [
  {
    id: 'svc-roach',
    service_key: 'cockroach_control',
    name: 'Cockroach Control Service',
    short_name: 'Cockroach Control',
    billing_type: 'one_time',
    pricing_type: 'fixed',
    base_price: '350.00',
    default_duration_minutes: 60,
    requires_follow_up: true,
    follow_up_interval_days: 14,
  },
  {
    id: 'svc-bedbug',
    service_key: 'bed_bug_treatment',
    name: 'Bed Bug Treatment',
    short_name: 'Bed Bug',
    billing_type: 'one_time',
    pricing_type: 'fixed',
    base_price: '850.00',
    default_duration_minutes: 120,
    requires_follow_up: true,
    follow_up_interval_days: 14,
  },
  {
    id: 'svc-pest-q',
    service_key: 'pest_general_quarterly',
    name: 'General Pest Control (Quarterly)',
    short_name: 'Pest Quarterly',
    billing_type: 'recurring',
    pricing_type: 'variable',
    base_price: '65.00',
    default_duration_minutes: 45,
    requires_follow_up: false,
    follow_up_interval_days: null,
  },
  {
    id: 'svc-exclusion',
    service_key: 'rodent_exclusion',
    name: 'Rodent Exclusion & Trapping Service',
    short_name: 'Exclusion',
    billing_type: 'one_time',
    pricing_type: 'variable',
    base_price: '1200.00',
    default_duration_minutes: 180,
    requires_follow_up: false,
    follow_up_interval_days: null,
  },
  { id: 'svc-rodent-general', service_key: 'rodent_general_one_time', name: 'Rodent Pest Control Service', short_name: 'Rodent', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 60 },
  { id: 'svc-rodent-inspection', service_key: 'rodent_inspection', name: 'Rodent Inspection Service', short_name: 'Rodent Insp', billing_type: 'one_time', pricing_type: 'fixed', base_price: '75.00', default_duration_minutes: 60 },
  { id: 'svc-rodent-trapping', service_key: 'rodent_trapping', name: 'Rodent Trapping Service', short_name: 'Rodent Trap', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 60 },
  { id: 'svc-rodent-bundle', service_key: 'rodent_trapping_exclusion', name: 'Rodent Trapping + Exclusion', short_name: 'Trap + Excl', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 240 },
];

describe('rodent intent → catalog service (owner directive)', () => {
  const R = (transcription, extracted = {}) => resolveCallBookingCatalogService({ extracted, transcription, services: CATALOG })?.service_key;
  test('general rodent mention defaults to Rodent Pest Control Service', () => {
    expect(R('I have rats in my attic')).toBe('rodent_general_one_time');
  });
  test('inspection wins over general and trapping', () => {
    expect(R('I need a rodent inspection', { requested_service: 'rodent inspection' })).toBe('rodent_inspection');
    expect(R('rats — need an inspection then trapping')).toBe('rodent_inspection');
  });
  test('trapping mention maps to Rodent Trapping Service', () => {
    expect(R('I need rat trapping')).toBe('rodent_trapping');
  });
  test('trapping + exclusion maps to the dedicated bundle SKU (P2)', () => {
    expect(R('rats, need trapping and exclusion to seal them out')).toBe('rodent_trapping_exclusion');
  });
  test('trapping + exclusion falls back to rodent_exclusion when the bundle row is absent (P2)', () => {
    const withoutBundle = CATALOG.filter((s) => s.service_key !== 'rodent_trapping_exclusion');
    const row = resolveCallBookingCatalogService({
      extracted: {},
      transcription: 'rats, need trapping and exclusion to seal them out',
      services: withoutBundle,
    });
    expect(row?.service_key).toBe('rodent_exclusion');
  });
  test('a non-rodent call never maps to a rodent service', () => {
    expect(R('I have ants in the kitchen')).toBeUndefined();
  });
  test('plural "rodents" maps to the general rodent service (P2)', () => {
    expect(R('I have rodents in the attic')).toBe('rodent_general_one_time');
  });
  test('"inspector" context is not an inspection request (P2)', () => {
    expect(R('the home inspector found rats, I need trapping')).toBe('rodent_trapping');
    expect(R('the home inspector said we have mice')).toBe('rodent_general_one_time');
  });
  test('negated rodent mention ("not rats, just ants") does NOT map to a rodent service (P2)', () => {
    expect(R('No, it is not rats, just ants everywhere in the kitchen')).toBeUndefined();
    expect(R("We don't have mice, the problem is fleas in the carpet")).toBeUndefined();
  });
  test('coordinated negation ("no mice or rats") does NOT map to a rodent service (P2)', () => {
    expect(R('No mice or rats, just ants everywhere')).toBeUndefined();
    expect(R("We don't have rats and mice, the issue is fleas")).toBeUndefined();
    expect(R('never had rats, mice, or rodents — spraying for spiders')).toBeUndefined();
  });
  test('historical rodent mention does NOT anchor the booking (P2)', () => {
    expect(R('We had mice last time but now we need the spiders treated')).toBeUndefined();
    expect(R('Last visit it was rats; this time the lawn needs treatment')).toBeUndefined();
    expect(R('We had rats a year ago, now the problem is ants')).toBeUndefined();
  });
  test('a CURRENT problem with an onset time ("showed up two days ago") still books (P2)', () => {
    expect(R('rats showed up two days ago and we need someone out')).toBe('rodent_general_one_time');
    expect(R('the mice came back a week ago')).toBe('rodent_general_one_time');
  });
  test('a contrast cue after a history phrase preserves the CURRENT rodent mention (P2)', () => {
    expect(R('Last visit we treated ants, now I have mice')).toBe('rodent_general_one_time');
    expect(R('previously it was spiders but today rats are in the garage')).toBe('rodent_general_one_time');
  });
  test('adversative after a negation keeps the affirmative rodent mention (P2)', () => {
    expect(R("We don't have ants but rats are everywhere in the attic")).toBe('rodent_general_one_time');
  });
});

describe('resolveCallBookingCatalogService', () => {
  test('model specific_service_name pick wins (verbatim catalog name)', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Cockroach Control Service' },
      transcription: 'unrelated text',
      services: CATALOG,
    });
    expect(row?.service_key).toBe('cockroach_control');
  });

  test('matched_service naming a catalog entry exactly resolves', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { matched_service: 'bed bug treatment' },
      services: CATALOG,
    });
    expect(row?.service_key).toBe('bed_bug_treatment');
  });

  test('model pick outranks keyword rules', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Bed Bug Treatment' },
      transcription: 'we found roaches and bed bugs everywhere',
      services: CATALOG,
    });
    expect(row?.service_key).toBe('bed_bug_treatment');
  });

  test('roach keywords in transcript resolve to cockroach_control', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control', matched_service: 'General Pest Control' },
      transcription: 'I have little roaches all up under my dishwasher, hundreds came out of my suitcase',
      services: CATALOG,
    });
    expect(row?.service_key).toBe('cockroach_control');
  });

  test('german cockroach mention in extraction text resolves without transcript', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { pain_points: 'German cockroach nymphs under the dishwasher' },
      services: CATALOG,
    });
    expect(row?.service_key).toBe('cockroach_control');
  });

  test('palmetto-bug-only calls do NOT map to the cockroach program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control' },
      transcription: 'I keep seeing big palmetto bugs in the lanai at night',
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('"palmetto roaches" wording does NOT map to the cockroach program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control' },
      transcription: 'We get those big palmetto roaches on the pool deck every summer',
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('"palmetto cockroach" wording does NOT map to the cockroach program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { pain_points: 'a palmetto cockroach in the garage now and then' },
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('a real roach problem alongside palmetto wording still maps to the program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control' },
      transcription: 'It is not just palmetto roaches outside — there are german roaches inside the kitchen cabinets',
      services: CATALOG,
    });
    expect(row?.service_key).toBe('cockroach_control');
  });

  test('negated roach mention ("not roaches, just ants") does NOT map to the cockroach program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control' },
      transcription: 'No, it is not roaches, just ants everywhere in the kitchen',
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('negated contraction ("don\'t have roaches") does NOT map to the cockroach program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control' },
      transcription: "We don't have roaches, the problem is fleas in the carpet",
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('longer negation ("don\'t currently have any german roaches") does NOT map to the cockroach program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control' },
      transcription: "We don't currently have any german roaches, just ants on the patio",
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('hedged negation ("don\'t think we have roaches") does NOT map to the cockroach program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control' },
      transcription: "I don't think we have roaches, it is probably spiders in the lanai",
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('adversative conjunction survives the negation strip ("don\'t have ants but roaches")', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control' },
      transcription: "We don't have ants but roaches are everywhere in the kitchen",
      services: CATALOG,
    });
    expect(row?.service_key).toBe('cockroach_control');
  });

  test('"never had roaches" does NOT map to the cockroach program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'mosquito treatment' },
      transcription: 'We never had roaches before, this call is about mosquitoes in the backyard',
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('historical roach mention ("last time it was roaches") does NOT map to the cockroach program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'lawn treatment' },
      transcription: 'Last time it was roaches but this visit is for the lawn treatment',
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('reverse-order historical mention ("we had roaches last time") does NOT map either', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'lawn treatment' },
      transcription: 'We had roaches last time, but this appointment is for the lawn',
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('"roaches a couple years ago" does NOT map to the cockroach program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control' },
      transcription: 'You treated our roaches a couple years ago, now we need help with ants',
      services: CATALOG,
    });
    expect(row).toBeNull();
  });

  test('an affirmative roach mention alongside a negated one still maps to the program', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control' },
      transcription: 'They are not palmetto bugs, we have german roaches in the kitchen',
      services: CATALOG,
    });
    expect(row?.service_key).toBe('cockroach_control');
  });

  test('keyword rule is skipped when the service_key is not in the catalog', () => {
    const row = resolveCallBookingCatalogService({
      extracted: {},
      transcription: 'roaches in the kitchen',
      services: CATALOG.filter((s) => s.service_key !== 'cockroach_control'),
    });
    expect(row).toBeNull();
  });

  test('empty catalog fails open to null', () => {
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Cockroach Control Service' },
      transcription: 'roaches',
      services: [],
    })).toBeNull();
  });
});

describe('Waves Assessment pick is the offered visit, not a placeholder (2026-10-05 call a12fd5ef)', () => {
  const ASSESSMENT_ROW = { id: 'svc-assessment', service_key: 'lawn_inspection', name: 'Waves Assessment', short_name: 'Assessment', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 60 };
  const RE_SERVICES = [
    { id: 'svc-pest-re', service_key: 'pest_re_service', name: 'Pest Control Re-Service', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 60 },
  ];
  const CATALOG_WITH_ASSESSMENT = [...CATALOG, ASSESSMENT_ROW];

  test('a pest + rodent + termite plan quote with an assessment pick stays an assessment', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { matched_service: 'Waves Assessment', requested_service: 'Pest control, rodent, and termite maintenance plan' },
      transcription: "I'm looking for rodent, pest control, ants, and termite. Do you mind if I come out and take a look?",
      services: CATALOG_WITH_ASSESSMENT,
    });
    expect(row?.service_key).toBe('lawn_inspection');
  });

  test('a termite assessment is never turned into a roach or rodent job by a stray keyword', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { matched_service: 'Waves Assessment', requested_service: 'Termite assessment' },
      transcription: 'we saw swarmers, and we had a roach last week too, can you inspect the house',
      services: CATALOG_WITH_ASSESSMENT,
    });
    expect(row?.service_key).toBe('lawn_inspection');
  });

  test('a specific model pick still outranks the assessment', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Rodent Trapping Service', matched_service: 'Waves Assessment' },
      transcription: 'rats in the attic, please set traps',
      services: CATALOG_WITH_ASSESSMENT,
    });
    expect(row?.service_key).toBe('rodent_trapping');
  });

  test('with no model pick, keyword rules still book the rodent job', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'rats in the attic' },
      transcription: 'I have rats in my attic',
      services: CATALOG_WITH_ASSESSMENT,
    });
    expect(row?.service_key).toBe('rodent_general_one_time');
  });

  test('revisit intent from a plan customer still replaces an assessment pick', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { matched_service: 'Waves Assessment', requested_service: 'pest control revisit' },
      services: CATALOG_WITH_ASSESSMENT,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('pest_re_service');
  });

  test('the assessment is known by its stable key even if its label changes', () => {
    const renamed = { ...ASSESSMENT_ROW, name: 'Free Home Assessment' };
    const row = resolveCallBookingCatalogService({
      extracted: { matched_service: 'Free Home Assessment', requested_service: 'rodent and termite plan' },
      transcription: 'we have rodent boxes outside, can you come take a look',
      services: [...CATALOG, renamed],
    });
    expect(row?.service_key).toBe('lawn_inspection');
  });

  test('a stored extraction still saying Waves Assessment finds the renamed row by its key', () => {
    const renamed = { ...ASSESSMENT_ROW, name: 'Free Home Assessment' };
    const row = resolveCallBookingCatalogService({
      extracted: { matched_service: 'Waves Assessment', requested_service: 'rodent and termite plan' },
      transcription: 'we have rodent boxes outside, can you come take a look',
      services: [...CATALOG, renamed],
    });
    expect(row?.service_key).toBe('lawn_inspection');
  });

  test('a renamed assessment (same key) is still replaceable by the re-service override', () => {
    const renamed = { ...ASSESSMENT_ROW, name: 'Free Home Assessment' };
    const row = resolveCallBookingCatalogService({
      extracted: { matched_service: 'Free Home Assessment', requested_service: 'pest control revisit' },
      services: [...CATALOG, renamed],
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('pest_re_service');
  });

  test('an assessment never takes a quoted treatment price, so it is never invoiced', () => {
    const priced = resolveCallBookingPrice({ quotedPrice: '$350', catalogRow: ASSESSMENT_ROW });
    expect(priced).toEqual({ price: null, source: null });
    expect(callBookingInvoiceOnComplete({ price: priced.price, catalogRow: ASSESSMENT_ROW })).toBe(false);
  });

  test('an assessment never books a follow-up treatment visit', () => {
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true, follow_up_date_time: '2040-05-20T10:00' },
      catalogRow: ASSESSMENT_ROW,
      parentDate: '2040-05-01',
      parentWindowStart: '09:00',
    })).toBeNull();
  });
});

describe('existing-customer revisit → covered re-service row (owner catalog rule)', () => {
  const GENERIC_ROW = {
    id: 'svc-generic-appt',
    service_key: 'general_appointment',
    name: 'Waves Pest Control Appointment Service',
    short_name: 'Appointment',
    billing_type: 'one_time',
    pricing_type: 'variable',
    base_price: null,
    default_duration_minutes: 60,
  };
  const RE_SERVICES = [
    { id: 'svc-pest-re', service_key: 'pest_re_service', name: 'Pest Control Re-Service', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 60 },
    { id: 'svc-lawn-re', service_key: 'lawn_re_service', name: 'Lawn Care Re-Service', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 60 },
  ];
  const CATALOG_WITH_GENERIC = [...CATALOG, GENERIC_ROW];

  test('revisit request from a pest-lane-eligible customer anchors to Pest Control Re-Service (2026-08-05 miss)', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'Pest control revisit' },
      transcription: 'I got a text and tried to schedule for a revisit before we go out of town',
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('pest_re_service');
  });

  test('a GENERIC model pick (the appointment service) is overridden by the re-service anchor', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', requested_service: 'pest control revisit' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('pest_re_service');
  });

  test('a SPECIFIC model pick outranks a stray revisit mention', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Rodent Inspection Service', call_summary: 'revisit for the rodent inspection follow-up' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('rodent_inspection');
  });

  test('a deterministic keyword rule outranks revisit wording — specialty stays a paid booking (codex r1 P2)', () => {
    const rodent = resolveCallBookingCatalogService({
      extracted: { requested_service: 'rodent inspection re-visit' },
      transcription: 'the rats are back, we need the rodent inspection re-visit',
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'Rodent Control',
    });
    expect(rodent?.service_key).toBe('rodent_inspection');
    const roach = resolveCallBookingCatalogService({
      extracted: { requested_service: 'roach re-treatment' },
      transcription: 'german roaches came back in the kitchen, we need a re-treatment',
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    // German roach stays a paid specialty cleanout even for a plan customer
    // (owner ruling 2026-11-02); the plain-roach case flips to the free
    // re-service in the 'plan-covered pest' describe below.
    expect(roach?.service_key).toBe('cockroach_control');
  });

  test('no eligible lanes → no override, never a free visit (codex r1 P1: live eligibility, not history)', () => {
    const generic = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', requested_service: 'revisit' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: [],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(generic?.service_key).toBe('general_appointment');
    const none = resolveCallBookingCatalogService({
      extracted: { requested_service: 'revisit' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      coarseServiceLabel: null,
    });
    expect(none).toBeNull();
  });

  test('a lane-incompatible coarse resolution (mosquito/termite) blocks the override (codex r1 P1)', () => {
    const mosquito = resolveCallBookingCatalogService({
      extracted: { requested_service: 'mosquito treatment, please come back out' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'Mosquito Control',
    });
    expect(mosquito).toBeNull();
    const lawnOnlyPestCall = resolveCallBookingCatalogService({
      extracted: { requested_service: 'pest control revisit' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(lawnOnlyPestCall).toBeNull();
  });

  test('a null coarse label (noMatch) is compatible with the eligible lane', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'need you to come back out and spray again' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: null,
    });
    expect(row?.service_key).toBe('pest_re_service');
  });

  test('no revisit intent → generic pick stands', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', requested_service: 'quarterly service' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('general_appointment');
  });

  test('both lanes eligible: lawn wording picks the lawn lane, else pest; coarse Lawn Care narrows to lawn', () => {
    const lawn = resolveCallBookingCatalogService({
      extracted: { requested_service: 're-service, the weeds came right back in the lawn' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest', 'lawn'],
      coarseServiceLabel: null,
    });
    expect(lawn?.service_key).toBe('lawn_re_service');
    const pest = resolveCallBookingCatalogService({
      extracted: { requested_service: 'revisit, the ants are back inside' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest', 'lawn'],
      coarseServiceLabel: null,
    });
    expect(pest?.service_key).toBe('pest_re_service');
    const coarseLawn = resolveCallBookingCatalogService({
      extracted: { requested_service: 'lawn re-service' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest', 'lawn'],
      coarseServiceLabel: 'Lawn Care',
    });
    expect(coarseLawn?.service_key).toBe('lawn_re_service');
  });

  test('re-service rows unavailable → falls through to the pre-override behavior', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', requested_service: 'revisit' },
      services: CATALOG_WITH_GENERIC,
      reServices: [],
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('general_appointment');
  });

  test('bare "retreat" (the English word) is NOT revisit intent', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', call_summary: 'caller mentioned being away at a retreat this weekend' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('general_appointment');
    expect(hasCallReServiceIntent({ call_summary: 'away at a retreat this weekend' })).toBe(false);
  });

  test('hasCallReServiceIntent gates the eligibility lookups on revisit wording', () => {
    expect(hasCallReServiceIntent({ requested_service: 'Pest control revisit' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'customer asked us to come back out and spray again' })).toBe(true);
    expect(hasCallReServiceIntent({ requested_service: 'quarterly pest control', call_summary: 'new customer wants a quote' })).toBe(false);
    expect(hasCallReServiceIntent({})).toBe(false);
  });

  test('isReServiceCatalogRow / reServiceLaneForRow classify the covered rows only', () => {
    expect(isReServiceCatalogRow(RE_SERVICES[0])).toBe(true);
    expect(isReServiceCatalogRow(GENERIC_ROW)).toBe(false);
    expect(isReServiceCatalogRow(null)).toBe(false);
    expect(reServiceLaneForRow(RE_SERVICES[0])).toBe('pest');
    expect(reServiceLaneForRow(RE_SERVICES[1])).toBe('lawn');
    expect(reServiceLaneForRow(GENERIC_ROW)).toBeNull();
    expect(reServiceLaneForRow(null)).toBeNull();
  });

  test('negated re-service wording is NOT intent (codex r3)', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: "I don't need a re-service, just my regular pest control visit" },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row).toBeNull();
    expect(hasCallReServiceIntent({ requested_service: "no re-service needed, just the quarterly" })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: "not a revisit — this is a brand new problem" })).toBe(false);
    // Adversative keeps the affirmative mention.
    expect(hasCallReServiceIntent({ call_summary: "we don't want the quarterly moved but we do need a re-service" })).toBe(true);
  });

  test('an exact recurring PLAN pick is replaceable by the re-service anchor on revisit intent (codex r3)', () => {
    const planPicked = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'General Pest Control (Quarterly)', requested_service: 'revisit between treatments, ants are back' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(planPicked?.service_key).toBe('pest_re_service');
    // Without revisit intent the plan pick stands untouched.
    const normalPlan = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'General Pest Control (Quarterly)', requested_service: 'set up my quarterly service' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(normalPlan?.service_key).toBe('pest_general_quarterly');
    // A plan pick pins the lane: pest plan + lawn-only eligibility → no override.
    const laneMismatch = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'General Pest Control (Quarterly)', requested_service: 'pest control revisit' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(laneMismatch?.service_key).toBe('pest_general_quarterly');
    expect(reServiceLaneForPlanRow(CATALOG.find((s) => s.service_key === 'pest_general_quarterly'))).toBe('pest');
    expect(reServiceLaneForPlanRow(GENERIC_ROW)).toBeNull();
  });

  test('a HISTORICAL re-service mention does not convert an explicit plan booking (codex r5)', () => {
    const plan = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'General Pest Control (Quarterly)', requested_service: "schedule my quarterly visit; last month's re-service worked great" },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(plan?.service_key).toBe('pest_general_quarterly');
    expect(hasCallReServiceIntent({ call_summary: "last month's re-service worked great, book my regular visit" })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'we had a re-service two weeks ago' })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'you did a revisit in the past and it helped' })).toBe(false);
    // A current ask alongside a historical mention keeps its intent.
    expect(hasCallReServiceIntent({ call_summary: "last month's re-service worked great — can we get another re-service now" })).toBe(true);
  });

  test('a prior-visit cue MOTIVATING a current request keeps its intent (codex r6)', () => {
    expect(hasCallReServiceIntent({ call_summary: 'I need a re-service because the last visit did not work' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'last visit missed the lanai, please spray again' })).toBe(true);
    const row = resolveCallBookingCatalogService({
      extracted: { requested_service: 'I need a re-service because the last visit did not work' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('pest_re_service');
  });

  test('dual-lane eligibility with no lane evidence declines — never guesses a free service (codex r5)', () => {
    const ambiguous = resolveCallBookingCatalogService({
      extracted: { requested_service: 'please come back out and take care of it' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest', 'lawn'],
      coarseServiceLabel: null,
    });
    expect(ambiguous).toBeNull();
    // Both kinds of evidence at once is just as ambiguous.
    const both = resolveCallBookingCatalogService({
      extracted: { requested_service: 'come back out — ants inside and the lawn weeds are back' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest', 'lawn'],
      coarseServiceLabel: null,
    });
    expect(both).toBeNull();
  });

  test('contraction negations (aren\'t/weren\'t/haven\'t/hasn\'t) are not intent (codex r7)', () => {
    expect(hasCallReServiceIntent({ call_summary: "we aren't asking for a re-service; schedule our regular quarterly visit" })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: "we haven't needed a re-service before, book the regular visit" })).toBe(false);
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'General Pest Control (Quarterly)', requested_service: "we aren't asking for a re-service; schedule our regular quarterly visit" },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('pest_general_quarterly');
  });

  test('past need/want statements stay historical (codex r7)', () => {
    expect(hasCallReServiceIntent({ call_summary: 'schedule my quarterly visit; last time I needed a re-service too' })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'previously we wanted a re-service but the quarterly covered it' })).toBe(false);
    // The r6 motivating examples still keep their intent without need/want breaks.
    expect(hasCallReServiceIntent({ call_summary: 'I need a re-service because the last visit did not work' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'last visit missed the lanai, please spray again' })).toBe(true);
  });

  test('a deterministic keyword row outranks a GENERIC model pick (codex r7)', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', requested_service: 'rodent inspection re-visit' },
      transcription: 'the rats are back, we need the rodent inspection re-visit',
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'Rodent Control',
    });
    expect(row?.service_key).toBe('rodent_inspection');
    // A lane-family PLAN pick is specific — it still outranks keyword rules.
    const plan = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'General Pest Control (Quarterly)' },
      transcription: 'german roaches in the kitchen',
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: [],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(plan?.service_key).toBe('pest_general_quarterly');
  });

  test('"revisit the pricing" (verb + abstract object) is NOT booking intent (codex r9)', () => {
    expect(hasCallReServiceIntent({ call_summary: 'customer wants to revisit the pricing on his plan and book the regular quarterly visit' })).toBe(false);
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'General Pest Control (Quarterly)', call_summary: 'wants to revisit the pricing and schedule the regular quarterly visit' },
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('pest_general_quarterly');
    // Bare abstract objects without a determiner are blocked too (codex follow-up).
    expect(hasCallReServiceIntent({ call_summary: 'revisit pricing and schedule the regular quarterly visit' })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'wants to revisit billing next month' })).toBe(false);
    // Positive whitelist (codex #3231): ANY non-service object is blocked,
    // not just a listed noun — payment/account/terms included.
    expect(hasCallReServiceIntent({ call_summary: 'revisit payment terms and book the regular quarterly visit' })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'we should revisit the account setup' })).toBe(false);
    // Service-ish objects keep their intent — locations and pests included
    // (codex #3231 r2).
    expect(hasCallReServiceIntent({ call_summary: 'can you revisit the house this week' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'revisit between treatments, the ants are back' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'please revisit kitchen because the ants are back' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'revisit ants' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'revisit the lanai for wasps' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'revisit next week for the ants' })).toBe(true);
    // Terminal scheduling expressions count too (codex #3231 r4).
    expect(hasCallReServiceIntent({ call_summary: 'please revisit on Friday' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'revisit next friday' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'revisit at 9 am' })).toBe(true);
    // Intra-clause punctuation cannot launder an administrative object
    // (codex #3231 r5) — but a comma that leads back to service evidence,
    // or true clause-ending punctuation, keeps its intent.
    expect(hasCallReServiceIntent({ call_summary: 'revisit: payment terms and book the regular quarterly visit' })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'revisit, the ants are back inside' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'customer asked for a revisit. Payment discussed separately.' })).toBe(true);
    // Non-terminator symbols cannot launder either (codex #3231 r6) — and
    // two-digit clock times still count in plain word position.
    expect(hasCallReServiceIntent({ call_summary: 'revisit $100 pricing and book the regular quarterly visit' })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'revisit at 10' })).toBe(true);
    // Bare numbers are administrative unless in scheduling shape (codex r7).
    expect(hasCallReServiceIntent({ call_summary: 'revisit 2026 pricing and book the regular quarterly visit' })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'revisit 100 dollar balance' })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'revisit 9 am works for us' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'revisit on the 15th' })).toBe(true);
    // A temporal modifier alone never launders an administrative object
    // (codex #3231 r3).
    expect(hasCallReServiceIntent({ call_summary: "revisit next month's pricing and book the regular quarterly visit" })).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'revisit after the invoice goes out' })).toBe(false);
    // Noun usage keeps its intent.
    expect(hasCallReServiceIntent({ requested_service: 'schedule a revisit' })).toBe(true);
    expect(hasCallReServiceIntent({ requested_service: 'Pest control revisit' })).toBe(true);
  });

  test('agent-offered re-service wording in the transcript is NOT the caller\'s intent (codex r9)', () => {
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'General Pest Control (Quarterly)', requested_service: 'regular quarterly visit', call_summary: 'Customer booked the regular quarterly visit.' },
      transcription: 'Agent: Is this a re-service? Caller: No, schedule my regular quarterly visit.',
      services: CATALOG_WITH_GENERIC,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(row?.service_key).toBe('pest_general_quarterly');
  });

  test('a re-service row never prices — even a transcript-quoted number stays off the visit (codex r2)', () => {
    expect(resolveCallBookingPrice({ quotedPrice: 109, catalogRow: RE_SERVICES[0] }))
      .toEqual({ price: null, source: null });
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: RE_SERVICES[1] }))
      .toEqual({ price: null, source: null });
    expect(callBookingInvoiceOnComplete({ price: null, catalogRow: RE_SERVICES[0] })).toBe(false);
  });

  test('a re-service primary never plans a follow-up child — it IS the free callback (codex r2)', () => {
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true },
      catalogRow: RE_SERVICES[0],
      parentDate: '2026-08-06',
      parentWindowStart: '09:00',
    })).not.toBeNull(); // the shared planner itself is service-agnostic…
    // …the processor gates it: callFollowUpPlan is null for re-service rows
    // (asserted structurally here — the gate keys on isReServiceCatalogRow).
    expect(isReServiceCatalogRow(RE_SERVICES[0])).toBe(true);
  });

  test('loadCallReServiceRows queries by service_key without a booking_enabled filter and fails open', async () => {
    const wheres = [];
    const chain = {
      where: jest.fn((arg) => { wheres.push(arg); return chain; }),
      whereIn: jest.fn((col, vals) => { wheres.push([col, vals]); return chain; }),
      select: jest.fn().mockResolvedValue([{ service_key: 'pest_re_service' }]),
    };
    const conn = jest.fn(() => chain);
    const rows = await loadCallReServiceRows(conn);
    expect(rows).toEqual([{ service_key: 'pest_re_service' }]);
    expect(wheres[0]).toEqual({ is_active: true });
    expect(wheres[1]).toEqual(['service_key', ['pest_re_service', 'lawn_re_service']]);

    const broken = jest.fn(() => { throw new Error('db down'); });
    expect(await loadCallReServiceRows(broken)).toEqual([]);
  });
});

describe('resolveCallBookingPrice', () => {
  const roach = CATALOG[0];

  test('transcript-quoted price wins over catalog', () => {
    expect(resolveCallBookingPrice({ quotedPrice: 375, catalogRow: roach }))
      .toEqual({ price: 375, source: 'transcript' });
  });

  test('catalog base_price backstops a one_time service with no quote', () => {
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: roach }))
      .toEqual({ price: 350, source: 'catalog' });
  });

  // The call booker's agreed-one-time-job hold: it keeps a one-time service only when a call booking can
  // price that service.
  test('callServiceBooksAtPrice: the named service is a one-time row a call booking can put that price on', () => {
    expect(callServiceBooksAtPrice(CATALOG, roach.name, 250)).toBe(true);
    expect(callServiceBooksAtPrice(CATALOG, ` ${roach.name.toUpperCase()} `, 250)).toBe(true);
    // A plan row never takes a visit price; a name the catalog does not hold has no row.
    expect(callServiceBooksAtPrice(CATALOG, CATALOG[2].name, 250)).toBe(false);
    expect(callServiceBooksAtPrice(CATALOG, 'Some Service Nobody Sells', 250)).toBe(false);
    expect(callServiceBooksAtPrice(CATALOG, null, 250)).toBe(false);
    // No price, a price out of the booking's bounds, or a price the booking would round: not that price.
    expect(callServiceBooksAtPrice(CATALOG, roach.name, null)).toBe(false);
    expect(callServiceBooksAtPrice(CATALOG, roach.name, 3.5)).toBe(false);
    expect(callServiceBooksAtPrice(CATALOG, roach.name, 250.004)).toBe(false);
    // A fixed row's list price that equals a rejected quote is not the quote (the fallback, not the call's price).
    const fixedAtBound = { ...roach, pricing_type: 'fixed', base_price: 3.5 };
    expect(resolveCallBookingPrice({ quotedPrice: 3.5, catalogRow: fixedAtBound })).toEqual({ price: 3.5, source: 'catalog' });
    expect(callServiceBooksAtPrice([fixedAtBound], roach.name, 3.5)).toBe(false);
    // No catalog.
    expect(callServiceBooksAtPrice(null, roach.name, 250)).toBe(false);
    expect(callServiceBooksAtPrice([], roach.name, 250)).toBe(false);
  });

  // The call booking check ties a price to a visit by the service name alone. The booking's own lookup also
  // bridges a short name, a key and a renamed label; a reading that names the row that way is no hold.
  test('callServiceBooksAtPrice: the name must be the row\'s own current name, not a bridged one', () => {
    const named = { id: 'svc-one-time', service_key: 'pest_one_time', name: 'One-Time Pest Control Service', short_name: 'One-Time Pest', billing_type: 'one_time', pricing_type: 'variable', base_price: null };
    const services = [...CATALOG, named];
    expect(callServiceBooksAtPrice(services, named.name, 250)).toBe(true);
    expect(callServiceBooksAtPrice(services, ` ${named.name.toUpperCase()} `, 250)).toBe(true); // case and outer spaces do not count
    for (const bridged of [named.short_name, named.service_key, 'One-Time Pest Control']) {
      // The booking's lookup still finds the row by each of these.
      expect(resolveCallBookingCatalogService({ extracted: { specific_service_name: bridged }, transcription: '', services })).toBe(named);
      expect(callServiceBooksAtPrice(services, bridged, 250)).toBe(false);
    }
  });

  test('recurring services never take the catalog fallback', () => {
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: CATALOG[2] }))
      .toEqual({ price: null, source: null });
  });

  test('a quoted rate on a recurring service is NOT billable — subscription billing owns it', () => {
    expect(resolveCallBookingPrice({ quotedPrice: 65, catalogRow: CATALOG[2] }))
      .toEqual({ price: null, source: null });
  });

  test('a quote with no catalog match is NOT billable — billing type unknown', () => {
    expect(resolveCallBookingPrice({ quotedPrice: 350, catalogRow: null }))
      .toEqual({ price: null, source: null });
  });

  test('a variable-priced one_time service never takes its base_price on its own', () => {
    const exclusion = CATALOG.find((s) => s.service_key === 'rodent_exclusion');
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: exclusion }))
      .toEqual({ price: null, source: null });
  });

  test('a transcript quote on a variable-priced one_time service IS billable — it is the agreed job price', () => {
    const exclusion = CATALOG.find((s) => s.service_key === 'rodent_exclusion');
    expect(resolveCallBookingPrice({ quotedPrice: 1450, catalogRow: exclusion }))
      .toEqual({ price: 1450, source: 'transcript' });
  });

  test('no quote and no catalog row -> null', () => {
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: null }))
      .toEqual({ price: null, source: null });
  });

  test('implausible quotes are rejected, catalog backstop applies', () => {
    expect(resolveCallBookingPrice({ quotedPrice: 3.5, catalogRow: roach }).source).toBe('catalog');
    expect(resolveCallBookingPrice({ quotedPrice: 9415551234, catalogRow: roach }).source).toBe('catalog');
  });

  test('numeric strings are coerced', () => {
    expect(sanitizeQuotedCallPrice('$350')).toBe(350);
    expect(sanitizeQuotedCallPrice('350.50')).toBe(350.5);
    expect(sanitizeQuotedCallPrice('$1,350')).toBe(1350);
    expect(sanitizeQuotedCallPrice('abc')).toBeNull();
    expect(sanitizeQuotedCallPrice(null)).toBeNull();
  });

  test('range-like strings are rejected, never concatenated into an inflated price', () => {
    expect(sanitizeQuotedCallPrice('50 to 60')).toBeNull();
    expect(sanitizeQuotedCallPrice('350 or 450')).toBeNull();
    expect(sanitizeQuotedCallPrice('2 treatments at 175')).toBeNull();
    expect(resolveCallBookingPrice({ quotedPrice: '50 to 60', catalogRow: roach }))
      .toEqual({ price: 350, source: 'catalog' });
  });
});

describe('callBookingInvoiceOnComplete', () => {
  const roach = CATALOG.find((s) => s.service_key === 'cockroach_control');
  const quarterly = CATALOG.find((s) => s.service_key === 'pest_general_quarterly');

  test('priced one_time catalog booking flags invoice-on-complete', () => {
    expect(callBookingInvoiceOnComplete({ price: 350, catalogRow: roach })).toBe(true);
  });

  test('recurring catalog row never flags, even with a transcript-quoted price', () => {
    expect(callBookingInvoiceOnComplete({ price: 65, catalogRow: quarterly })).toBe(false);
  });

  test('coarse legacy label (no catalog row) never flags — billing type unknown', () => {
    expect(callBookingInvoiceOnComplete({ price: 150, catalogRow: null })).toBe(false);
  });

  test('unpriced one_time booking does not flag', () => {
    expect(callBookingInvoiceOnComplete({ price: null, catalogRow: roach })).toBe(false);
  });
});

describe('resolveCallFollowUpPlan', () => {
  const roach = CATALOG[0];

  describe('two-treatment package rows (GATE_PACKAGE_FOLLOWUP_AUTOBOOK)', () => {
    const prior = process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK;
    afterEach(() => {
      if (prior === undefined) delete process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK;
      else process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK = prior;
    });

    test('gate on: a cockroach_control booking plans visit 2 with no transcript mention', () => {
      process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK = 'true';
      const plan = resolveCallFollowUpPlan({
        extracted: {},
        catalogRow: roach,
        parentDate: '2026-07-02',
        parentWindowStart: '08:00',
      });
      // packageOnly: nobody discussed it — the writer skips it while the
      // primary is still a pending office-review request.
      expect(plan).toEqual({ scheduledDate: '2026-07-16', windowStart: '08:00', packageOnly: true });
      // A discussed follow-up on the same row is an ordinary plan.
      expect(resolveCallFollowUpPlan({
        extracted: { follow_up_visit_mentioned: true }, catalogRow: roach, parentDate: '2026-07-02', parentWindowStart: '08:00',
      })).toEqual({ scheduledDate: '2026-07-16', windowStart: '08:00' });
    });

    test('gate on: a non-package row still needs the mention', () => {
      process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK = 'true';
      expect(resolveCallFollowUpPlan({ extracted: {}, catalogRow: CATALOG[2], parentDate: '2026-07-02' })).toBeNull();
    });

    test('gate off (unset / not exactly true): byte-identical — no mention, no plan', () => {
      delete process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK;
      expect(resolveCallFollowUpPlan({ extracted: {}, catalogRow: roach, parentDate: '2026-07-02' })).toBeNull();
      process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK = 'TRUE';
      expect(resolveCallFollowUpPlan({ extracted: {}, catalogRow: roach, parentDate: '2026-07-02' })).toBeNull();
    });
  });

  test('a rodent service never plans a trap-check visit, even when the call discussed one (owner ruling 2026-11-02)', () => {
    // Staff said the trapping price includes one trap check, and even named a
    // day. Every rodent_* row is covered: the trapping family, the general
    // rodent service a plain "rats" call books, and rodent_inspection.
    const discussed = { follow_up_visit_mentioned: true, follow_up_date_time: '2026-11-06T13:00' };
    const rodentRows = CATALOG.filter((s) => /^rodent_/.test(s.service_key));
    expect(rodentRows.map((s) => s.service_key)).toEqual(expect.arrayContaining(['rodent_trapping', 'rodent_general_one_time', 'rodent_inspection']));
    for (const catalogRow of rodentRows) {
      expect(resolveCallFollowUpPlan({ extracted: discussed, catalogRow, parentDate: '2026-11-03', parentWindowStart: '13:00' })).toBeNull();
    }
    // The same discussion on a non-rodent row still plans visit 2.
    expect(resolveCallFollowUpPlan({ extracted: discussed, catalogRow: roach, parentDate: '2026-11-03', parentWindowStart: '13:00' }))
      .toEqual({ scheduledDate: '2026-11-06', windowStart: '13:00', hourStated: true });
  });

  test('mention with no date -> parent date + catalog interval, parent window', () => {
    const plan = resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true },
      catalogRow: roach,
      parentDate: '2026-07-02',
      parentWindowStart: '08:00',
    });
    expect(plan).toEqual({ scheduledDate: '2026-07-16', windowStart: '08:00' });
  });

  test('default interval is 14 days when the catalog row has none', () => {
    const plan = resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true },
      catalogRow: null,
      parentDate: '2026-07-02',
      parentWindowStart: '10:00',
    });
    expect(plan.scheduledDate).toBe('2026-07-16');
  });

  test('explicitly agreed future follow-up date and time win', () => {
    const plan = resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true, follow_up_date_time: '2026-07-20T13:00' },
      catalogRow: roach,
      parentDate: '2026-07-02',
      parentWindowStart: '08:00',
    });
    // The call set the hour: it is kept as is (plan-taken-hour.js callFollowUpWindow).
    expect(plan).toEqual({ scheduledDate: '2026-07-20', windowStart: '13:00', hourStated: true });
  });

  test('an hour the call did not set is a copy: no hourStated flag (it may move to a free hour)', () => {
    // A mention with no date or time: visit 1's hour.
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true }, catalogRow: roach, parentDate: '2026-07-02', parentWindowStart: '10:00',
    })).toEqual({ scheduledDate: '2026-07-16', windowStart: '10:00' });
    // A stated date with a malformed time: the time is visit 1's.
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true, follow_up_date_time: '2026-07-20T13:75' },
      catalogRow: roach, parentDate: '2026-07-02', parentWindowStart: '10:00',
    })).toEqual({ scheduledDate: '2026-07-20', windowStart: '10:00' });
  });

  test('a follow_up_date_time alone (no boolean) still counts as mentioned', () => {
    const plan = resolveCallFollowUpPlan({
      extracted: { follow_up_date_time: '2026-07-20T13:00' },
      catalogRow: roach,
      parentDate: '2026-07-02',
    });
    expect(plan?.scheduledDate).toBe('2026-07-20');
  });

  test('a stated date on/before the initial visit falls back to the interval', () => {
    const plan = resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true, follow_up_date_time: '2026-07-02T08:00' },
      catalogRow: roach,
      parentDate: '2026-07-02',
      parentWindowStart: '08:00',
    });
    expect(plan.scheduledDate).toBe('2026-07-16');
  });

  test('date-only signal equal to the parent date (copied confirmed_start_at) does NOT imply a follow-up', () => {
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_date_time: '2026-07-02T08:00' },
      catalogRow: roach,
      parentDate: '2026-07-02',
      parentWindowStart: '08:00',
    })).toBeNull();
  });

  test('date-only signal before the parent date does NOT imply a follow-up', () => {
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: false, follow_up_date_time: '2026-06-20' },
      catalogRow: roach,
      parentDate: '2026-07-02',
    })).toBeNull();
  });

  test('no mention -> no follow-up', () => {
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: false },
      catalogRow: roach,
      parentDate: '2026-07-02',
    })).toBeNull();
  });

  test('invalid parent date -> no follow-up', () => {
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true },
      catalogRow: roach,
      parentDate: 'July 2',
    })).toBeNull();
  });

  test('date-shaped but non-calendar parent date (2026-13-01) -> no follow-up', () => {
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true },
      catalogRow: roach,
      parentDate: '2026-13-01',
    })).toBeNull();
  });

  test('date-shaped but non-calendar extracted date (2026-02-30) falls back to the interval', () => {
    const plan = resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true, follow_up_date_time: '2026-02-30T13:00' },
      catalogRow: roach,
      parentDate: '2026-02-02',
      parentWindowStart: '08:00',
    });
    expect(plan).toEqual({ scheduledDate: '2026-02-16', windowStart: '08:00' });
  });

  test('bogus extracted window time (13:75) is dropped in favor of the parent window', () => {
    const plan = resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true, follow_up_date_time: '2026-07-20T13:75' },
      catalogRow: roach,
      parentDate: '2026-07-02',
      parentWindowStart: '08:00',
    });
    expect(plan).toEqual({ scheduledDate: '2026-07-20', windowStart: '08:00' });
  });

  test('garbage follow_up_date_time alone ("two weeks") does not create a follow-up', () => {
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: false, follow_up_date_time: 'two weeks' },
      catalogRow: roach,
      parentDate: '2026-07-02',
      parentWindowStart: '08:00',
    })).toBeNull();
  });

  test('non-calendar follow_up_date_time alone (no boolean) does not create a follow-up', () => {
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_date_time: '2026-02-30T13:00' },
      catalogRow: roach,
      parentDate: '2026-02-02',
    })).toBeNull();
  });

  test('bogus parent window start falls back to 09:00', () => {
    const plan = resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true },
      catalogRow: roach,
      parentDate: '2026-07-02',
      parentWindowStart: '8am',
    });
    expect(plan).toEqual({ scheduledDate: '2026-07-16', windowStart: '09:00' });
  });
});

describe('extraction plumbing for the new booking fields', () => {
  test('V2 model output with the new optional fields passes schema validation', () => {
    const output = {
      meta: {
        is_voicemail: false,
        is_spam: false,
        transcript_word_count: 342,
        transcript_duration_seconds: 185,
        call_summary: 'Caller reports roaches under the dishwasher, booked treatment.',
      },
      caller: {
        name_full: 'Adam Pitts',
        first_name: 'Adam',
        last_name: 'Pitts',
        organization_name: null,
        name_confidence: 0.9,
        phone_e164: '+19415551234',
        phone_raw_spoken: null,
        phone_source: 'caller_id',
        email: null,
        relationship_to_property: 'owner',
        on_site_authorization: true,
        decision_maker_present: true,
        preferred_contact_method: 'phone',
      },
      consent: {
        sms_consent_given: true,
        sms_consent_quote: 'Yes, text me the confirmation.',
        call_recording_disclosed: true,
        do_not_contact_request: false,
        sms_declined: false,
      },
      property: {
        service_address: {
          raw_text: '14506 20th Street East, Parrish',
          street_line_1: '14506 20th Street East',
          street_line_2: null,
          city: 'Parrish',
          state: 'FL',
          postal_code: '34219',
          county: 'Manatee',
          subdivision_or_community: null,
          normalization_status: 'not_attempted',
        },
        property_type: 'single_family',
        hoa_community_flag: false,
        hoa_common_area_service: false,
        commercial_subtype: null,
        approximate_lot_size_acres: null,
        approximate_living_sqft: null,
        pets_on_property: { present: false, species_notes: null },
        access_notes: null,
      },
      service_request: {
        primary_service_category: 'pest_general',
        secondary_categories: [],
        pests_observed_status: 'observed',
        pests_observed: [
          {
            pest_type: 'roaches_german',
            location_on_property: 'kitchen',
            severity_signal: 'sighting_multiple',
            first_observed: 'this week',
            prior_treatment_attempts: null,
          },
        ],
        service_intent: 'active_infestation_treatment',
        urgency: 'within_48_hours',
        waveguard_tier_mentioned: null,
        specific_service_name: 'Cockroach Control Service',
        quoted_price_usd: 350,
      },
      customer_history: {
        status: 'new_customer',
        competitor_name: null,
        referral_source: null,
        prior_complaint_mentioned: false,
      },
      scheduling: {
        status: 'confirmed',
        confirmed_start_at: '2026-07-02T08:00:00-04:00',
        requested_date_range_start: null,
        requested_date_range_end: null,
        preferred_time_of_day: 'morning',
        callback_window_start: null,
        callback_window_end: null,
        follow_up_mentioned: true,
        follow_up_start_at: null,
        blackout_dates: [],
        scheduling_notes_raw: null,
      },
      sentiment_and_lead: {
        sentiment: 'neutral',
        lead_quality: 'hot',
        objections_raised: [],
        buying_signals: ['just come, that is fine'],
      },
      evidence: [
        {
          field_path: '/scheduling/status',
          quote: 'First thing tomorrow morning will be fine.',
          speaker: 'caller',
          transcript_offset_ms: null,
        },
      ],
      confidence: {
        caller_identity: 0.9,
        service_address: 0.95,
        property_type: 0.8,
        primary_service_category: 0.95,
        urgency: 0.85,
        scheduling_window: 0.9,
        consent_capture: 0.92,
        overall: 0.91,
      },
      triage_flags: [],
    };
    const withNewFields = validateModelOutput(output);
    expect(withNewFields.valid).toBe(true);

    // Backward compat: the same output WITHOUT the new optional fields must
    // still validate (old prompt versions / models that omit them).
    delete output.service_request.specific_service_name;
    delete output.service_request.quoted_price_usd;
    delete output.scheduling.follow_up_mentioned;
    delete output.scheduling.follow_up_start_at;
    expect(validateModelOutput(output).valid).toBe(true);
  });

  test('flatView exposes specific service, quoted price, and follow-up fields', () => {
    const flat = flatView({
      meta: { schema_version: '1.0.0' },
      service_request: {
        primary_service_category: 'pest_general',
        specific_service_name: 'Cockroach Control Service',
        quoted_price_usd: 350,
      },
      scheduling: {
        status: 'confirmed',
        confirmed_start_at: '2026-07-02T08:00:00-04:00',
        follow_up_mentioned: true,
        follow_up_start_at: null,
      },
    });
    expect(flat.specific_service_name).toBe('Cockroach Control Service');
    expect(flat.quoted_price).toBe(350);
    expect(flat.follow_up_visit_mentioned).toBe(true);
    expect(flat.follow_up_date_time).toBeNull();
  });

  // service_request.price (schema 1.12.0, codex #4707 P1): flatView must
  // expose the normalized price fields so replay variance (FIELD_GROUPS in
  // replay-call-extraction-variance.js) can actually watch them — otherwise
  // a v8 extractor regression here goes unnoticed by the weekly bake-off.
  test('flatView exposes service_request.price fields', () => {
    const flat = flatView({
      meta: { schema_version: '1.13.0' },
      service_request: {
        primary_service_category: 'mosquito',
        price: {
          amount_usd: 90,
          amount_max_usd: 100,
          unit: 'per_quarter',
          accepted: false,
          caller_response: 'declined',
          stated_by: 'agent',
          prepay_term: 'annual',
          tier_mentioned: 'gold',
          evidence_quote: 'that runs ninety to a hundred a quarter',
        },
      },
    });
    expect(flat.price_amount_usd).toBe(90);
    expect(flat.price_amount_max_usd).toBe(100);
    expect(flat.price_unit).toBe('per_quarter');
    expect(flat.price_accepted).toBe(false);
    expect(flat.price_caller_response).toBe('declined');
    expect(flat.price_prepay_term).toBe('annual');
    expect(flat.price_tier_mentioned).toBe('gold');
    expect(flat.price_stated_by).toBe('agent');
    expect(flat.price_has_evidence).toBe(true);
    const noQuote = flatView({ meta: { schema_version: '1.13.0' }, service_request: { price: { amount_usd: 65, unit: 'one_time' } } });
    expect(noQuote.price_has_evidence).toBe(false);
  });

  test('flatView defaults every price field to null when price is absent or empty', () => {
    const absent = flatView({ meta: { schema_version: '1.13.0' }, service_request: {} });
    expect(absent.price_amount_usd).toBeNull();
    expect(absent.price_amount_max_usd).toBeNull();
    expect(absent.price_unit).toBeNull();
    expect(absent.price_accepted).toBeNull();
    expect(absent.price_caller_response).toBeNull();
    expect(absent.price_prepay_term).toBeNull();
    expect(absent.price_tier_mentioned).toBeNull();
    expect(absent.price_stated_by).toBeNull();
    expect(absent.price_has_evidence).toBeNull();
    expect(absent.price_count).toBeNull();

    const empty = flatView({
      meta: { schema_version: '1.13.0' },
      service_request: { price: { amount_usd: null, amount_max_usd: null, unit: null, accepted: null, caller_response: null, stated_by: null, prepay_term: null, tier_mentioned: null, evidence_quote: null } },
    });
    expect(empty.price_amount_usd).toBeNull();
    expect(empty.price_accepted).toBeNull();
    expect(empty.price_caller_response).toBeNull();
  });

  test('flatView keeps price_accepted a genuine tri-state (false survives, unlike a truthy-only flag)', () => {
    const declined = flatView({
      meta: { schema_version: '1.13.0' },
      service_request: { price: { amount_usd: 65, accepted: false, caller_response: 'declined' } },
    });
    expect(declined.price_accepted).toBe(false);
    expect(declined.price_caller_response).toBe('declined');
  });

  // service_request.prices[] (schema 1.13.0, #4707 follow-up 2): only the
  // COUNT is flattened — the array entries themselves are never flattened
  // individually, so readers must go to the nested extraction for detail.
  test('flatView exposes price_count as the length of service_request.prices, null when absent', () => {
    const absent = flatView({ meta: { schema_version: '1.13.0' }, service_request: { price: {} } });
    expect(absent.price_count).toBeNull();

    const withPrices = flatView({
      meta: { schema_version: '1.13.0' },
      service_request: {
        price: { amount_usd: 65, unit: 'one_time', caller_response: 'accepted' },
        prices: [
          { amount_usd: 65, unit: 'one_time', caller_response: 'accepted' },
          { amount_usd: 40, unit: 'per_month', caller_response: 'accepted' },
        ],
      },
    });
    expect(withPrices.price_count).toBe(2);
    expect(withPrices.price_amount_usd).toBe(65);
    expect(withPrices).not.toHaveProperty('prices');
  });

  // prices_signature (codex #4722 r1 P1, extended r2 push-gate P1):
  // price_count alone can't tell two 2-price extractions with a differing
  // secondary entry apart. amount_usd|amount_max_usd|unit|caller_response|
  // accepted|stated_by|prepay_term|tier_mentioned, plus an evidence
  // PRESENCE flag (never the verbatim quote — that's free text and never
  // diffed).
  test('flatView exposes prices_signature as a deterministic per-entry string, null when prices absent', () => {
    const absent = flatView({ meta: { schema_version: '1.13.0' }, service_request: { price: {} } });
    expect(absent.prices_signature).toBeNull();

    const withPrices = flatView({
      meta: { schema_version: '1.13.0' },
      service_request: {
        price: { amount_usd: 65, unit: 'one_time', caller_response: 'accepted' },
        prices: [
          { amount_usd: 65, amount_max_usd: null, unit: 'one_time', caller_response: 'accepted', prepay_term: null, tier_mentioned: null },
          { amount_usd: 40, amount_max_usd: null, unit: 'per_month', caller_response: 'not_at_issue', prepay_term: null, tier_mentioned: 'gold' },
        ],
      },
    });
    expect(withPrices.prices_signature).toBe('65||one_time|accepted|||||0;40||per_month|not_at_issue||||gold|0');

    // Order-sensitive, and differs when only the secondary entry's unit changes.
    const secondaryChanged = flatView({
      meta: { schema_version: '1.13.0' },
      service_request: {
        prices: [
          { amount_usd: 65, unit: 'one_time', caller_response: 'accepted' },
          { amount_usd: 40, unit: 'per_quarter', caller_response: 'not_at_issue', tier_mentioned: 'gold' },
        ],
      },
    });
    expect(secondaryChanged.prices_signature).not.toBe(withPrices.prices_signature);
  });

  // codex #4722 r2 push-gate P1: stated_by, accepted, and evidence
  // PRESENCE must be part of the signature — otherwise a secondary entry
  // that silently flips from a caller-mentioned competitor price to an
  // agent-stated one (or drops its supporting evidence, or a legacy
  // accepted-only entry's acceptance changes) reads as unchanged even
  // though the Calls tab "All prices" row would display it differently.
  test('prices_signature changes when only a secondary entry\'s stated_by, accepted, or evidence presence changes', () => {
    const base = flatView({
      meta: { schema_version: '1.13.0' },
      service_request: {
        prices: [
          { amount_usd: 300, unit: 'one_time', caller_response: 'accepted' },
          { amount_usd: 40, unit: 'per_month', stated_by: 'caller', evidence_quote: 'a competitor charges forty a month' },
        ],
      },
    });
    const statedByChanged = flatView({
      meta: { schema_version: '1.13.0' },
      service_request: {
        prices: [
          { amount_usd: 300, unit: 'one_time', caller_response: 'accepted' },
          { amount_usd: 40, unit: 'per_month', stated_by: 'agent', evidence_quote: 'a competitor charges forty a month' },
        ],
      },
    });
    const evidenceDropped = flatView({
      meta: { schema_version: '1.13.0' },
      service_request: {
        prices: [
          { amount_usd: 300, unit: 'one_time', caller_response: 'accepted' },
          { amount_usd: 40, unit: 'per_month', stated_by: 'caller' },
        ],
      },
    });
    const acceptedChanged = flatView({
      meta: { schema_version: '1.13.0' },
      service_request: {
        prices: [
          { amount_usd: 300, unit: 'one_time', caller_response: 'accepted' },
          { amount_usd: 40, unit: 'per_month', accepted: false },
        ],
      },
    });
    // Every variant reads as a real change against the base.
    expect(statedByChanged.prices_signature).not.toBe(base.prices_signature);
    expect(evidenceDropped.prices_signature).not.toBe(base.prices_signature);
    expect(acceptedChanged.prices_signature).not.toBe(base.prices_signature);
    // And the primary entry alone (identical on all four) doesn't hide it —
    // price_count is unchanged, so it's the signature carrying the signal.
    expect(base.price_count).toBe(statedByChanged.price_count);
    expect(base.price_count).toBe(evidenceDropped.price_count);
    expect(base.price_count).toBe(acceptedChanged.price_count);
  });

  // caller.caller_id_disclaimed / caller.phone_note (schema 1.14.0, live
  // miss 2026-09-25, call 6fee5f34): flatView must expose these so replay
  // variance (FIELD_GROUPS medium) watches them the same way it watches price.
  test('flatView exposes caller_id_disclaimed and phone_note', () => {
    const flat = flatView({
      meta: { schema_version: '1.14.0' },
      caller: { caller_id_disclaimed: true, phone_note: 'office line, routes to me', phone_source: 'caller_id' },
    });
    expect(flat.caller_id_disclaimed).toBe(true);
    expect(flat.phone_note).toBe('office line, routes to me');
  });

  test('flatView keeps caller_id_disclaimed a genuine tri-state (false survives, absent reads null)', () => {
    const disclaimedFalseIsNeverModelSet = flatView({
      meta: { schema_version: '1.14.0' },
      caller: { caller_id_disclaimed: false },
    });
    // The model never emits false (schema description), but flatView must
    // still pass a false value through unchanged if one ever arrives —
    // never silently collapsed to null.
    expect(disclaimedFalseIsNeverModelSet.caller_id_disclaimed).toBe(false);

    const absent = flatView({ meta: { schema_version: '1.14.0' }, caller: {} });
    expect(absent.caller_id_disclaimed).toBeNull();
    expect(absent.phone_note).toBeNull();

    const nulled = flatView({ meta: { schema_version: '1.14.0' }, caller: { caller_id_disclaimed: null, phone_note: null } });
    expect(nulled.caller_id_disclaimed).toBeNull();
    expect(nulled.phone_note).toBeNull();
  });

  test('normalizeCallExtraction sanitizes the new V1 fields', () => {
    const out = normalizeCallExtraction({
      quoted_price: '350',
      follow_up_visit_mentioned: true,
      follow_up_date_time: ' 2026-07-16T08:00 ',
      specific_service_name: ' Cockroach Control Service ',
    });
    expect(out.quoted_price).toBe(350);
    expect(out.follow_up_visit_mentioned).toBe(true);
    expect(out.follow_up_date_time).toBe('2026-07-16T08:00');
    expect(out.specific_service_name).toBe('Cockroach Control Service');

    const junk = normalizeCallExtraction({ quoted_price: 'call me', follow_up_visit_mentioned: 'yes' });
    expect(junk.quoted_price).toBeNull();
    expect(junk.follow_up_visit_mentioned).toBe(false);

    // Ranges must not collapse into a concatenated number ("50 to 60" -> 5060).
    expect(normalizeCallExtraction({ quoted_price: '50 to 60' }).quoted_price).toBeNull();
    expect(normalizeCallExtraction({ quoted_price: '$1,350' }).quoted_price).toBe(1350);
  });

  test('extraction prompt lists the bookable catalog when provided', () => {
    const prompt = buildExtractionPrompt('transcript', '+19415550000', '2026-07-01', {
      bookableServiceNames: ['Cockroach Control Service', 'Bed Bug Treatment'],
    });
    expect(prompt).toContain('BOOKABLE SERVICE CATALOG');
    expect(prompt).toContain('- Cockroach Control Service');
    // Without the option the list block is absent (keeps PROMPT_HASH inputs stable).
    expect(buildExtractionPrompt('t', 'p', 'd')).not.toContain('- Cockroach Control Service');
  });
});

jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn().mockResolvedValue({ id: 'n1' }),
}));
jest.mock('../services/scheduling/occupancy', () => ({
  ...jest.requireActual('../services/scheduling/occupancy'),
  acquireOccupancyLocks: jest.fn().mockResolvedValue(undefined),
  findConflictingVisits: jest.fn().mockResolvedValue([]),
}));
const occupancy = require('../services/scheduling/occupancy');

describe('shiftCallFollowUpsForParentMove (shared parent-move child shift)', () => {
  beforeEach(() => { occupancy.acquireOccupancyLocks.mockClear(); occupancy.findConflictingVisits.mockClear(); occupancy.findConflictingVisits.mockResolvedValue([]); });

  // Chain-recording fake knex conn: captures the where filter, whereIn ids,
  // update payload, raw calls, and advisory-lock keys; the child SELECT
  // resolves to canned kid rows and update() to the canned row count.
  // Mirrors the real surface the fenced implementation uses (mock ≠ prod
  // export rule): conn.transaction(cb) hands cb a trx.
  function fakeConn({ updatedCount = 1, kids = [{ id: 'kid-1', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19' }] } = {}) {
    const log = { table: null, where: null, wheres: [], update: null, raws: [], lockKeys: [] };
    const trx = (table) => {
      log.table = table;
      const chain = {
        where: (arg) => { log.wheres.push(arg); if (!log.where) log.where = arg; return chain; },
        whereRaw: (sql, bindings) => { log.wheres.push({ sql, bindings }); return chain; },
        select: () => Promise.resolve(kids),
        update: (arg) => { log.update = arg; return Promise.resolve(updatedCount); },
      };
      return chain;
    };
    trx.raw = (sql, bindings) => {
      const raw = { sql, bindings };
      log.raws.push(raw);
      if (String(sql).includes('pg_advisory_xact_lock')) {
        log.lockKeys.push(bindings && bindings[1]);
        return Promise.resolve();
      }
      return raw;
    };
    trx.fn = { now: () => 'NOW()' };
    const conn = (table) => trx(table);
    conn.raw = trx.raw;
    conn.fn = trx.fn;
    conn.transaction = (cb) => cb(trx);
    return { conn, log };
  }

  test('a package visit 2 follows a parent move only until it is rescheduled on its own', async () => {
    const { conn, log } = fakeConn({ updatedCount: 1 });
    await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05' });
    // The plan read excludes a package child with a reschedule_log row of
    // its own (a customer's same-day time change included). Booking-time
    // evidence, never the editable catalog interval (codex #5896 r2 P2).
    const marker = log.wheres.find((w) => w && w.sql && /reschedule_log/.test(w.sql));
    expect(marker).toEqual({
      sql: '(source_action <> ? OR NOT EXISTS (SELECT 1 FROM reschedule_log rl WHERE rl.scheduled_service_id = scheduled_services.id))',
      bindings: ['package_followup_auto'],
    });
  });

  test('shifts the still-pending, never-confirmed child by the parent delta', async () => {
    const { conn, log } = fakeConn({ updatedCount: 1 });
    const shifted = await shiftCallFollowUpsForParentMove({
      conn,
      parentServiceId: 'svc-parent',
      fromDate: '2026-07-02',
      toDate: '2026-07-05',
    });
    expect(shifted).toBe(1);
    expect(log.table).toBe('scheduled_services');
    // Narrow filter: the parent's never-customer-confirmed linked children —
    // the AI-call child while still pending, the package auto-book child
    // (booked confirmed) while pending or confirmed. Nothing else.
    expect(log.where).toEqual({ parent_service_id: 'svc-parent', customer_confirmed: false });
    expect(log.wheres).toContainEqual({
      sql: "((source_action = ? AND status = 'pending') OR (source_action = ? AND status IN ('pending', 'confirmed')))",
      bindings: ['ai_call_pipeline_followup', 'package_followup_auto'],
    });
    // Delta applied in SQL: scheduled_date + (to - from).
    expect(log.raws.some((r) => Array.isArray(r.bindings) && r.bindings[0] === '2026-07-05' && r.bindings[1] === '2026-07-02')).toBe(true);
    // Fenced: both the child's current and destination tech-days are locked
    // BEFORE the write, and the day change clears the stale route_order.
    expect(log.lockKeys).toEqual(expect.arrayContaining(['t1:2026-07-16', 't1:2026-07-19']));
    expect(log.update).toMatchObject({ route_order: null });
    // Per-row write keyed to the pre-lock observed id + day — a child moved
    // by a concurrent writer misses instead of being double-shifted.
    expect(log.wheres).toContainEqual({ id: 'kid-1' });
    expect(log.wheres).toContainEqual(expect.objectContaining({ bindings: ['2026-07-16'] }));
  });

  test('takes rung-1 date-occupancy locks for every destination day itself (own transaction) — unless the caller holds them', async () => {
    const { conn } = fakeConn();
    await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05' });
    expect(occupancy.acquireOccupancyLocks).toHaveBeenCalledWith(expect.anything(), ['2026-07-19']);
    occupancy.acquireOccupancyLocks.mockClear();
    await shiftCallFollowUpsForParentMove({ conn: fakeConn().conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05', occupancyHeld: true, plan: [{ id: 'kid-1', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19' }] });
    expect(occupancy.acquireOccupancyLocks).not.toHaveBeenCalled();
  });

  test('the destination probe carries the child\'s own technician (null when unassigned) — the write CASes on that same value', async () => {
    const kids = [
      { id: 'kid-1', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19', window_start: '09:00:00', window_end: null, estimated_duration_minutes: 60 },
      { id: 'kid-2', technician_id: null, day: '2026-07-16', new_day: '2026-07-19', window_start: '11:00:00', window_end: null, estimated_duration_minutes: 60 },
    ];
    const { conn, log } = fakeConn({ kids, updatedCount: 1 });
    await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05' });
    expect(occupancy.findConflictingVisits.mock.calls.map(([a]) => [a.excludeServiceIds[0], a.technicianId]))
      .toEqual([['kid-1', 't1'], ['kid-2', null]]);
    expect(log.wheres).toContainEqual(expect.objectContaining({ technician_id: 't1' }));
    expect(log.wheres).toContainEqual(expect.objectContaining({ technician_id: null }));
  });

  test('a child whose destination block is already booked is NOT written onto it — it keeps its date and is reported; a windowless child is not probed', async () => {
    const kids = [
      { id: 'kid-1', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19', window_start: '09:00:00', window_end: null, estimated_duration_minutes: 90 },
      { id: 'kid-2', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19', window_start: null, window_end: null, estimated_duration_minutes: null },
    ];
    const { conn, log } = fakeConn({ kids, updatedCount: 1 });
    occupancy.findConflictingVisits.mockResolvedValueOnce([{ id: 'other' }]);
    const report = {};
    const { notifyAdmin } = require('../services/notification-service');
    notifyAdmin.mockClear();
    const shifted = await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05', report });
    // The durable card rings for every caller — a report only adds the response warning.
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    expect(occupancy.findConflictingVisits).toHaveBeenCalledTimes(1);
    expect(occupancy.findConflictingVisits.mock.calls[0][0]).toMatchObject({ date: '2026-07-19', windowStart: '09:00', windowEnd: '10:30', excludeServiceIds: ['kid-1'] });
    expect(report.skipped).toEqual([{ id: 'kid-1', day: '2026-07-16', newDay: '2026-07-19' }]);
    // A shifted child reports BOTH of its own days — the parent's dates never
    // name them, and the post-change route refresh needs them (#4295 r1 P2).
    expect(report.shifted).toEqual([{ id: 'kid-2', previousDate: '2026-07-16', date: '2026-07-19', windowStart: null, windowEnd: null }]);
    expect(shifted).toBe(1); // only the windowless child moved
    expect(log.wheres).toContainEqual({ id: 'kid-2' });
    expect(log.wheres).not.toContainEqual({ id: 'kid-1' });
  });

  // The report's reminder sync and the technician's notice both read the window the child keeps.
  test('a shifted child is reported with the window it keeps: to the caller, after what the report already holds, and to its technician', async () => {
    const notice = jest.spyOn(require('../services/tech-visit-notifications'), 'notifyVisitRescheduled').mockResolvedValue(undefined);
    try {
      const kid = { id: 'kid-1', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60 };
      const { conn } = fakeConn({ kids: [kid], updatedCount: 1 });
      const earlier = { id: 'kid-0', previousDate: '2026-07-09', date: '2026-07-12', windowStart: null, windowEnd: null };
      const report = { shifted: [earlier] };
      expect(await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05', report })).toBe(1);
      expect(report).toEqual({ shifted: [earlier, { id: 'kid-1', previousDate: '2026-07-16', date: '2026-07-19', windowStart: '09:00:00', windowEnd: '10:00:00' }] });
      expect(notice.mock.calls).toEqual([[expect.objectContaining({
        visitId: 'kid-1', technicianId: 't1',
        previous: { date: '2026-07-16', windowStart: '09:00:00', windowEnd: '10:00:00' },
        snapshot: { date: '2026-07-19', windowStart: '09:00:00', windowEnd: '10:00:00' },
      })]]);
    } finally {
      notice.mockRestore();
    }
  });

  test.each([null, '09:00:00'])('rebases or clears a shifted child dispatch marker with window %s', async (windowStart) => {
    const { conn, log } = fakeConn({ kids: [{
      id: 'kid-1', day: '2026-07-16', new_day: '2026-07-19',
      window_start: windowStart, recurring_dispatch_due_date: '2026-07-16',
    }] });
    expect(await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05' })).toBe(1);
    expect(log.update.recurring_dispatch_due_date).toBe(windowStart ? null : '2026-07-19');
  });

  test('re-reads each child UNDER the locks: a child whose tech/day changed meanwhile is skipped, and the write CASes on the locked tech/window/duration', async () => {
    const before = { id: 'kid-1', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60 };
    // First select (pre-lock plan) → t1; second select (locked re-read) → the tech changed to t2.
    let selects = 0;
    const { conn, log } = fakeConn({ kids: [before] });
    const origConn = conn;
    const trxWrap = (table) => { const c = origConn(table); const sel = c.select; c.select = () => { selects += 1; return sel().then((rows) => (selects === 2 ? [{ ...before, technician_id: 't2' }] : rows)); }; return c; };
    trxWrap.raw = origConn.raw; trxWrap.fn = origConn.fn; trxWrap.transaction = (cb) => cb(trxWrap);
    const shifted = await shiftCallFollowUpsForParentMove({ conn: trxWrap, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05' });
    expect(selects).toBe(2);
    expect(shifted).toBe(0);
    expect(log.update).toBeNull();

    // Unchanged under the locks → written, with the locked values in the CAS.
    const { conn: conn2, log: log2 } = fakeConn({ kids: [before] });
    await shiftCallFollowUpsForParentMove({ conn: conn2, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05' });
    expect(log2.wheres).toContainEqual({ technician_id: 't1', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60 });
    expect(log2.update).toMatchObject({ route_order: null });
  });

  test('occupancyHeld consumes the caller\'s locked plan (no pre-lock read of its own) and requires it; a child that differs from the plan under the locks is skipped', async () => {
    await expect(shiftCallFollowUpsForParentMove({ conn: fakeConn().conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05', occupancyHeld: true }))
      .rejects.toThrow(/requires the plan/);
    const planned = { id: 'kid-1', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19', window_start: null, window_end: null, estimated_duration_minutes: null };
    // Locked re-read: the child moved to a different destination since the plan → skipped.
    let selects = 0;
    const { conn, log } = fakeConn({ kids: [{ ...planned, new_day: '2026-07-20' }] });
    const counting = (table) => { const c = conn(table); const sel = c.select; c.select = () => { selects += 1; return sel(); }; return c; };
    counting.raw = conn.raw; counting.fn = conn.fn; counting.transaction = (cb) => cb(counting);
    const report = {};
    const shifted = await shiftCallFollowUpsForParentMove({ conn: counting, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05', occupancyHeld: true, plan: [planned], report });
    expect(selects).toBe(1);
    expect(occupancy.acquireOccupancyLocks).not.toHaveBeenCalled();
    expect(shifted).toBe(0);
    expect(log.update).toBeNull();
    // Plan drift is reported like a booked slot (warning + durable card), never silent.
    expect(report.skipped).toEqual([{ id: 'kid-1', day: '2026-07-16', newDay: '2026-07-19', reason: 'changed' }]);
  });

  test('a booked-slot skip with NO report rings the durable schedule_conflict card itself', async () => {
    const { notifyAdmin } = require('../services/notification-service');
    notifyAdmin.mockClear();
    const kids = [{ id: 'kid-1', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60 }];
    const { conn } = fakeConn({ kids });
    occupancy.findConflictingVisits.mockResolvedValueOnce([{ id: 'other' }]);
    const shifted = await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05' });
    expect(shifted).toBe(0);
    expect(notifyAdmin).toHaveBeenCalledWith('schedule_conflict', expect.stringContaining('kept its date'), expect.stringContaining('(2026-07-16 → 2026-07-19 — slot booked)'), expect.objectContaining({
      // Opens the follow-up that kept its date, on that day.
      link: '/admin/dispatch?tab=schedule&date=2026-07-16&appointment=kid-1',
      metadata: expect.objectContaining({ parentServiceId: 'svc-parent' }),
    }));
  });

  // GATE_TECH_SHIFT_HOURS (D4): an automatic move passes shiftLive; the office's own move does not.
  test('shiftLive: a child the change of day takes out of its technician\'s shift keeps its date, reason "shift"; without the option the shift is not read', async () => {
    const eligibility = require('../services/technician-eligibility');
    const { notifyAdmin } = require('../services/notification-service');
    const kid = { id: 'kid-1', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60 };
    const lost = jest.spyOn(eligibility, 'shiftLostByDayChange');
    const run = (answer, options = { shiftLive: true }) => {
      lost.mockReset().mockResolvedValue(answer);
      const { conn } = fakeConn({ kids: [kid] });
      const report = {};
      return shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05', report, ...options })
        .then((shifted) => ({ shifted, report }));
    };
    try {
      notifyAdmin.mockClear();
      const kept = await run({ startMin: 600, endMin: 1200 });
      expect(kept).toEqual({ shifted: 0, report: { skipped: [{ id: 'kid-1', day: '2026-07-16', newDay: '2026-07-19', reason: 'shift' }] } });
      // The rule is asked of the child's own row and technician, from its day to its new day.
      expect(lost.mock.calls.map((call) => call.slice(1))).toEqual([['t1', kid, '2026-07-16', '2026-07-19']]);
      expect(occupancy.findConflictingVisits).not.toHaveBeenCalled();
      expect(notifyAdmin).toHaveBeenCalledWith('schedule_conflict', expect.stringContaining('kept its date'), expect.stringContaining("(2026-07-16 → 2026-07-19 — outside the technician's shift)"), expect.objectContaining({
        link: '/admin/dispatch?tab=schedule&date=2026-07-16&appointment=kid-1',
      }));
      // The shift holds it on the new day, or did not hold it where it was: it moves.
      expect((await run(null)).shifted).toBe(1);
      expect((await run({ startMin: 600, endMin: 1200 }, {})).shifted).toBe(1);
      expect(lost).not.toHaveBeenCalled();
    } finally {
      lost.mockRestore();
    }
  });

  test('a night tool\'s move leaves a child in an hour the office gave two customers, both its days locked; the office\'s own move takes it along', async () => {
    const shares = jest.spyOn(require('../services/auto-dispatch/eligibility'), 'sharesOfficeMadeHour').mockResolvedValue(true);
    const kid = { id: 'kid-1', customer_id: 'c1', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60 };
    const run = async (options) => {
      const report = {};
      const shifted = await shiftCallFollowUpsForParentMove({ conn: fakeConn({ kids: [kid] }).conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05', report, ...options });
      return { shifted, skipped: report.skipped };
    };
    try {
      expect(await run({ holdOfficeHour: true })).toEqual({ shifted: 0, skipped: [{ id: 'kid-1', day: '2026-07-16', newDay: '2026-07-19', reason: 'office_hour' }] });
      expect(shares.mock.calls[0][1]).toMatchObject({ id: 'kid-1', customer_id: 'c1', scheduled_date: '2026-07-16', window_start: '09:00:00', technician_id: 't1' });
      expect(occupancy.acquireOccupancyLocks.mock.calls[0][1]).toEqual(['2026-07-16', '2026-07-19']);
      expect((await run({})).shifted).toBe(1);
      shares.mockResolvedValue(false);
      expect((await run({ holdOfficeHour: true })).shifted).toBe(1);
    } finally {
      shares.mockRestore();
    }
  });

  test('the card links a follow-up proven to still sit on its day, never a "changed" entry that sorts first', async () => {
    const { notifyAdmin } = require('../services/notification-service');
    notifyAdmin.mockClear();
    const a = { id: 'kid-a', technician_id: 't1', day: '2026-07-10', new_day: '2026-07-13', window_start: null, window_end: null, estimated_duration_minutes: null };
    const b = { id: 'kid-b', technician_id: 't1', day: '2026-07-16', new_day: '2026-07-19', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60 };
    // kid-a drifted under the lock (earlier planned day, unproven); kid-b lost its slot to a clash (kept in place).
    const { conn } = fakeConn({ kids: [{ ...a, new_day: '2026-07-14' }, b] });
    occupancy.findConflictingVisits.mockResolvedValueOnce([{ id: 'other' }]);
    await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05', occupancyHeld: true, plan: [a, b] });
    expect(notifyAdmin).toHaveBeenCalledWith('schedule_conflict', expect.stringContaining('kept its date'), expect.any(String),
      expect.objectContaining({ link: '/admin/dispatch?tab=schedule&date=2026-07-16&appointment=kid-b' }));

    // Only unproven entries: the plain schedule view.
    notifyAdmin.mockClear();
    const { conn: conn2 } = fakeConn({ kids: [{ ...a, new_day: '2026-07-14' }] });
    await shiftCallFollowUpsForParentMove({ conn: conn2, parentServiceId: 'svc-parent', fromDate: '2026-07-02', toDate: '2026-07-05', occupancyHeld: true, plan: [a] });
    expect(notifyAdmin).toHaveBeenCalledWith('schedule_conflict', expect.any(String), expect.any(String),
      expect.objectContaining({ link: '/admin/dispatch?tab=schedule' }));
  });

  test('pg date hydration (JS Date at LOCAL midnight) recovers the calendar date', async () => {
    const { conn, log } = fakeConn();
    // new Date(y, m, d) is local midnight — exactly how pg hydrates a `date`
    // column; toISOString here would roll back a day in any UTC- timezone.
    await shiftCallFollowUpsForParentMove({
      conn,
      parentServiceId: 'svc-parent',
      fromDate: new Date(2026, 6, 2),
      toDate: '2026-07-09T00:00:00.000Z',
    });
    expect(log.raws.some((r) => Array.isArray(r.bindings) && r.bindings[0] === '2026-07-09' && r.bindings[1] === '2026-07-02')).toBe(true);
  });

  test('no-ops (0, no query) when the date did not change', async () => {
    const { conn, log } = fakeConn();
    const shifted = await shiftCallFollowUpsForParentMove({
      conn,
      parentServiceId: 'svc-parent',
      fromDate: new Date(2026, 6, 2),
      toDate: '2026-07-02',
    });
    expect(shifted).toBe(0);
    expect(log.table).toBeNull();
  });

  test('no-ops on missing parent id or unparseable dates', async () => {
    const { conn, log } = fakeConn();
    expect(await shiftCallFollowUpsForParentMove({ conn, parentServiceId: null, fromDate: '2026-07-02', toDate: '2026-07-05' })).toBe(0);
    expect(await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-p', fromDate: 'not-a-date', toDate: '2026-07-05' })).toBe(0);
    expect(await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-p', fromDate: '2026-07-02', toDate: null })).toBe(0);
    expect(await shiftCallFollowUpsForParentMove({ conn, parentServiceId: 'svc-p', fromDate: new Date('invalid'), toDate: '2026-07-05' })).toBe(0);
    expect(log.table).toBeNull();
  });
});

describe('cancelCallFollowUpsForParentCancel (shared parent-cancel child cascade)', () => {
  // Chain-recording fake knex conn: the child SELECT resolves to the canned
  // rows; transaction() hands each callback a trx whose update payloads are
  // captured for assertion.
  function fakeConn({ children = [] } = {}) {
    const log = { table: null, selectWhere: null, updates: [], trxCount: 0 };
    const conn = (table) => {
      log.table = table;
      const chain = {
        where: (arg) => { log.selectWhere = arg; return chain; },
        whereRaw: (sql, bindings) => { log.selectWhereRaw = { sql, bindings }; return chain; },
        select: () => Promise.resolve(children),
      };
      return chain;
    };
    conn.transaction = async (fn) => {
      log.trxCount += 1;
      const trx = (table) => {
        let whereArg = null;
        const chain = {
          where: (arg) => { whereArg = arg; return chain; },
          update: (payload) => { log.updates.push({ table, where: whereArg, payload }); return Promise.resolve(1); },
        };
        return chain;
      };
      return fn(trx);
    };
    return { conn, log };
  }

  beforeEach(() => {
    transitionJobStatus.mockClear();
    transitionJobStatus.mockResolvedValue(undefined);
  });

  test('cancels each pending, never-confirmed child through transitionJobStatus + tracking columns', async () => {
    const { conn, log } = fakeConn({ children: [{ id: 'child-1', status: 'pending' }, { id: 'child-2', status: 'confirmed' }] });
    const cancelled = await cancelCallFollowUpsForParentCancel({ conn, parentServiceId: 'svc-parent' });
    expect(cancelled).toBe(2);
    // Cancel filter: the AI-call child while pending and never customer-
    // confirmed; the package child pending or confirmed EVEN after the
    // customer confirmed it — a $0 included visit 2 must not outlive its
    // cancelled package (codex #5896 r1 P1).
    expect(log.selectWhere).toEqual({ parent_service_id: 'svc-parent' });
    expect(log.selectWhereRaw).toEqual({
      sql: "((source_action = ? AND status = 'pending' AND customer_confirmed = false) OR (source_action = ? AND status IN ('pending', 'confirmed', 'rescheduled')))",
      bindings: ['ai_call_pipeline_followup', 'package_followup_auto'],
    });
    expect(transitionJobStatus).toHaveBeenCalledTimes(2);
    // Each flip starts from the child's OWN status (a confirmed package child is not 'pending').
    expect(transitionJobStatus.mock.calls[1][0]).toMatchObject({ jobId: 'child-2', fromStatus: 'confirmed', toStatus: 'cancelled' });
    expect(transitionJobStatus.mock.calls[0][0]).toMatchObject({
      jobId: 'child-1',
      fromStatus: 'pending',
      toStatus: 'cancelled',
      transitionedBy: null,
      notes: 'Cancelled with parent call booking svc-parent',
    });
    // Tracking columns land on the same per-child trx.
    expect(log.updates).toHaveLength(2);
    expect(log.updates[0].where).toEqual({ id: 'child-1' });
    // The acting staff row rides into each child's transition (history + the child's tech cancel card).
    transitionJobStatus.mockClear();
    const withActor = fakeConn({ children: [{ id: 'child-3' }] });
    await cancelCallFollowUpsForParentCancel({ conn: withActor.conn, parentServiceId: 'svc-parent', actorId: 'staff-1' });
    expect(transitionJobStatus.mock.calls[0][0]).toMatchObject({ jobId: 'child-3', transitionedBy: 'staff-1' });
    expect(log.updates[0].payload).toMatchObject({
      track_state: 'cancelled',
      cancellation_reason: 'parent_call_booking_cancelled',
    });
  });

  test('best-effort per child: one failed flip does not stop the rest', async () => {
    const { conn } = fakeConn({ children: [{ id: 'child-1' }, { id: 'child-2' }] });
    transitionJobStatus
      .mockRejectedValueOnce(new Error('racing transition'))
      .mockResolvedValueOnce(undefined);
    const cancelled = await cancelCallFollowUpsForParentCancel({ conn, parentServiceId: 'svc-parent' });
    expect(cancelled).toBe(1);
    expect(transitionJobStatus).toHaveBeenCalledTimes(2);
  });

  test('no children → 0, no transactions; missing parent id → 0, no query', async () => {
    const empty = fakeConn({ children: [] });
    expect(await cancelCallFollowUpsForParentCancel({ conn: empty.conn, parentServiceId: 'svc-parent' })).toBe(0);
    expect(empty.log.trxCount).toBe(0);

    const untouched = fakeConn();
    expect(await cancelCallFollowUpsForParentCancel({ conn: untouched.conn, parentServiceId: null })).toBe(0);
    expect(untouched.log.table).toBeNull();
  });

  test('packageOnly (skipped / no-show parent) narrows the cascade to package children', async () => {
    const { conn, log } = fakeConn({ children: [{ id: 'child-pkg', status: 'confirmed' }] });
    expect(await cancelCallFollowUpsForParentCancel({ conn, parentServiceId: 'svc-parent', packageOnly: true })).toBe(1);
    expect(log.selectWhere).toEqual({ source_action: 'package_followup_auto' });
  });
});

describe('callFollowUpBillingShape (visit-2 billing rides the package price)', () => {
  test('a priced package books the child as a $0 included visit', () => {
    expect(callFollowUpBillingShape(350)).toEqual({
      estimated_price: 0,
      followup_included: true,
      create_invoice_on_complete: false,
    });
  });

  test('an unpriced booking leaves the child billable-neutral — never a free included visit', () => {
    expect(callFollowUpBillingShape(null)).toEqual({
      estimated_price: null,
      followup_included: false,
      create_invoice_on_complete: false,
    });
    expect(callFollowUpBillingShape(undefined)).toEqual({
      estimated_price: null,
      followup_included: false,
      create_invoice_on_complete: false,
    });
  });
});

describe('callBookingDateOnly (pg date hydration)', () => {
  test('recovers the calendar date from a pg-hydrated local-midnight Date', () => {
    expect(callBookingDateOnly(new Date(2026, 6, 2))).toBe('2026-07-02');
  });

  test('passes through date strings and rejects garbage', () => {
    expect(callBookingDateOnly('2026-07-09T00:00:00.000Z')).toBe('2026-07-09');
    expect(callBookingDateOnly('2026-07-09')).toBe('2026-07-09');
    expect(callBookingDateOnly('not-a-date')).toBeNull();
    expect(callBookingDateOnly(null)).toBeNull();
    expect(callBookingDateOnly(new Date('invalid'))).toBeNull();
  });
});

describe('loadBookableCallServices (catalog order feeds the prompt hash)', () => {
  test('orders by stable catalog fields so identical catalogs stamp one prompt version', async () => {
    const orderBys = [];
    const chain = {
      where: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      orderBy: jest.fn((col, dir) => { orderBys.push([col, dir]); return chain; }),
      select: jest.fn().mockResolvedValue([{ name: 'A' }]),
    };
    const conn = jest.fn(() => chain);
    const rows = await loadBookableCallServices(conn);
    expect(rows).toEqual([{ name: 'A' }]);
    expect(orderBys).toEqual([['name', 'asc'], ['id', 'asc']]);
  });

  test('a retired-for-sale row never reaches the call pipelines, even with booking_enabled re-selected (codex r22 on #4786)', async () => {
    const chain = {
      where: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue([]),
    };
    await loadBookableCallServices(jest.fn(() => chain));
    expect(chain.where).toHaveBeenCalledWith({ is_active: true, booking_enabled: true });
    expect(chain.whereNotIn).toHaveBeenCalledWith('service_key', expect.arrayContaining(['tree_shrub_quarterly']));
  });

  test('excludes blank-price rows with booking_enabled=false while retaining general_appointment', async () => {
    const catalog = [
      { id: '1', service_key: 'general_appointment', name: 'Waves Pest Control Appointment', is_active: true, booking_enabled: true },
      { id: '2', service_key: 'wildlife_trapping', name: 'Wildlife Trapping', is_active: true, booking_enabled: false },
      { id: '3', service_key: 'tick_control', name: 'Tick Control', is_active: true, booking_enabled: false },
      { id: '4', service_key: 'mud_dauber_removal', name: 'Mud Dauber Removal', is_active: true, booking_enabled: false },
    ];
    let rows = [...catalog];
    const chain = {
      where: jest.fn((cond) => {
        rows = rows.filter((r) => Object.entries(cond).every(([k, v]) => r[k] === v));
        return chain;
      }),
      whereNotIn: jest.fn((col, vals) => {
        rows = rows.filter((r) => !vals.includes(r[col]));
        return chain;
      }),
      orderBy: jest.fn().mockReturnThis(),
      select: jest.fn(async () => rows),
    };
    const result = await loadBookableCallServices(jest.fn(() => chain));
    expect(result.map((r) => r.service_key)).toEqual(['general_appointment']);
  });
});

describe('plan-covered pest one-time rows → free Pest Control Re-Service (owner 2026-11-02, call 534ea913)', () => {
  const ROACH_ROW = { id: 'svc-roach-ot', service_key: 'cockroach_control', name: 'Cockroach Treatment Service', short_name: 'Cockroach', billing_type: 'one_time', pricing_type: 'fixed', base_price: '350.00', default_duration_minutes: 60, requires_follow_up: true, follow_up_interval_days: 14 };
  const ONE_TIME_ROW = { id: 'svc-ot-pest', service_key: 'one_time_pest_control', name: 'One-Time Pest Control Service', short_name: 'One-Time Pest', billing_type: 'one_time', pricing_type: 'fixed', base_price: '199.00', default_duration_minutes: 60 };
  const RODENT_INSPECTION = CATALOG.find((s) => s.service_key === 'rodent_inspection');
  const PLAN_ROW = CATALOG.find((s) => s.service_key === 'pest_general_quarterly');
  const SERVICES = [ROACH_ROW, ONE_TIME_ROW, RODENT_INSPECTION, PLAN_ROW];
  const RE_SERVICES = [
    { id: 'svc-pest-re', service_key: 'pest_re_service', name: 'Pest Control Re-Service', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 60 },
    { id: 'svc-lawn-re', service_key: 'lawn_re_service', name: 'Lawn Care Re-Service', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 60 },
  ];
  const resolve = (extracted, reServiceLanes, extra = {}) => resolveCallBookingCatalogService({
    extracted, services: SERVICES, reServices: RE_SERVICES, reServiceLanes, coarseServiceLabel: 'General Pest Control', ...extra,
  })?.service_key;

  const INCIDENT = {
    specific_service_name: 'Cockroach Treatment Service',
    matched_service: 'Cockroach Treatment Service',
    requested_service: 'Cockroach reservice',
    pain_points: 'live cockroaches in the house',
  };

  test('incident shape: Cockroach Treatment pick + "Cockroach reservice" + live pest lane → re-service', () => {
    expect(resolve(INCIDENT, ['pest'])).toBe('pest_re_service');
  });

  test('same call with no live pest lane books the paid cockroach row', () => {
    expect(resolve(INCIDENT, [])).toBe('cockroach_control');
    expect(resolve(INCIDENT, undefined)).toBe('cockroach_control');
    expect(resolve(INCIDENT, ['lawn'])).toBe('cockroach_control');
  });

  // codex #7480 r1: keyword-only roach wording has no pick to pin the lane,
  // so a lawn-only customer must not get a free lawn callback for roaches.
  test('keyword-only roach re-treatment from a lawn-only customer books the paid cockroach row', () => {
    const roachOnly = { requested_service: 'roach re-treatment' };
    expect(resolve(roachOnly, ['lawn'], { coarseServiceLabel: null })).toBe('cockroach_control');
    expect(resolve(roachOnly, ['lawn'], { coarseServiceLabel: 'Waves Appointment' })).toBe('cockroach_control');
    expect(resolve(roachOnly, ['lawn'], { coarseServiceLabel: 'Lawn Care' })).toBe('cockroach_control');
    expect(resolve(roachOnly, ['pest', 'lawn'], { coarseServiceLabel: null })).toBe('pest_re_service');
  });

  test('a lawn plan pick with roach re-service wording keeps the keyword block', () => {
    const lawnPlan = { id: 'svc-lawn-plan', service_key: 'lawn_care_monthly', name: 'Monthly Lawn Care Service', short_name: 'Lawn Care', category: 'lawn_care', billing_type: 'recurring', pricing_type: 'variable', base_price: null, default_duration_minutes: 45 };
    const r = resolveCallBookingCatalogService({
      extracted: { specific_service_name: lawnPlan.name, requested_service: 'roach re-service' },
      services: [...SERVICES, lawnPlan], reServices: RE_SERVICES, reServiceLanes: ['pest', 'lawn'], coarseServiceLabel: null,
    });
    expect(r?.service_key).toBe('lawn_care_monthly');
  });

  test('a lane-incompatible coarse label keeps the paid pick', () => {
    expect(resolve(INCIDENT, ['pest'], { coarseServiceLabel: 'Mosquito Control' })).toBe('cockroach_control');
  });

  test('keyword-only roach wording + affirmative re-service + pest lane → re-service', () => {
    expect(resolve({ requested_service: 'roach re-treatment', pain_points: 'roaches in the kitchen' }, ['pest'])).toBe('pest_re_service');
  });

  test('keyword-only roach wording with a NEGATED re-service stays the paid cockroach row', () => {
    expect(resolve({ requested_service: 'roaches in the kitchen', call_summary: 'this is not a re-service, it is a new problem' }, ['pest'])).toBe('cockroach_control');
  });

  test('historical re-service mention does not convert a roach booking', () => {
    expect(resolve({ requested_service: 'roaches in the kitchen', call_summary: 'last month the re-service worked great, now new roaches' }, ['pest'])).toBe('cockroach_control');
  });

  test('One-Time Pest Control pick + re-service + pest lane → re-service; lawn-only lane keeps the pick', () => {
    const extracted = { specific_service_name: 'One-Time Pest Control Service', requested_service: 'pest control re-service' };
    expect(resolve(extracted, ['pest'])).toBe('pest_re_service');
    expect(resolve(extracted, ['lawn'])).toBe('one_time_pest_control');
    expect(resolve(extracted, [])).toBe('one_time_pest_control');
  });

  test('a covered pick without re-service intent is untouched', () => {
    expect(resolve({ specific_service_name: 'Cockroach Treatment Service', requested_service: 'cockroach treatment' }, ['pest'])).toBe('cockroach_control');
  });

  test('rodent inspection re-visit stays the paid inspection (unchanged)', () => {
    expect(resolve({ requested_service: 'rodent inspection re-visit' }, ['pest'], { transcription: 'the rats are back, we need the rodent inspection re-visit', coarseServiceLabel: 'Rodent Control' })).toBe('rodent_inspection');
    expect(resolve({ specific_service_name: 'Rodent Inspection Service', requested_service: 'rodent re-visit' }, ['pest'])).toBe('rodent_inspection');
  });

  test('roach plus rodent wording keeps suppressing the override (rodent stays paid)', () => {
    expect(resolve({ requested_service: 'roach re-treatment', pain_points: 'roaches and rats, need a rodent inspection' }, ['pest'])).toBe('cockroach_control');
  });

  test('german roach stays a paid cleanout even for a plan customer', () => {
    expect(resolve({ specific_service_name: 'Cockroach Treatment Service', requested_service: 'german roach re-service' }, ['pest'])).toBe('cockroach_control');
    expect(resolve({ requested_service: 'german roach re-treatment' }, ['pest'])).toBe('cockroach_control');
    // codex #7480 r2: separators and modifiers between the words still read as German roach.
    for (const words of ['German-roach re-service', 'German, roaches - re-service please', 'German type roaches, need a re-service', 'roaches again, the German kind, re-service', 'the roaches we keep finding throughout our kitchen are the German kind and need a re-service']) {
      expect(resolve({ requested_service: words }, ['pest'])).toBe('cockroach_control');
      expect(resolve({ specific_service_name: 'Cockroach Treatment Service', requested_service: words }, ['pest'])).toBe('cockroach_control');
    }
    // codex #7480 r4: a contrastive or negated German mention on a call that
    // resolved to the roach row keeps it paid (the negation strip no longer
    // runs for this check).
    for (const words of ['not bugs just German roaches, need a re-service', 'no German roaches, I think, but need a re-service', 'Blattella germanica roaches need a re-service', 'B. germanica in the kitchen, roach re-service', 'croton bugs, the little roaches, need a re-service']) {
      expect(resolve({ specific_service_name: 'Cockroach Treatment Service', requested_service: words }, ['pest'])).toBe('cockroach_control');
    }
  });

  test('dual-lane customer (pest + lawn) on a roach pick: the pick pins the pest lane', () => {
    expect(resolve(INCIDENT, ['pest', 'lawn'])).toBe('pest_re_service');
  });

  test('the recurring plan pick still converts as before', () => {
    expect(resolve({ specific_service_name: 'General Pest Control (Quarterly)', requested_service: 'pest control re-service' }, ['pest'])).toBe('pest_re_service');
  });
});

describe('existing-customer lawn/pest callback & structured V2 re-service intent (owner 2026-11-27)', () => {
  const LAWN_6WEEK = { id: 'svc-lawn-6wk', service_key: 'lawn_care_6week', name: 'Every 6 Weeks Lawn Care Service', short_name: 'Lawn Care', category: 'lawn_care', billing_type: 'recurring', pricing_type: 'variable', base_price: null, default_duration_minutes: 60, requires_follow_up: false, follow_up_interval_days: null };
  const LAWN_ONE_TIME = { id: 'svc-lawn-ot', service_key: 'lawn_care_one_time', name: 'One-Time Lawn Care Service', short_name: 'Lawn Care', category: 'lawn_care', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 60, requires_follow_up: false, follow_up_interval_days: null };
  const LAWN_PLUGGING = { id: 'svc-plugging', service_key: 'plugging', name: 'Lawn Plugging Service', short_name: 'Plugging', category: 'lawn_care', billing_type: 'one_time', pricing_type: 'variable', base_price: '2443.00', default_duration_minutes: 60, requires_follow_up: false, follow_up_interval_days: null };
  const PEST_QUARTERLY = { ...CATALOG.find((s) => s.service_key === 'pest_general_quarterly'), category: 'pest_control' };
  const ROACH_ROW = { ...CATALOG.find((s) => s.service_key === 'cockroach_control'), category: 'pest_control' };
  const GENERIC_APPT = { id: 'svc-generic', service_key: 'general_appointment', name: 'Waves Pest Control Appointment Service', short_name: 'Appointment', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 60 };
  const SERVICES = [LAWN_6WEEK, LAWN_ONE_TIME, LAWN_PLUGGING, PEST_QUARTERLY, ROACH_ROW, GENERIC_APPT];
  const RE_SERVICES = [
    { id: 'svc-pest-re', service_key: 'pest_re_service', name: 'Pest Control Re-Service', category: 'pest_control', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 30 },
    { id: 'svc-lawn-re', service_key: 'lawn_re_service', name: 'Lawn Care Re-Service', category: 'lawn_care', billing_type: 'one_time', pricing_type: 'variable', base_price: null, default_duration_minutes: 30 },
  ];

  const LAWN_FOLLOWUP_EXTRACTED = {
    matched_service: 'Lawn Care',
    requested_service: 'lawn_care',
    specific_service_name: null,
    quoted_price: null,
    pain_points: 'Turf shows poor color and thin growth; needs fungicide application and irrigation check',
    call_summary: 'Existing lawn customer called for an update after today\'s fertilizer, weed, and lawn pest visit. Technician recommended a follow-up fungicide application and irrigation check on Monday at 11:00 AM.',
    follow_up_visit_mentioned: true,
    follow_up_date_time: '2026-11-30T11:00',
  };
  const LAWN_FOLLOWUP_V2 = {
    call_nature: 'existing_customer_service',
    customer_history: { status: 'current_active' },
    service_request: {
      primary_service_category: 'lawn_care',
      secondary_categories: [],
      service_intent: 'follow_up_existing_service',
      specific_service_name: null,
      quoted_price_usd: null,
      prices: [],
    },
    scheduling: {
      status: 'confirmed',
      confirmed_start_at: '2026-11-30T11:00:00-05:00',
      follow_up_mentioned: true,
      follow_up_start_at: '2026-11-30T11:00:00-05:00',
    },
    meta: {
      call_summary: 'Existing customer discussed lawn condition after today\'s fertilizer, weed, and lawn-pest visit. Staff booked Monday at 11 a.m. to check irrigation and apply fungicide.',
    },
  };

  test('synthetic lawn follow-up shape: existing lawn plan customer fungicide/irrigation follow-up books Lawn Care Re-Service', () => {
    expect(hasCallReServiceIntent(LAWN_FOLLOWUP_EXTRACTED, LAWN_FOLLOWUP_V2)).toBe(true);
    const row = resolveCallBookingCatalogService({
      extracted: LAWN_FOLLOWUP_EXTRACTED,
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Lawn Care',
      v2Extraction: LAWN_FOLLOWUP_V2,
    });
    expect(row?.service_key).toBe('lawn_re_service');
    // Dual-lane (pest + lawn) customer still resolves to lawn even when the summary mentions "lawn-pest".
    const dual = resolveCallBookingCatalogService({
      extracted: LAWN_FOLLOWUP_EXTRACTED,
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest', 'lawn'],
      coarseServiceLabel: 'Lawn Care',
      v2Extraction: LAWN_FOLLOWUP_V2,
    });
    expect(dual?.service_key).toBe('lawn_re_service');
  });

  test('ineligible or pest-only customer never gets a free lawn re-service on the follow-up shape', () => {
    for (const lanes of [[], ['pest']]) {
      const row = resolveCallBookingCatalogService({
        extracted: LAWN_FOLLOWUP_EXTRACTED,
        services: SERVICES,
        reServices: RE_SERVICES,
        reServiceLanes: lanes,
        coarseServiceLabel: 'Lawn Care',
        v2Extraction: LAWN_FOLLOWUP_V2,
      });
      expect(row?.service_key).toBe('lawn_care_6week');
    }
  });

  test('One-Time Lawn Care pick converts to Lawn Care Re-Service for an eligible lawn plan customer only when unpriced; quoted or specialty lawn work stays paid', () => {
    const oneTime = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'One-Time Lawn Care Service', requested_service: 'lawn re-service for chinch bugs' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Lawn Care',
    });
    expect(oneTime?.service_key).toBe('lawn_re_service');
    const oneTimeStructured = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'One-Time Lawn Care Service', requested_service: 'lawn_care' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Lawn Care',
      v2Extraction: LAWN_FOLLOWUP_V2,
    });
    expect(oneTimeStructured?.service_key).toBe('lawn_re_service');
    // Explicit callback wording with an agreed/quoted price keeps One-Time Lawn Care paid (never converts to $0 callback).
    const quotedExplicit = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'One-Time Lawn Care Service', quoted_price: 150, call_summary: 'Booked a $150 callback treatment for the lawn.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Lawn Care',
    });
    expect(quotedExplicit?.service_key).toBe('lawn_care_one_time');
    const quotedV2Explicit = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'One-Time Lawn Care Service', call_summary: 'Booked a callback treatment for the lawn.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Lawn Care',
      v2Extraction: { ...LAWN_FOLLOWUP_V2, service_request: { ...LAWN_FOLLOWUP_V2.service_request, quoted_price_usd: 150 } },
    });
    expect(quotedV2Explicit?.service_key).toBe('lawn_care_one_time');
    // Quoted roach keyword match with generic pick also stays paid cockroach_control even with callback wording.
    const quotedRoachKeyword = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', quoted_price: 250, call_summary: 'Booked a $250 callback treatment for roaches.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    });
    expect(quotedRoachKeyword?.service_key).toBe('cockroach_control');
    // Generic appointment pick with an agreed one-time price and "lawn callback treatment" stays paid (never converts to $0 lawn_re_service).
    const quotedGenericLawnCallback = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', quoted_price: 150, call_summary: 'Booked a $150 lawn callback treatment.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Waves Appointment',
    });
    expect(quotedGenericLawnCallback?.service_key).toBe('general_appointment');
    // Non-plan customer keeps One-Time Lawn Care Service.
    const nonPlan = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'One-Time Lawn Care Service', requested_service: 'lawn re-service' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: [],
      coarseServiceLabel: 'Lawn Care',
      v2Extraction: LAWN_FOLLOWUP_V2,
    });
    expect(nonPlan?.service_key).toBe('lawn_care_one_time');
    // Specialty lawn work (plugging) is never replaced by a free re-service.
    const specialty = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Lawn Plugging Service', requested_service: 'lawn plugging' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Lawn Care',
      v2Extraction: LAWN_FOLLOWUP_V2,
    });
    expect(specialty?.service_key).toBe('plugging');
  });

  test('complaint_or_callback V2 intent and "callback treatment" wording book Pest Control Re-Service for pest plan customers', () => {
    const v2PestCallback = {
      call_nature: 'existing_customer_service',
      customer_history: { status: 'current_active' },
      service_request: { primary_service_category: 'pest_general', secondary_categories: [], service_intent: 'complaint_or_callback', specific_service_name: null, quoted_price_usd: null },
      meta: { call_summary: 'Existing customer reported ants in the kitchen after a recent exterior spray.' },
    };
    expect(hasCallReServiceIntent({ matched_service: 'General Pest Control', call_summary: 'Ants around kitchen cabinet' }, v2PestCallback)).toBe(true);
    const pest = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', matched_service: 'General Pest Control', call_summary: 'Ants around kitchen cabinet' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
      v2Extraction: v2PestCallback,
    });
    expect(pest?.service_key).toBe('pest_re_service');
    // Explicit "callback treatment" wording works even without V2; bare phone "callback" does not.
    expect(hasCallReServiceIntent({ call_summary: 'Booked an interior callback treatment for Saturday.' })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'Customer requested a callback from billing.' })).toBe(false);
  });

  test('existing_customer_scheduling + follow_up_existing_service (missed-visit make-up / regular scheduling) does NOT trigger structured re-service', () => {
    const makeupV2 = {
      call_nature: 'existing_customer_scheduling',
      customer_history: { status: 'current_active' },
      service_request: { primary_service_category: 'pest_general', secondary_categories: [], service_intent: 'follow_up_existing_service', specific_service_name: 'Waves Pest Control Appointment Service' },
      meta: { call_summary: 'Existing customer asked whether the property had been sprayed and arranged Tuesday at 5.' },
    };
    expect(hasCallReServiceIntent({ matched_service: 'General Pest Control', call_summary: 'Arranged Tuesday at 5.' }, makeupV2)).toBe(false);
  });

  test('agreed one-time visit price keeps structured re-service off, while plan rates and non-total price entries never become a visit charge', () => {
    expect(hasCallReServiceIntent({ ...LAWN_FOLLOWUP_EXTRACTED, quoted_price: 120 }, LAWN_FOLLOWUP_V2)).toBe(false);
    expect(hasCallReServiceIntent(LAWN_FOLLOWUP_EXTRACTED, {
      ...LAWN_FOLLOWUP_V2, service_request: { ...LAWN_FOLLOWUP_V2.service_request, quoted_price_usd: 95 },
    })).toBe(false);
    // Unaccepted / reference plan price does NOT suppress.
    expect(hasCallReServiceIntent(LAWN_FOLLOWUP_EXTRACTED, {
      ...LAWN_FOLLOWUP_V2, service_request: { ...LAWN_FOLLOWUP_V2.service_request, price: { amount_usd: 65, unit: 'per_application', caller_response: 'not_at_issue', accepted: null } },
    })).toBe(true);
    // Accepted recurring plan rate (per_quarter) — even when echoed into quoted_price_usd / quoted_price AND paired with
    // a declined one-time offer at the same dollar amount — does NOT block a covered callback and is NOT billed by resolveCallBookingPrice.
    const roachWithPlanRateV2 = {
      call_nature: 'existing_customer_service',
      customer_history: { status: 'current_active' },
      service_request: {
        primary_service_category: 'pest_general',
        secondary_categories: [],
        service_intent: 'complaint_or_callback',
        specific_service_name: null,
        quoted_price_usd: 110,
        price: { amount_usd: 110, unit: 'per_quarter', caller_response: 'accepted', accepted: true },
        prices: [
          { amount_usd: 110, unit: 'per_quarter', caller_response: 'accepted', accepted: true },
          { amount_usd: 110, unit: 'one_time', caller_response: 'declined', accepted: false },
        ],
      },
    };
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Cockroach Treatment Service', quoted_price: 110, pain_points: 'American roaches on back patio' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
      v2Extraction: roachWithPlanRateV2,
    })?.service_key).toBe('pest_re_service');
    expect(resolveCallBookingPrice({
      quotedPrice: 110,
      catalogRow: LAWN_ONE_TIME,
      v2Extraction: roachWithPlanRateV2,
    })).toEqual({ price: null, source: null });
    // Accepted per_application price on a one-time job is preserved (matches commercial booking guard).
    const perApplicationV2 = {
      ...LAWN_FOLLOWUP_V2,
      service_request: {
        ...LAWN_FOLLOWUP_V2.service_request,
        quoted_price_usd: 150,
        price_accepted_by_caller: true,
        price_is_final: true,
        price: { amount_usd: 150, unit: 'per_application', caller_response: 'accepted', accepted: true },
      },
    };
    expect(resolveCallBookingPrice({
      quotedPrice: 150,
      catalogRow: LAWN_ONE_TIME,
      v2Extraction: perApplicationV2,
    })).toEqual({ price: 150, source: 'transcript' });
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'One-Time Lawn Care Service', quoted_price: 150, call_summary: 'Booked a $150 callback treatment.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Lawn Care',
      v2Extraction: perApplicationV2,
    })?.service_key).toBe('lawn_care_one_time');
    // Accepted per_application price tied to a WaveGuard tier or annual prepay is a plan rate, not a one-time visit charge.
    const tierPerAppV2 = {
      ...LAWN_FOLLOWUP_V2,
      service_request: {
        ...LAWN_FOLLOWUP_V2.service_request,
        quoted_price_usd: 95,
        price: { amount_usd: 95, unit: 'per_application', tier_mentioned: 'gold', caller_response: 'accepted', accepted: true },
      },
    };
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'One-Time Lawn Care Service', quoted_price: 95, call_summary: 'Booked a callback treatment for the lawn.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Lawn Care',
      v2Extraction: tierPerAppV2,
    })?.service_key).toBe('lawn_re_service');
    expect(resolveCallBookingPrice({
      quotedPrice: 95,
      catalogRow: LAWN_ONE_TIME,
      v2Extraction: tierPerAppV2,
    })).toEqual({ price: null, source: null });
    // Declined or non-final total contradicted by V2 evidence is rejected for BOTH selection and billing
    // (and on a fixed-price row, a disputed quote does NOT fall through to auto-invoice the higher catalog list price).
    const nonFinalV2 = {
      ...LAWN_FOLLOWUP_V2,
      service_request: { ...LAWN_FOLLOWUP_V2.service_request, quoted_price_usd: 250, price_is_final: false },
    };
    expect(resolveCallBookingPrice({
      quotedPrice: 250,
      catalogRow: ROACH_ROW,
      v2Extraction: nonFinalV2,
    })).toEqual({ price: null, source: null });
    const declinedOnlyV2 = {
      ...LAWN_FOLLOWUP_V2,
      service_request: {
        ...LAWN_FOLLOWUP_V2.service_request,
        quoted_price_usd: 150,
        price: { amount_usd: 150, unit: 'one_time', caller_response: 'declined', accepted: false },
      },
    };
    expect(resolveCallBookingPrice({
      quotedPrice: 150,
      catalogRow: LAWN_ONE_TIME,
      v2Extraction: declinedOnlyV2,
    })).toEqual({ price: null, source: null });
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'One-Time Lawn Care Service', quoted_price: 150, call_summary: 'Booked a callback treatment for the lawn.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Lawn Care',
      v2Extraction: declinedOnlyV2,
    })?.service_key).toBe('lawn_re_service');
    // A non-total sr.price entry (e.g. a $99 WaveGuard Gold setup fee with quoted_price_usd: null, price_is_final: false)
    // is NOT turned into an invoice price for a separate visit.
    const setupFeeOnlyV2 = {
      ...LAWN_FOLLOWUP_V2,
      service_request: {
        ...LAWN_FOLLOWUP_V2.service_request,
        quoted_price_usd: null,
        price_is_final: false,
        price: { amount_usd: 99, unit: 'one_time', tier_mentioned: 'gold', caller_response: 'accepted', accepted: true },
      },
    };
    expect(resolveCallBookingPrice({
      quotedPrice: null,
      catalogRow: LAWN_ONE_TIME,
      v2Extraction: setupFeeOnlyV2,
    })).toEqual({ price: null, source: null });
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'One-Time Lawn Care Service', quoted_price: null, call_summary: 'Booked a callback treatment for the lawn.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Lawn Care',
      v2Extraction: setupFeeOnlyV2,
    })?.service_key).toBe('lawn_re_service');
  });

  test('explicit negation or regular-visit booking wording overrides BOTH explicit callback references and structured V2 intent', () => {
    expect(hasCallReServiceIntent({ call_summary: "I don't need a re-service, just my regular visit" }, LAWN_FOLLOWUP_V2)).toBe(false);
    expect(hasCallReServiceIntent({ call_summary: 'Customer called to schedule my regular quarterly visit for Thursday.' }, {
      ...LAWN_FOLLOWUP_V2, service_request: { ...LAWN_FOLLOWUP_V2.service_request, primary_service_category: 'pest_general' },
    })).toBe(false);
    // Past callback praise + explicit regular quarterly booking stays Quarterly Pest Control (never replaced by free callback).
    expect(hasCallReServiceIntent({ call_summary: 'The callback visit helped. Please schedule my regular quarterly visit.' })).toBe(false);
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: PEST_QUARTERLY.name, call_summary: 'The callback visit helped. Please schedule my regular quarterly visit.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
    })?.service_key).toBe('pest_general_quarterly');
    // Negated or historical regular-visit phrases do NOT block an explicit re-service request.
    expect(hasCallReServiceIntent({ call_summary: "I don't want to schedule my regular quarterly visit yet, I need a re-service." })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: "I've already booked my next visit, but the ants are back. Please spray again." })).toBe(true);
    expect(hasCallReServiceIntent({ call_summary: 'We scheduled my next visit last month. Please spray again.' })).toBe(true);
    // Past reference to a regular visit does NOT block a real callback.
    expect(hasCallReServiceIntent({ call_summary: 'Ants are back after our regular quarterly visit last week.' }, {
      ...LAWN_FOLLOWUP_V2, service_request: { ...LAWN_FOLLOWUP_V2.service_request, primary_service_category: 'pest_general' },
    })).toBe(true);
  });

  test('uncovered categories and multi-category calls never trigger structured re-service', () => {
    for (const cat of ['mosquito', 'termite', 'rodent', 'stinging_insect', 'bed_bug', 'palm_injection', 'wdo', 'exclusion', 'other']) {
      expect(hasCallReServiceIntent({ call_summary: 'Follow up on issue.' }, {
        ...LAWN_FOLLOWUP_V2, service_request: { ...LAWN_FOLLOWUP_V2.service_request, primary_service_category: cat },
      })).toBe(false);
    }
    expect(hasCallReServiceIntent(LAWN_FOLLOWUP_EXTRACTED, {
      ...LAWN_FOLLOWUP_V2, service_request: { ...LAWN_FOLLOWUP_V2.service_request, secondary_categories: ['pest_general'] },
    })).toBe(false);
  });

  test('bundled_waveguard uses lane evidence (fungicide/irrigation -> lawn) and never dispatches an uncovered opposite lane', () => {
    const bundledV2 = {
      ...LAWN_FOLLOWUP_V2,
      service_request: { ...LAWN_FOLLOWUP_V2.service_request, primary_service_category: 'bundled_waveguard' },
      meta: { call_summary: 'Existing customer needs fungicide and an irrigation check.' },
    };
    const lawn = resolveCallBookingCatalogService({
      extracted: { call_summary: 'Needs fungicide and an irrigation check.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest', 'lawn'],
      coarseServiceLabel: null,
      v2Extraction: bundledV2,
    });
    expect(lawn?.service_key).toBe('lawn_re_service');
    // Pest-only customer with generic pick and lawn/fungicide wording must NOT book pest_re_service.
    const wrongLane = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', call_summary: 'Needs fungicide and an irrigation check.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'Waves Appointment',
      v2Extraction: bundledV2,
    });
    expect(wrongLane?.service_key).toBe('general_appointment');
    // Pest-only customer with bundled_waveguard and neutral wording declines (never guesses lane).
    const bundledNeutral = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', call_summary: 'Please come back next week.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'Waves Appointment',
      v2Extraction: { ...bundledV2, meta: { call_summary: 'Please come back next week.' } },
    });
    expect(bundledNeutral?.service_key).toBe('general_appointment');
    const ambiguous = resolveCallBookingCatalogService({
      extracted: { call_summary: 'Please come back next week.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest', 'lawn'],
      coarseServiceLabel: null,
      v2Extraction: { ...bundledV2, meta: { call_summary: 'Please come back next week.' } },
    });
    expect(ambiguous).toBeNull();
    // Company greeting ("Waves Pest Control") in the transcript never counts as pest evidence:
    // (a) does not veto a V2-identified lawn callback with a generic pick and neutral wording;
    const greetingLawn = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', call_summary: 'Please come back Monday at 11.' },
      transcription: 'Agent: Thank you for calling Waves Pest Control, how can I help you? Caller: Please come back Monday at 11.',
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Waves Appointment',
      v2Extraction: { ...LAWN_FOLLOWUP_V2, meta: { call_summary: 'Please come back Monday at 11.' } },
    });
    expect(greetingLawn?.service_key).toBe('lawn_re_service');
    // (b) does not turn a neutral bundled_waveguard callback into pest_re_service.
    const greetingBundled = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', call_summary: 'Please come back Monday at 11.' },
      transcription: 'Agent: Thank you for calling Waves Pest Control, how can I help you? Caller: Please come back Monday at 11.',
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest', 'lawn'],
      coarseServiceLabel: 'Waves Appointment',
      v2Extraction: { ...bundledV2, meta: { call_summary: 'Please come back Monday at 11.' } },
    });
    expect(greetingBundled?.service_key).toBe('general_appointment');
    // Explicit "callback treatment" still preserves V2's primary_service_category:
    // a pest complaint on a lawn-only customer (or an uncovered mosquito category) never books lawn_re_service.
    const explicitPestOnLawnOnly = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', call_summary: 'Booked a callback treatment for Monday.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Waves Appointment',
      v2Extraction: { ...LAWN_FOLLOWUP_V2, service_request: { ...LAWN_FOLLOWUP_V2.service_request, primary_service_category: 'pest_general', service_intent: 'complaint_or_callback' } },
    });
    expect(explicitPestOnLawnOnly?.service_key).toBe('general_appointment');
    const explicitUncoveredV2 = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', call_summary: 'Booked a callback treatment for Monday.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest', 'lawn'],
      coarseServiceLabel: 'Waves Appointment',
      v2Extraction: { ...LAWN_FOLLOWUP_V2, service_request: { ...LAWN_FOLLOWUP_V2.service_request, primary_service_category: 'mosquito', service_intent: 'complaint_or_callback' } },
    });
    expect(explicitUncoveredV2?.service_key).toBe('general_appointment');
    // Explicit "callback visit" on a mixed-service call (lawn_care primary + termite secondary) keeps its normal fallback.
    const explicitMixedV2 = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Waves Pest Control Appointment Service', call_summary: 'Booked a callback visit for Monday.' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['lawn'],
      coarseServiceLabel: 'Waves Appointment',
      v2Extraction: { ...LAWN_FOLLOWUP_V2, service_request: { ...LAWN_FOLLOWUP_V2.service_request, primary_service_category: 'lawn_care', secondary_categories: ['termite'] } },
    });
    expect(explicitMixedV2?.service_key).toBe('general_appointment');
  });

  test('German roach mention on a complaint_or_callback call still stays paid cockroach_control', () => {
    const v2Roach = {
      call_nature: 'existing_customer_service',
      customer_history: { status: 'current_active' },
      service_request: { primary_service_category: 'pest_general', secondary_categories: [], service_intent: 'complaint_or_callback', specific_service_name: 'Cockroach Treatment Service' },
    };
    const row = resolveCallBookingCatalogService({
      extracted: { specific_service_name: 'Cockroach Treatment Service', pain_points: 'German cockroaches in the kitchen' },
      services: SERVICES,
      reServices: RE_SERVICES,
      reServiceLanes: ['pest'],
      coarseServiceLabel: 'General Pest Control',
      v2Extraction: v2Roach,
    });
    expect(row?.service_key).toBe('cockroach_control');
  });

  test('resolveCallFollowUpPlan never spawns a +14d visit 2 on recurring rows, same-day copied follow-up dates, or existing-service follow-up calls', () => {
    // 1. Recurring maintenance plans never spawn an ai_call_pipeline_followup visit 2.
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true, follow_up_date_time: '2026-12-10T10:00' },
      catalogRow: LAWN_6WEEK,
      parentDate: '2026-11-30',
      parentWindowStart: '11:00',
    })).toBeNull();
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true },
      catalogRow: PEST_QUARTERLY,
      parentDate: '2026-11-30',
      parentWindowStart: '11:00',
    })).toBeNull();
    // 2. Single-visit one-time service where model copied confirmed_start_at into follow_up_date_time -> null (even without V2).
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true, follow_up_date_time: '2026-11-30T11:00' },
      catalogRow: LAWN_ONE_TIME,
      parentDate: '2026-11-30',
      parentWindowStart: '11:00',
    })).toBeNull();
    // 3. Existing-service follow-up call (e.g. final termite spray / fungicide visit) with no future date after parentDate -> null.
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true, follow_up_date_time: null },
      catalogRow: LAWN_ONE_TIME,
      parentDate: '2026-11-30',
      parentWindowStart: '11:00',
      v2Extraction: LAWN_FOLLOWUP_V2,
    })).toBeNull();
    // 4. Existing-service follow-up/complaint call on a package key under GATE_PACKAGE_FOLLOWUP_AUTOBOOK:
    //    - unpriced follow_up_existing_service OR unpriced German-roach complaint (booking Visit 2 of an existing package) -> null (no phantom Visit 3);
    //    - complaint call that establishes a newly priced package purchase (agreed one-time price) -> keeps Visit 2!
    const priorGate = process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK;
    try {
      process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK = 'true';
      expect(resolveCallFollowUpPlan({
        extracted: { follow_up_visit_mentioned: true, follow_up_date_time: null },
        catalogRow: ROACH_ROW,
        parentDate: '2026-11-30',
        parentWindowStart: '11:00',
        v2Extraction: { service_request: { service_intent: 'follow_up_existing_service' } },
      })).toBeNull();
      // Unpriced German-roach complaint (existing package customer booking Visit 2) must NOT auto-spawn a third visit.
      expect(resolveCallFollowUpPlan({
        extracted: { follow_up_visit_mentioned: false, follow_up_date_time: null, pain_points: 'German roaches in the kitchen' },
        catalogRow: ROACH_ROW,
        parentDate: '2026-11-30',
        parentWindowStart: '11:00',
        v2Extraction: { service_request: { service_intent: 'complaint_or_callback' } },
      })).toBeNull();
      // Complaint call with an agreed one-time purchase price for a package keeps Visit 2.
      expect(resolveCallFollowUpPlan({
        extracted: { follow_up_visit_mentioned: false, follow_up_date_time: null, quoted_price: 350 },
        catalogRow: ROACH_ROW,
        parentDate: '2026-11-30',
        parentWindowStart: '11:00',
        v2Extraction: { service_request: { service_intent: 'complaint_or_callback', quoted_price_usd: 350 } },
      })).toEqual({ scheduledDate: '2026-12-14', windowStart: '11:00', packageOnly: true });
    } finally {
      if (priorGate === undefined) delete process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK;
      else process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK = priorGate;
    }
    // 5. Explicit future follow-up date strictly AFTER parentDate on a one-time row still plans that date.
    expect(resolveCallFollowUpPlan({
      extracted: { follow_up_visit_mentioned: true, follow_up_date_time: '2026-12-10T10:00' },
      catalogRow: LAWN_ONE_TIME,
      parentDate: '2026-11-30',
      parentWindowStart: '11:00',
      v2Extraction: LAWN_FOLLOWUP_V2,
    })).toEqual({ scheduledDate: '2026-12-10', windowStart: '10:00', hourStated: true });
  });

  test('processor wires v2ApprovedExtraction (never shadow V2) into re-service intent, catalog lookup, price resolution, and follow-up planning', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    expect(src).toMatch(/hasCallReServiceIntent\(extracted,\s*v2ApprovedExtraction\)/);
    expect(src).toMatch(/resolveCallBookingCatalogService\(\{[\s\S]{0,400}v2Extraction:\s*v2ApprovedExtraction/);
    expect(src).toMatch(/resolveCallBookingPrice\(\{[\s\S]{0,200}v2Extraction:\s*v2ApprovedExtraction/);
    expect(src).toMatch(/resolveCallFollowUpPlan\(\{[\s\S]{0,300}v2Extraction:\s*v2ApprovedExtraction/);
  });

  test('V2 structured category and pests block stray rodent/roach transcript mentions from hijacking service selection', () => {
    // Use CATALOG (contains rodent_general_one_time, rodent_trapping, cockroach_control, etc.)
    // General pest ant call where caller mentions an earlier rat job -> must NOT book rodent service
    const antCallWithOldRat = resolveCallBookingCatalogService({
      extracted: { specific_service_name: null, requested_service: 'General Pest Control', pain_points: 'sugar ants in the kitchen' },
      transcription: 'Caller: You guys helped me out with a rat before. Now I have sugar ants coming into the kitchen.',
      services: CATALOG,
      v2Extraction: {
        service_request: {
          primary_service_category: 'pest_general',
          secondary_categories: [],
          pests_observed: [{ pest_type: 'ants_general', severity_signal: 'active_infestation' }],
        },
      },
    });
    expect(antCallWithOldRat).toBeNull();

    // Preventative general pest call with stray rat mention -> blocked
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: null, requested_service: 'General Pest Control' },
      transcription: 'Caller: We had a great experience when you helped with a rat, looking to schedule preventative pest spray.',
      services: CATALOG,
      v2Extraction: {
        service_request: { primary_service_category: 'pest_general', secondary_categories: [], pests_observed: [] },
      },
    })).toBeNull();

    // Lawn call casually mentioning roaches -> must NOT book cockroach_control
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: null, requested_service: 'Lawn Weed Treatment' },
      transcription: 'Caller: My neighbor had roaches, anyway can you treat my lawn weeds Thursday?',
      services: CATALOG,
      v2Extraction: {
        service_request: { primary_service_category: 'lawn_care', secondary_categories: [], pests_observed: [] },
      },
    })).toBeNull();

    // General pest ant call casually mentioning roaches -> must NOT book cockroach_control
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: null, requested_service: 'General Pest Control' },
      transcription: 'Caller: I hate roaches too, right now it is just sugar ants in the pantry.',
      services: CATALOG,
      v2Extraction: {
        service_request: {
          primary_service_category: 'pest_general',
          secondary_categories: [],
          pests_observed: [{ pest_type: 'ants_general', severity_signal: 'sighting_multiple' }],
        },
      },
    })).toBeNull();

    // Palmetto & smokybrown roaches classified by V2 -> must NOT book $350 German roach cleanout
    for (const outdoorRoach of ['roaches_palmetto', 'roaches_smokybrown']) {
      expect(resolveCallBookingCatalogService({
        extracted: { specific_service_name: null, requested_service: 'General Pest Control' },
        transcription: 'Caller: Saw a couple big roaches near the patio door.',
        services: CATALOG,
        v2Extraction: {
          service_request: {
            primary_service_category: 'pest_general',
            secondary_categories: [],
            pests_observed: [{ pest_type: outdoorRoach, severity_signal: 'sighting_multiple' }],
          },
        },
      })).toBeNull();
    }

    // Genuine rodent calls (primary rodent, secondary rodent, rodent pest_type, or legacy null V2) still resolve
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: null, requested_service: 'Pest Control' },
      transcription: 'Caller: We have rats in the attic and need trapping.',
      services: CATALOG,
      v2Extraction: {
        service_request: { primary_service_category: 'rodent', secondary_categories: [], pests_observed: [{ pest_type: 'rodents_rats', severity_signal: 'active_infestation' }] },
      },
    })?.service_key).toBe('rodent_trapping');

    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: null, requested_service: 'Pest Control' },
      transcription: 'Caller: Need ants treated and also rats in the garage.',
      services: CATALOG,
      v2Extraction: {
        service_request: { primary_service_category: 'pest_general', secondary_categories: ['rodent'], pests_observed: [{ pest_type: 'ants_general', severity_signal: 'sighting_multiple' }] },
      },
    })?.service_key).toBe('rodent_general_one_time');

    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: null, requested_service: 'Pest Control' },
      transcription: 'Caller: German roaches all over the kitchen cabinets.',
      services: CATALOG,
      v2Extraction: {
        service_request: { primary_service_category: 'pest_general', secondary_categories: [], pests_observed: [{ pest_type: 'roaches_german', severity_signal: 'active_infestation' }] },
      },
    })?.service_key).toBe('cockroach_control');

    // Legacy V1 call without V2 extraction still resolves rodent keyword unchanged
    expect(resolveCallBookingCatalogService({
      extracted: { specific_service_name: null, requested_service: 'Pest Control' },
      transcription: 'Caller: I have a rat in the attic.',
      services: CATALOG,
      v2Extraction: null,
    })?.service_key).toBe('rodent_general_one_time');
  });
});

describe('resolveTwoVisitSplitInstallment & split billing shape (owner 2026-12-04)', () => {
  const ROACH_ROW = {
    id: 'svc-roach',
    service_key: 'cockroach_control',
    name: 'Cockroach Treatment Service',
    billing_type: 'one_time',
    pricing_type: 'fixed',
    base_price: '350.00',
    requires_follow_up: true,
    follow_up_interval_days: 14,
  };
  const NON_PACKAGE_ROW = {
    id: 'svc-ot-pest',
    service_key: 'one_time_pest_control',
    name: 'One-Time Pest Control Service',
    billing_type: 'one_time',
    pricing_type: 'fixed',
    base_price: '250.00',
    requires_follow_up: false,
  };

  function makeSplitV2({ quotedPriceUsd = 350, halfQuote = 'You can split it up, so you can do $175 and $175.', unitHalf = 'per_application' } = {}) {
    return {
      service_request: {
        price_offered_by_staff: true,
        price_accepted_by_caller: true,
        price_is_final: true,
        quoted_price_usd: quotedPriceUsd,
        prices: [
          {
            unit: 'one_time',
            accepted: true,
            stated_by: 'agent',
            amount_usd: 350,
            amount_max_usd: null,
            evidence_quote: 'It takes two treatments and the cost of that is $350.',
            caller_response: 'accepted',
          },
          {
            unit: unitHalf,
            accepted: true,
            stated_by: 'agent',
            amount_usd: 175,
            amount_max_usd: null,
            evidence_quote: halfQuote,
            caller_response: 'accepted',
          },
        ],
      },
    };
  }

  test('a German roach cleanout agreed at two payments of $200 splits for a home and never for a restaurant, before and after visit 1 is written', async () => {
    const { resolveSoldSplitInstallment } = require('../services/call-booking-catalog');
    const v2 = makeSplitV2({ quotedPriceUsd: 400, halfQuote: 'You can split it up, so you can do $200 and $200.' });
    Object.assign(v2.service_request.prices[0], { amount_usd: 400, evidence_quote: 'It takes two treatments and the cost of that is $400.' });
    v2.service_request.prices[1].amount_usd = 200;
    const args = { totalPrice: 400, priceSource: 'transcript', catalogRow: { ...ROACH_ROW, service_key: 'german_roach' }, v2Extraction: v2, hasFollowUpPlan: true };
    const conn = (propertyType) => () => ({ where: () => ({ first: async () => ({ property_type: propertyType }) }) });
    for (const visit of [{ customer_id: 'c1' }, { customer_id: 'c1', estimated_price: '400.00' }]) {
      expect(await resolveSoldSplitInstallment(conn('single_family'), visit, args)).toEqual({ totalPrice: 400, visit1Price: 200, visit2Price: 200 });
      expect(await resolveSoldSplitInstallment(conn('commercial'), visit, args)).toBeNull();
      expect(await resolveSoldSplitInstallment(conn('single_family'), visit, { ...args, hasFollowUpPlan: false })).toBeNull();
    }
    // Two payments on a three-visit cleanout, or with no visit count said, are not two treatments.
    for (const said of ['It takes three visits and the total is $400.', 'Two treatments, three visits in total, $400.', 'The total for the cleanout is $400.']) {
      const other = JSON.parse(JSON.stringify(v2));
      other.service_request.prices[0].evidence_quote = said;
      expect(await resolveSoldSplitInstallment(conn('single_family'), { customer_id: 'c1' }, { ...args, v2Extraction: other })).toBeNull();
    }
    // A caller's question is not the agreed count, and the home price needs no count said.
    const asked = JSON.parse(JSON.stringify(v2));
    asked.service_request.prices[0].evidence_quote = 'The total for the cleanout is $400.';
    asked.service_request.prices.push({ unit: 'one_time', accepted: false, stated_by: 'caller', amount_usd: 300, evidence_quote: 'Could I get two treatments for $300?' });
    expect(await resolveSoldSplitInstallment(conn('single_family'), { customer_id: 'c1' }, { ...args, v2Extraction: asked })).toBeNull();
    const home = makeSplitV2({ quotedPriceUsd: 175, halfQuote: 'You can split it up, $175 at the first visit and $175 at the second visit.' });
    home.service_request.prices[0].evidence_quote = 'The total for the cleanout is $350.';
    expect(await resolveSoldSplitInstallment(conn('single_family'), { customer_id: 'c1' }, { ...args, totalPrice: 175, v2Extraction: home })).toEqual({ totalPrice: 350, visit1Price: 175, visit2Price: 175 });
    // The booking code reads the split through this one check, both before visit 1 and before visit 2.
    const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    expect(src.match(/await resolveSoldSplitInstallment\(trx, /g)).toHaveLength(2);
    expect(src).not.toContain('resolveTwoVisitSplitInstallment');
    expect(src).toContain('primaryServiceKey, { twoAgreed: Boolean(splitInstallment) })');
  });

  test('splits agreed $350 two-treatment package into $175 + $175 in both quoted_price_usd orientations', () => {
    for (const totalPrice of [350, 175]) {
      const split = resolveTwoVisitSplitInstallment({
        totalPrice,
        priceSource: 'transcript',
        catalogRow: ROACH_ROW,
        v2Extraction: makeSplitV2({ quotedPriceUsd: totalPrice }),
        hasFollowUpPlan: true,
      });
      expect(split).toEqual({ totalPrice: 350, visit1Price: 175, visit2Price: 175 });
      expect(split.visit1Price + split.visit2Price).toBe(split.totalPrice);
    }

    expect(callFollowUpBillingShape(350, { splitInstallmentPrice: 175 })).toEqual({
      estimated_price: 175,
      followup_included: false,
      create_invoice_on_complete: true,
    });
    expect(callFollowUpBillingShape(350)).toEqual({
      estimated_price: 0,
      followup_included: true,
      create_invoice_on_complete: false,
    });

    const acceptedNoExtra = resolveTwoVisitSplitInstallment({
      totalPrice: 350,
      priceSource: 'transcript',
      catalogRow: ROACH_ROW,
      v2Extraction: makeSplitV2({ halfQuote: 'Two payments of $175 each visit with no extra fees.' }),
      hasFollowUpPlan: true,
    });
    expect(acceptedNoExtra).toEqual({ totalPrice: 350, visit1Price: 175, visit2Price: 175 });
  });

  test('rejects look-alike escalation quote ("$350 for the first one, and $175 each treatment after that")', () => {
    for (const halfQuote of [
      'It is $350 for the first one, and $175 each treatment after that.',
      'You can split it: $350 for the first one, and $175 each treatment after that.',
      'Extra $175 for the second visit.',
    ]) {
      const lookalike = resolveTwoVisitSplitInstallment({
        totalPrice: 350,
        priceSource: 'transcript',
        catalogRow: ROACH_ROW,
        v2Extraction: makeSplitV2({ halfQuote }),
        hasFollowUpPlan: true,
      });
      expect(lookalike).toBeNull();
    }
  });

  test('rejects unaccepted quotes, excluded total quotes, lone $175, non-package services, and calls without follow-up plan', () => {
    const unaccepted = makeSplitV2();
    unaccepted.service_request.prices[1].caller_response = 'no_response';
    unaccepted.service_request.prices[1].accepted = false;
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: unaccepted, hasFollowUpPlan: true,
    })).toBeNull();

    const excludedTotal = makeSplitV2();
    excludedTotal.service_request.prices[0].evidence_quote = 'Additional $350 fee total.';
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: excludedTotal, hasFollowUpPlan: true,
    })).toBeNull();

    const patch = require('../services/call-booking-catalog').buildSplitVisit1Patch({
      notes: 'Price quoted on call: $350.00.',
      internal_notes: 'Staff check.',
    }, { totalPrice: 350, visit1Price: 175, visit2Price: 175 });
    expect(patch.estimated_price).toBe(175);
    expect(patch.notes).toBe('First $175.00 installment of $350.00 two-treatment package.');
    expect(patch.internal_notes).toContain('Split-installment two-visit package ($175.00 + $175.00 = $350.00).');
    const loneHalf = {
      service_request: {
        price_offered_by_staff: true,
        price_accepted_by_caller: true,
        price_is_final: true,
        quoted_price_usd: 175,
        prices: [
          {
            unit: 'per_application',
            accepted: true,
            stated_by: 'agent',
            amount_usd: 175,
            amount_max_usd: null,
            evidence_quote: 'You can split it for $175 and $175.',
            caller_response: 'accepted',
          },
        ],
      },
    };
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 175, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: loneHalf, hasFollowUpPlan: true,
    })).toBeNull();
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350, priceSource: 'transcript', catalogRow: NON_PACKAGE_ROW, v2Extraction: makeSplitV2(), hasFollowUpPlan: true,
    })).toBeNull();
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: makeSplitV2(), hasFollowUpPlan: false,
    })).toBeNull();
  });

  test('rejects negated split cues, single "$175 dollars" double-counting, multi-service/property, ambiguous extra quotes, and cent drift', () => {
    for (const halfQuote of [
      'We cannot split payments, it is $175.',
      "We don't do installments for $175.",
      'It is $175 dollars.',
      'Split the $350 between two cards today, $175 on each.',
      'Split it into two payments today, $175 and $175.',
      'Two payments of $175 today.',
    ]) {
      expect(resolveTwoVisitSplitInstallment({
        totalPrice: 350,
        priceSource: 'transcript',
        catalogRow: ROACH_ROW,
        v2Extraction: makeSplitV2({ halfQuote }),
        hasFollowUpPlan: true,
      })).toBeNull();
    }

    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350,
      priceSource: 'transcript',
      catalogRow: ROACH_ROW,
      v2Extraction: makeSplitV2({ halfQuote: '$175 dollars today and $175 dollars on visit 2.' }),
      hasFollowUpPlan: true,
    })).toEqual({ totalPrice: 350, visit1Price: 175, visit2Price: 175 });

    const multiService = makeSplitV2();
    multiService.service_request.secondary_categories = ['mosquito'];
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: multiService, hasFollowUpPlan: true,
    })).toBeNull();

    const multiProp = makeSplitV2();
    multiProp.property = { additional_properties: [{ address: '2 Oak St' }] };
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: multiProp, hasFollowUpPlan: true,
    })).toBeNull();

    const mismatchedName = makeSplitV2();
    mismatchedName.service_request.specific_service_name = 'Mosquito Control Service';
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: mismatchedName, hasFollowUpPlan: true,
    })).toBeNull();

    const thirdQuote = makeSplitV2();
    thirdQuote.service_request.prices.push({
      unit: 'one_time',
      accepted: true,
      stated_by: 'agent',
      amount_usd: 99,
      amount_max_usd: null,
      evidence_quote: 'Outdoor spray is $99.',
      caller_response: 'accepted',
    });
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: thirdQuote, hasFollowUpPlan: true,
    })).toBeNull();

    const nonPackageTotalQuote = makeSplitV2();
    nonPackageTotalQuote.service_request.prices[0].evidence_quote = 'Mosquito quote is $350.';
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: nonPackageTotalQuote, hasFollowUpPlan: true,
    })).toBeNull();

    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 349.99, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: makeSplitV2({ quotedPriceUsd: 349.99 }), hasFollowUpPlan: true,
    })).toBeNull();

    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350,
      priceSource: 'transcript',
      catalogRow: ROACH_ROW,
      v2Extraction: makeSplitV2({ halfQuote: 'Split it into two payments of $175, charged to my card each visit.' }),
      hasFollowUpPlan: true,
    })).toEqual({ totalPrice: 350, visit1Price: 175, visit2Price: 175 });

    for (const mismatchedHalf of [
      'First visit is $150 and second visit is $200.',
      'First visit is $175 and second visit is $200.',
      'Split the $350 across two cards, $175 on each.',
      '$175 from you and $175 from your roommate.',
      'Split it $175 from you and $175 from your roommate.',
      'Split it into $175 Friday and $175 Saturday.',
    ]) {
      expect(resolveTwoVisitSplitInstallment({
        totalPrice: 350,
        priceSource: 'transcript',
        catalogRow: ROACH_ROW,
        v2Extraction: makeSplitV2({ halfQuote: mismatchedHalf }),
        hasFollowUpPlan: true,
      })).toBeNull();
    }

    const mismatchedTotalQuote = makeSplitV2();
    mismatchedTotalQuote.service_request.prices[0].evidence_quote = 'It takes two treatments and the cost of that is $400.';
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: mismatchedTotalQuote, hasFollowUpPlan: true,
    })).toBeNull();

    const centDriftTotal = makeSplitV2();
    centDriftTotal.service_request.prices[0].amount_usd = 350.01;
    expect(resolveTwoVisitSplitInstallment({
      totalPrice: 350.01, priceSource: 'transcript', catalogRow: ROACH_ROW, v2Extraction: centDriftTotal, hasFollowUpPlan: true,
    })).toBeNull();
  });
});
